import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  TurnGuardrailError,
  buildClaudeGuardrailArgs,
  classifyMaxTurnsProbeOutput,
  compileJsonSchema,
  isWindowsBatchShim,
  probeClaudeMaxTurnsSupport,
  runClaudeCliTurn,
  summarizeClaudeCliResult
} from "../dist/index.js";

/**
 * Stand-in for the Claude CLI. It reproduces the option-parser replies the adapter probes for and
 * a minimal stream-json transcript; every invocation is appended to a log for assertions.
 *
 * With --max-budget-usd it ends the turn the way the CLI reports an exhausted budget. With
 * --json-schema it returns the prompt, parsed as JSON, as the structured output, so a test chooses
 * the returned value through its prompt; a prompt that is not JSON yields no structured output.
 */
const STAND_IN_CLI_SOURCE = `
import fs from "node:fs";

const [mode, logPath, ...args] = process.argv.slice(2);
fs.appendFileSync(logPath, JSON.stringify(args) + "\\n");

if (args.includes("--version")) {
  console.log("0.0.0 (stand-in)");
  process.exit(0);
}

const flagIndex = args.indexOf("--max-turns");
if (flagIndex !== -1) {
  if (mode === "legacy") {
    console.error("error: unknown option '--max-turns'");
    process.exit(1);
  }
  const value = args[flagIndex + 1] ?? "";
  if (!/^\\d+$/.test(value)) {
    console.error("error: option '--max-turns <turns>' argument '" + value + "' is invalid. must be a number");
    process.exit(1);
  }
}

const budgetIndex = args.indexOf("--max-budget-usd");
if (budgetIndex !== -1 && !(Number(args[budgetIndex + 1]) > 0)) {
  console.error(
    "error: option '--max-budget-usd <amount>' argument '" +
      args[budgetIndex + 1] +
      "' is invalid. --max-budget-usd must be a number greater than 0"
  );
  process.exit(1);
}

const schemaIndex = args.indexOf("--json-schema");
if (schemaIndex !== -1) {
  try {
    JSON.parse(args[schemaIndex + 1] ?? "");
  } catch (err) {
    console.error("Error: --json-schema is not valid JSON: " + err.message);
    process.exit(1);
  }
}

let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  prompt += chunk;
});
process.stdin.on("end", () => {
  const emit = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
  const emitText = (text) =>
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  const usage = { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 11, cache_creation_input_tokens: 13 };
  emit({ type: "system", subtype: "init", session_id: "stand-in-session", model: "stand-in-model" });

  if (budgetIndex !== -1) {
    emitText("echo:" + prompt);
    emit({
      type: "result",
      subtype: "error_max_budget_usd",
      is_error: true,
      stop_reason: "end_turn",
      terminal_reason: "budget_exhausted",
      errors: ["Reached maximum budget ($" + args[budgetIndex + 1] + ")"],
      session_id: "stand-in-session",
      total_cost_usd: 0.0036,
      duration_ms: 12,
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: {
        "stand-in-model": { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 0, cacheCreationInputTokens: 29003 }
      }
    });
    process.exitCode = 1;
    return;
  }

  if (schemaIndex !== -1) {
    let structured;
    try {
      structured = JSON.parse(prompt);
    } catch {
      structured = undefined;
    }
    if (structured === undefined) {
      emitText("echo:" + prompt);
      emit({
        type: "result",
        subtype: "success",
        is_error: false,
        stop_reason: "end_turn",
        result: "echo:" + prompt,
        session_id: "stand-in-session",
        usage
      });
    } else {
      emit({
        type: "result",
        subtype: "success",
        is_error: false,
        stop_reason: "tool_use",
        result: JSON.stringify(structured),
        structured_output: structured,
        session_id: "stand-in-session",
        usage
      });
    }
    return;
  }

  emitText("echo:" + prompt);
  if (flagIndex !== -1) {
    emit({ type: "result", subtype: "error_max_turns", is_error: true, session_id: "stand-in-session", usage });
  } else {
    emit({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "echo:" + prompt,
      session_id: "stand-in-session",
      usage
    });
  }
});
`;

interface StandInCli {
  binaryPath: string;
  /** Recorded argument lists, excluding the version check issued by binary detection. */
  invocations: () => string[][];
}

function createStandInCli(dir: string, mode: "current" | "legacy"): StandInCli {
  const script = path.join(dir, "stand-in-cli.mjs");
  if (!fs.existsSync(script)) fs.writeFileSync(script, STAND_IN_CLI_SOURCE);
  const logPath = path.join(dir, `invocations-${mode}.jsonl`);

  let binaryPath: string;
  if (process.platform === "win32") {
    binaryPath = path.join(dir, `claude-${mode}.cmd`);
    fs.writeFileSync(binaryPath, `@echo off\r\n"${process.execPath}" "${script}" ${mode} "${logPath}" %*\r\n`);
  } else {
    binaryPath = path.join(dir, `claude-${mode}`);
    fs.writeFileSync(binaryPath, `#!/bin/sh\nexec "${process.execPath}" "${script}" ${mode} "${logPath}" "$@"\n`, {
      mode: 0o755
    });
  }

  return {
    binaryPath,
    invocations: () =>
      fs.existsSync(logPath)
        ? fs
            .readFileSync(logPath, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as string[])
            .filter((args) => !args.includes("--version"))
        : []
  };
}

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "babel-cli-adapter-"));
}

// The adapter launches .cmd shims through "cmd.exe /d /s /c", which cannot address a shim whose path contains spaces.
const shimUnsupported = process.platform === "win32" && /\s/.test(os.tmpdir());

function turnInput(dir: string, binaryPath: string, events: Array<Record<string, unknown>>) {
  return {
    sessionId: "s1",
    runtime: "claude-code" as const,
    protocol: "cli" as const,
    modelId: "claude-code/stand-in-model",
    upstreamModelId: "stand-in-model",
    prompt: "hello",
    workspaceDir: dir,
    baseUrl: "",
    apiKey: "",
    cliBinaryPath: binaryPath,
    onEvent(ev: unknown) {
      events.push(ev as Record<string, unknown>);
    }
  };
}

const answerSchema = {
  type: "object",
  properties: { answer: { type: "string" }, count: { type: "integer" } },
  required: ["answer", "count"],
  additionalProperties: false
};

test("classifyMaxTurnsProbeOutput recognizes option-parser replies", () => {
  assert.equal(
    classifyMaxTurnsProbeOutput("error: option '--max-turns <turns>' argument 'babel-probe' is invalid. must be a number"),
    "supported"
  );
  assert.equal(
    classifyMaxTurnsProbeOutput(
      "Error: Input must be provided either through stdin or as a prompt argument when using --print"
    ),
    "supported"
  );
  assert.equal(classifyMaxTurnsProbeOutput("error: unknown option '--max-turns'"), "unsupported");
  assert.equal(classifyMaxTurnsProbeOutput("error: unknown option '--max-turns'\n(Did you mean --max-budget-usd?)"), "unsupported");
  assert.equal(classifyMaxTurnsProbeOutput(""), "inconclusive");
  assert.equal(classifyMaxTurnsProbeOutput("Segmentation fault"), "inconclusive");
});

test("probeClaudeMaxTurnsSupport is inconclusive when the binary cannot be started", async () => {
  const dir = createTempDir();
  try {
    assert.equal(await probeClaudeMaxTurnsSupport(path.join(dir, "missing-claude-binary")), "inconclusive");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runClaudeCliTurn maps maxToolRounds to --max-turns when the CLI accepts the flag", { skip: shimUnsupported }, async () => {
  const dir = createTempDir();
  try {
    const cli = createStandInCli(dir, "current");
    assert.equal(await probeClaudeMaxTurnsSupport(cli.binaryPath), "supported");

    const events: Array<Record<string, unknown>> = [];
    const limited = await runClaudeCliTurn({ ...turnInput(dir, cli.binaryPath, events), maxToolRounds: 3 });
    assert.equal(limited.stopReason, "max_tool_rounds");
    assert.equal(limited.text, "echo:hello");
    assert.equal(limited.runtimeSessionId, "stand-in-session");
    assert.deepEqual(
      [limited.inputTokens, limited.outputTokens, limited.cacheReadTokens, limited.cacheWriteTokens],
      [5, 7, 11, 13]
    );
    const completion = events.find((ev) => ev.type === "turn.complete");
    assert.equal(completion?.stopReason, "max_tool_rounds");

    const [probe, firstRun, ...rest] = cli.invocations();
    assert.deepEqual(probe, ["--print", "--max-turns", "babel-probe"]);
    assert.equal(firstRun[firstRun.indexOf("--max-turns") + 1], "3");
    assert.deepEqual(rest, [], "the probe runs once and the turn runs once");

    await runClaudeCliTurn({ ...turnInput(dir, cli.binaryPath, []), maxToolRounds: 5.9 });
    const afterSecond = cli.invocations();
    assert.equal(afterSecond.length, 3, "the probe result is cached per binary");
    assert.equal(afterSecond[2][afterSecond[2].indexOf("--max-turns") + 1], "5");

    const unlimited = await runClaudeCliTurn(turnInput(dir, cli.binaryPath, []));
    assert.equal(unlimited.stopReason, "end_turn");
    assert.equal(unlimited.text, "echo:hello");
    assert.equal(cli.invocations()[3].includes("--max-turns"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("runClaudeCliTurn leaves the limit off and reports it when the CLI rejects --max-turns", { skip: shimUnsupported }, async () => {
  const dir = createTempDir();
  try {
    const cli = createStandInCli(dir, "legacy");
    const events: Array<Record<string, unknown>> = [];
    const result = await runClaudeCliTurn({ ...turnInput(dir, cli.binaryPath, events), maxToolRounds: 3 });

    assert.equal(result.text, "echo:hello");
    assert.equal(result.stopReason, "end_turn");
    const [probe, run, ...rest] = cli.invocations();
    assert.deepEqual(probe, ["--print", "--max-turns", "babel-probe"]);
    assert.equal(run.includes("--max-turns"), false);
    assert.deepEqual(rest, []);
    assert.ok(
      events.some(
        (ev) => ev.type === "status" && typeof ev.detail === "string" && /does not accept --max-turns/.test(ev.detail)
      ),
      "the unenforced limit must be reported to the client"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("isWindowsBatchShim recognizes batch shims on Windows only", () => {
  assert.equal(isWindowsBatchShim("C:\\tools\\claude.cmd", "win32"), true);
  assert.equal(isWindowsBatchShim("C:\\tools\\CLAUDE.BAT", "win32"), true);
  assert.equal(isWindowsBatchShim("C:\\tools\\claude.exe", "win32"), false);
  assert.equal(isWindowsBatchShim("C:\\tools\\claude.cmd.exe", "win32"), false);
  assert.equal(isWindowsBatchShim("/usr/local/bin/claude.cmd", "linux"), false);
  assert.equal(isWindowsBatchShim("/usr/local/bin/claude", "darwin"), false);
});

test("buildClaudeGuardrailArgs passes the schema as compact JSON and the budget as an amount", () => {
  assert.deepEqual(buildClaudeGuardrailArgs({}, "/usr/local/bin/claude", "linux"), []);
  assert.deepEqual(
    buildClaudeGuardrailArgs({ outputSchema: answerSchema, maxBudgetUsd: 0.25 }, "C:\\tools\\claude.exe", "win32"),
    [
      "--json-schema",
      '{"type":"object","properties":{"answer":{"type":"string"},"count":{"type":"integer"}},"required":["answer","count"],"additionalProperties":false}',
      "--max-budget-usd",
      "0.25"
    ]
  );
  assert.deepEqual(buildClaudeGuardrailArgs({ maxBudgetUsd: 2 }, "/usr/local/bin/claude", "linux"), [
    "--max-budget-usd",
    "2"
  ]);
  assert.deepEqual(buildClaudeGuardrailArgs({ maxBudgetUsd: 1e-7 }, "/usr/local/bin/claude", "linux"), [
    "--max-budget-usd",
    "1e-7"
  ]);
});

test("buildClaudeGuardrailArgs refuses an output schema through a Windows batch shim", () => {
  for (const shim of ["C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd", "C:\\tools\\claude.BAT"]) {
    assert.throws(
      () => buildClaudeGuardrailArgs({ outputSchema: answerSchema }, shim, "win32"),
      (err: unknown) => {
        assert.ok(err instanceof TurnGuardrailError);
        assert.equal(
          err.message,
          `Structured output is not available through the Claude CLI batch shim "${shim}": cmd.exe would corrupt the quoted JSON schema argument. Install the native Claude CLI executable (claude.exe) or select a model on an HTTP runtime.`
        );
        return true;
      }
    );
  }

  // A budget needs no quoting, and a .cmd file is not a batch shim outside Windows.
  assert.deepEqual(buildClaudeGuardrailArgs({ maxBudgetUsd: 0.5 }, "C:\\tools\\claude.cmd", "win32"), [
    "--max-budget-usd",
    "0.5"
  ]);
  assert.equal(
    buildClaudeGuardrailArgs({ outputSchema: answerSchema }, "/usr/local/bin/claude.cmd", "linux")[0],
    "--json-schema"
  );
});

// The two fixtures below reproduce the fields of result events captured from Claude CLI 2.1.341.
const structuredSuccessResult = {
  type: "result",
  subtype: "success",
  is_error: false,
  stop_reason: "tool_use",
  terminal_reason: "completed",
  num_turns: 2,
  result: '{"answer":"ok","count":3}',
  structured_output: { answer: "ok", count: 3 },
  total_cost_usd: 0.003696825,
  ttft_ms: 2003,
  duration_ms: 2045,
  usage: { input_tokens: 2, cache_creation_input_tokens: 29121, cache_read_input_tokens: 0, output_tokens: 113 },
  modelUsage: {
    "stand-in-model": { inputTokens: 2, outputTokens: 113, cacheReadInputTokens: 0, cacheCreationInputTokens: 29121 }
  }
};

const budgetStopResult = {
  type: "result",
  subtype: "error_max_budget_usd",
  is_error: true,
  stop_reason: "end_turn",
  terminal_reason: "budget_exhausted",
  errors: ["Reached maximum budget ($0.000001)"],
  total_cost_usd: 0.003627575,
  duration_ms: 1836,
  usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
  modelUsage: {
    "stand-in-model": { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 0, cacheCreationInputTokens: 29003 }
  }
};

test("summarizeClaudeCliResult captures structured_output when the turn requested a schema", () => {
  const validate = compileJsonSchema(answerSchema);

  assert.deepEqual(summarizeClaudeCliResult(structuredSuccessResult, validate), {
    isError: false,
    stopReason: "structured_output",
    usage: { inputTokens: 2, outputTokens: 113, cacheReadTokens: 0, cacheWriteTokens: 29121 },
    resultText: '{"answer":"ok","count":3}',
    costUsd: 0.003696825,
    ttftMs: 2003,
    durationMs: 2045,
    structuredOutput: { answer: "ok", count: 3 }
  });

  const unrequested = summarizeClaudeCliResult(structuredSuccessResult);
  assert.equal(unrequested.stopReason, "tool_use", "without a schema the CLI's own stop reason is kept");
  assert.equal("structuredOutput" in unrequested, false);

  for (const absent of [undefined, null]) {
    const missing = summarizeClaudeCliResult(
      { ...structuredSuccessResult, stop_reason: "end_turn", result: "Plain answer.", structured_output: absent },
      validate
    );
    assert.equal(missing.isError, false);
    assert.equal(missing.stopReason, "structured_output_missing");
    assert.equal(missing.resultText, "Plain answer.");
    assert.equal("structuredOutput" in missing, false);
  }

  const mismatch = summarizeClaudeCliResult(
    { ...structuredSuccessResult, structured_output: { answer: 42, count: 3 } },
    validate
  );
  assert.equal(mismatch.isError, true);
  assert.equal(
    mismatch.errorMessage,
    "The Claude CLI returned structured output that does not match the requested schema:\n- $.answer: Expected type string but received number."
  );
  assert.equal("structuredOutput" in mismatch, false);
});

test("summarizeClaudeCliResult treats a budget stop as a clean stop and reads its tokens from modelUsage", () => {
  assert.deepEqual(summarizeClaudeCliResult(budgetStopResult), {
    isError: false,
    stopReason: "budget_exceeded",
    usage: { inputTokens: 2, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 29003 },
    costUsd: 0.003627575,
    durationMs: 1836
  });

  const requested = summarizeClaudeCliResult(budgetStopResult, compileJsonSchema(answerSchema));
  assert.equal(requested.isError, false);
  assert.equal(requested.stopReason, "budget_exceeded", "a budget stop is not reported as a missing result");

  const twoModels = summarizeClaudeCliResult({
    ...budgetStopResult,
    modelUsage: {
      "stand-in-model": { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 10, cacheCreationInputTokens: 100 },
      "stand-in-helper": { inputTokens: 30, outputTokens: 5, cacheReadInputTokens: 7, cacheCreationInputTokens: 0 }
    }
  });
  assert.deepEqual(twoModels.usage, { inputTokens: 32, outputTokens: 9, cacheReadTokens: 17, cacheWriteTokens: 100 });

  const reported = summarizeClaudeCliResult({
    ...budgetStopResult,
    usage: { input_tokens: 9, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 }
  });
  assert.deepEqual(
    reported.usage,
    { inputTokens: 9, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    "a usage block that carries counts takes precedence over modelUsage"
  );
});

test("summarizeClaudeCliResult separates the other clean stops from failures", () => {
  const maxTurns = summarizeClaudeCliResult({ type: "result", subtype: "error_max_turns", is_error: true });
  assert.equal(maxTurns.isError, false);
  assert.equal(maxTurns.stopReason, "max_tool_rounds");
  assert.deepEqual(maxTurns.usage, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

  const retries = summarizeClaudeCliResult(
    { type: "result", subtype: "error_max_structured_output_retries", is_error: true },
    compileJsonSchema(answerSchema)
  );
  assert.equal(retries.isError, false);
  assert.equal(retries.stopReason, "structured_output_missing");

  const failed = summarizeClaudeCliResult({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    errors: ["first failure", "  ", 7, "second failure"]
  });
  assert.equal(failed.isError, true);
  assert.equal(failed.errorMessage, "first failure; second failure");

  const refused = summarizeClaudeCliResult({
    type: "result",
    subtype: "success",
    is_error: true,
    result: "Credit balance is too low",
    errors: ["ignored when the CLI reports a result text"]
  });
  assert.equal(refused.isError, true);
  assert.equal(refused.errorMessage, "Credit balance is too low");

  const bare = summarizeClaudeCliResult({ type: "result", subtype: "error_during_execution" });
  assert.equal(bare.isError, true);
  assert.equal(bare.errorMessage, "Claude CLI returned an error.");

  const plain = summarizeClaudeCliResult({ type: "result", subtype: "success", is_error: false, result: "done" });
  assert.deepEqual(plain, {
    isError: false,
    stopReason: "end_turn",
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    resultText: "done"
  });
});

test("runClaudeCliTurn passes --max-budget-usd and reports a budget stop as budget_exceeded", { skip: shimUnsupported }, async () => {
  const dir = createTempDir();
  try {
    const cli = createStandInCli(dir, "current");
    const events: Array<Record<string, unknown>> = [];
    const result = await runClaudeCliTurn({ ...turnInput(dir, cli.binaryPath, events), maxBudgetUsd: 0.5 });

    const [run, ...rest] = cli.invocations();
    assert.deepEqual(rest, []);
    assert.equal(run[run.indexOf("--max-budget-usd") + 1], "0.5");
    assert.equal(run.includes("--json-schema"), false);

    // The stand-in ends with is_error, an all-zero usage block and exit code 1, as the CLI does.
    assert.equal(result.stopReason, "budget_exceeded");
    assert.equal(result.text, "echo:hello");
    assert.equal(result.costUsd, 0.0036);
    assert.deepEqual(
      [result.inputTokens, result.outputTokens, result.cacheReadTokens, result.cacheWriteTokens],
      [2, 4, 0, 29003]
    );
    assert.equal("structuredOutput" in result, false);

    const usage = events.find((ev) => ev.type === "usage.update");
    assert.equal(usage?.costUsd, 0.0036);
    assert.equal(usage?.cacheWriteTokens, 29003);
    const completion = events[events.length - 1];
    assert.equal(completion.type, "turn.complete");
    assert.equal(completion.stopReason, "budget_exceeded");
    assert.equal(completion.resultText, "echo:hello");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("runClaudeCliTurn refuses guardrails it cannot honor before starting the CLI", { skip: shimUnsupported }, async () => {
  const dir = createTempDir();
  try {
    const cli = createStandInCli(dir, "current");
    const events: Array<Record<string, unknown>> = [];

    await assert.rejects(
      () => runClaudeCliTurn({ ...turnInput(dir, cli.binaryPath, events), maxBudgetTokens: 1000 }),
      (err: unknown) => {
        assert.ok(err instanceof TurnGuardrailError);
        assert.match(err.message, /^Token budgets are enforced between model requests, which the Claude CLI runtime does not expose\./);
        assert.match(err.message, /--max-budget-usd/);
        return true;
      }
    );
    await assert.rejects(
      () =>
        runClaudeCliTurn({
          ...turnInput(dir, cli.binaryPath, events),
          outputSchema: { type: "object", properties: { link: { type: "string", format: "uri" } } }
        }),
      /- \$\.properties\.link: Unsupported keyword "format"\./
    );
    await assert.rejects(
      () => runClaudeCliTurn({ ...turnInput(dir, cli.binaryPath, events), maxBudgetUsd: 0 }),
      /The USD budget \(maxBudgetUsd\) must be a number greater than 0\./
    );

    assert.deepEqual(cli.invocations(), [], "the CLI is not started for a refused turn");
    assert.deepEqual(events, [], "a refused turn emits no events");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test(
  "runClaudeCliTurn refuses an output schema when the CLI is a batch shim",
  { skip: process.platform !== "win32" ? "batch shims exist on Windows only" : shimUnsupported },
  async () => {
    const dir = createTempDir();
    try {
      const cli = createStandInCli(dir, "current");
      const events: Array<Record<string, unknown>> = [];

      await assert.rejects(
        () => runClaudeCliTurn({ ...turnInput(dir, cli.binaryPath, events), outputSchema: answerSchema }),
        (err: unknown) => {
          assert.ok(err instanceof TurnGuardrailError);
          assert.match(err.message, /^Structured output is not available through the Claude CLI batch shim "/);
          assert.ok(err.message.includes(cli.binaryPath), "the message names the shim");
          return true;
        }
      );
      assert.deepEqual(cli.invocations(), [], "the shim is never started with a schema argument");
      assert.deepEqual(events, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
);

test(
  "runClaudeCliTurn passes --json-schema and returns the CLI's structured_output",
  { skip: process.platform === "win32" ? "the stand-in CLI is a batch shim on Windows, which cannot carry a schema" : false },
  async () => {
    const dir = createTempDir();
    try {
      const cli = createStandInCli(dir, "current");
      const events: Array<Record<string, unknown>> = [];
      const accepted = await runClaudeCliTurn({
        ...turnInput(dir, cli.binaryPath, events),
        prompt: '{"answer":"ok","count":3}',
        outputSchema: answerSchema
      });

      const [run] = cli.invocations();
      assert.equal(run[run.indexOf("--json-schema") + 1], JSON.stringify(answerSchema));
      assert.deepEqual(accepted.structuredOutput, { answer: "ok", count: 3 });
      assert.equal(accepted.stopReason, "structured_output");
      assert.equal(accepted.text, '{"answer":"ok","count":3}');
      const completion = events[events.length - 1];
      assert.equal(completion.type, "turn.complete");
      assert.equal(completion.stopReason, "structured_output");
      assert.deepEqual(completion.structuredOutput, { answer: "ok", count: 3 });

      const missing = await runClaudeCliTurn({
        ...turnInput(dir, cli.binaryPath, []),
        prompt: "plain request",
        outputSchema: answerSchema
      });
      assert.equal(missing.stopReason, "structured_output_missing");
      assert.equal(missing.text, "echo:plain request");
      assert.equal("structuredOutput" in missing, false);

      await assert.rejects(
        () =>
          runClaudeCliTurn({
            ...turnInput(dir, cli.binaryPath, []),
            prompt: '{"answer":42,"count":3}',
            outputSchema: answerSchema
          }),
        /The Claude CLI returned structured output that does not match the requested schema:\n- \$\.answer: Expected type string but received number\./
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
);
