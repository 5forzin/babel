import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  TurnGuardrailError,
  buildClaudeGuardrailArgs,
  buildClaudeMcpConfig,
  buildClaudePermissionArgs,
  classifyMaxTurnsProbeOutput,
  compileJsonSchema,
  isWindowsBatchShim,
  mcpToolName,
  prepareClaudeLaunchFiles,
  probeClaudeMaxTurnsSupport,
  renderPriorConversation,
  runClaudeCliTurn,
  summarizeClaudeCliResult
} from "../dist/index.js";
import type { ConversationMessage } from "../dist/index.js";

/**
 * Stand-in for the Claude CLI. It reproduces the option-parser replies the adapter probes for and
 * a minimal stream-json transcript; every invocation is appended to a log for assertions.
 *
 * With --max-budget-usd it ends the turn the way the CLI reports an exhausted budget. With
 * --json-schema it returns the prompt, parsed as JSON, as the structured output, so a test chooses
 * the returned value through its prompt; a prompt that is not JSON yields no structured output.
 *
 * Every turn also records what its launch files held while it ran (the adapter removes them when
 * the turn ends), and a prompt of the form "scenario:<name>" selects one of the special
 * transcripts defined at the top of the turn handler.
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

  const readFlagFile = (flag) => {
    const index = args.indexOf(flag);
    if (index === -1) return null;
    try {
      return fs.readFileSync(args[index + 1], "utf8");
    } catch (err) {
      return "unreadable: " + err.message;
    }
  };
  fs.appendFileSync(
    logPath + ".launch",
    JSON.stringify({
      systemPrompt: readFlagFile("--append-system-prompt-file"),
      mcpConfig: readFlagFile("--mcp-config"),
      mcpToolIdleTimeout: process.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT ?? null
    }) + "\\n"
  );

  emit({ type: "system", subtype: "init", session_id: "stand-in-session", model: "stand-in-model" });
  const succeed = (text, extra) =>
    emit({ type: "result", subtype: "success", is_error: false, result: text, session_id: "stand-in-session", usage, ...extra });

  if (prompt === "scenario:crash") {
    console.error("stand-in crash");
    process.exit(3);
  }
  if (prompt === "scenario:hang") {
    setInterval(() => {}, 1000);
    return;
  }
  if (prompt === "scenario:slow-first-token") {
    // The CLI measures its duration from its own start, which the adapter cannot see.
    setTimeout(() => {
      emitText("late");
      succeed("late", { duration_ms: 20 });
    }, 250);
    return;
  }
  if (prompt === "scenario:late-ttft") {
    emitText("ok");
    succeed("ok", { ttft_ms: 900, duration_ms: 400 });
    return;
  }
  if (prompt === "scenario:mcp-tool") {
    emit({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "toolu_stand_in", name: "mcp__babel__babel_library_search", input: { query: "card" } }
        ]
      }
    });
    emit({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_stand_in",
            content: [
              { type: "text", text: "- [card-1] Spotlight card" },
              { type: "image", source: {} },
              { type: "text", text: "- [card-2] Pricing card" }
            ]
          }
        ]
      }
    });
    emitText("done");
    succeed("done");
    return;
  }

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

/** What the launch files of one turn held while the stand-in CLI was running. */
interface StandInLaunch {
  systemPrompt: string | null;
  mcpConfig: string | null;
  mcpToolIdleTimeout: string | null;
}

interface StandInCli {
  binaryPath: string;
  /** Recorded argument lists, excluding the version check issued by binary detection. */
  invocations: () => string[][];
  /** One record per turn that reached the transcript stage, in order. */
  launches: () => StandInLaunch[];
}

function readJsonLines<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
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
    invocations: () => readJsonLines<string[]>(logPath).filter((args) => !args.includes("--version")),
    launches: () => readJsonLines<StandInLaunch>(`${logPath}.launch`)
  };
}

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

/** Runs `fn` with the idle limit for MCP tool calls absent from the environment the CLI inherits. */
async function withoutInheritedIdleTimeout<T>(fn: () => Promise<T>): Promise<T> {
  const key = "CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT";
  const previous = process.env[key];
  delete process.env[key];
  try {
    return await fn();
  } finally {
    if (previous !== undefined) process.env[key] = previous;
  }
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

test("summarizeClaudeCliResult bounds the time to first token by the reported duration", () => {
  const late = summarizeClaudeCliResult({ type: "result", subtype: "success", is_error: false, ttft_ms: 900, duration_ms: 400 });
  assert.equal(late.ttftMs, 400);
  assert.equal(late.durationMs, 400);

  const early = summarizeClaudeCliResult({ type: "result", subtype: "success", is_error: false, ttft_ms: 120, duration_ms: 400 });
  assert.equal(early.ttftMs, 120);

  const withoutDuration = summarizeClaudeCliResult({ type: "result", subtype: "success", is_error: false, ttft_ms: 900 });
  assert.equal(withoutDuration.ttftMs, 900, "without a duration there is nothing to bound the value by");
  assert.equal("durationMs" in withoutDuration, false);
});

const bridge = { url: "http://127.0.0.1:8123/mcp", token: "bridge-token-0123456789" };

test("buildClaudeMcpConfig describes the bridge as the only HTTP server, or no server at all", () => {
  assert.deepEqual(buildClaudeMcpConfig(), { mcpServers: {} });
  assert.deepEqual(buildClaudeMcpConfig(bridge), {
    mcpServers: {
      babel: {
        type: "http",
        url: "http://127.0.0.1:8123/mcp",
        headers: { Authorization: "Bearer bridge-token-0123456789" }
      }
    }
  });
  assert.deepEqual(Object.keys(buildClaudeMcpConfig({ ...bridge, serverName: "babel_dev-2" }).mcpServers), ["babel_dev-2"]);
  assert.equal(mcpToolName("babel_dev-2", "babel_research"), "mcp__babel_dev-2__babel_research");

  assert.throws(() => buildClaudeMcpConfig({ ...bridge, serverName: "babel dev" }), /Invalid MCP bridge server name "babel dev"/);
  assert.throws(() => buildClaudeMcpConfig({ ...bridge, serverName: "babel;rm" }), /Invalid MCP bridge server name/);
  assert.throws(() => buildClaudeMcpConfig({ ...bridge, token: "  " }), /needs both an endpoint URL and a token/);
  assert.throws(() => buildClaudeMcpConfig({ ...bridge, url: "" }), /needs both an endpoint URL and a token/);
});

test("buildClaudePermissionArgs maps each permission mode to the flags of the Claude CLI", () => {
  const mutating = "Edit,Write,NotebookEdit,Bash,PowerShell";
  const prompting = { ...bridge, permissionPromptTool: "babel_approve" };
  const askPrompt = "mcp__babel__babel_approve";

  // Nobody answers a prompt: whatever a mode would ask about is denied without waiting.
  const headless: Array<[string | undefined, string[]]> = [
    ["review", ["--permission-mode", "dontAsk", "--permission-prompts", "none", "--disallowedTools", mutating]],
    ["ask", ["--permission-mode", "manual", "--permission-prompts", "none"]],
    ["auto", ["--permission-mode", "acceptEdits", "--permission-prompts", "none"]],
    [undefined, ["--permission-mode", "acceptEdits", "--permission-prompts", "none"]],
    ["full", ["--permission-mode", "bypassPermissions", "--permission-prompts", "none"]]
  ];
  for (const [permissionMode, expected] of headless) {
    const mode = permissionMode as "review" | "ask" | "auto" | "full" | undefined;
    assert.deepEqual(buildClaudePermissionArgs({ permissionMode: mode }), expected, `no bridge, mode ${permissionMode}`);
    assert.deepEqual(buildClaudePermissionArgs({ permissionMode: mode, bridge }), expected, `bridge without a prompt tool, mode ${permissionMode}`);
  }

  // A bridge that names a prompt tool makes the modes that ask send their questions to it.
  const withPrompt = (cliMode: string) => [
    "--permission-mode",
    cliMode,
    "--permission-prompts",
    "host",
    "--permission-prompt-tool",
    askPrompt,
    "--disallowedTools",
    askPrompt
  ];
  assert.deepEqual(buildClaudePermissionArgs({ permissionMode: "ask", bridge: prompting }), withPrompt("manual"));
  assert.deepEqual(buildClaudePermissionArgs({ permissionMode: "auto", bridge: prompting }), withPrompt("acceptEdits"));
  assert.deepEqual(buildClaudePermissionArgs({ bridge: prompting }), withPrompt("acceptEdits"));
  assert.equal(
    flagValue(buildClaudePermissionArgs({ permissionMode: "ask", bridge: { ...prompting, serverName: "babel_dev" } }), "--permission-prompt-tool"),
    "mcp__babel_dev__babel_approve",
    "the prompt tool is named under the server the bridge is registered as"
  );

  // The modes that never ask ignore a prompt tool.
  assert.deepEqual(buildClaudePermissionArgs({ permissionMode: "review", bridge: prompting }), headless[0][1]);
  assert.deepEqual(buildClaudePermissionArgs({ permissionMode: "full", bridge: prompting }), headless[4][1]);

  const withoutTools = buildClaudePermissionArgs({ enableTools: false, permissionMode: "full", bridge: prompting });
  assert.deepEqual(withoutTools.slice(0, 5), ["--permission-mode", "dontAsk", "--permission-prompts", "none", "--disallowedTools"]);
  for (const tool of ["Bash", "PowerShell", "Edit", "Write", "NotebookEdit", "Read", "Glob", "Grep", "WebFetch", "WebSearch"]) {
    assert.ok(withoutTools[5].split(",").includes(tool), `${tool} is withheld from a turn without tools`);
  }
  assert.equal(withoutTools.length, 6);

  for (const permissionPromptTool of ["babel approve", "babel;approve", "a,b", "babel\napprove", 'babel"approve']) {
    assert.throws(
      () => buildClaudePermissionArgs({ permissionMode: "ask", bridge: { ...bridge, permissionPromptTool } }),
      /Invalid permission prompt tool name/,
      `${JSON.stringify(permissionPromptTool)} must never reach the command line`
    );
  }
  // A name is only ever passed behind the MCP prefix, so one that looks like a flag is not read as one.
  const dashed = buildClaudePermissionArgs({ permissionMode: "ask", bridge: { ...bridge, permissionPromptTool: "--model" } });
  assert.equal(flagValue(dashed, "--permission-prompt-tool"), "mcp__babel__--model");
  assert.equal(dashed.includes("--model"), false);
});

test(
  "runClaudeCliTurn asks the bridge's prompt tool in the modes that ask and nobody otherwise",
  { skip: shimUnsupported },
  async () => {
    const dir = createTempDir();
    try {
      const cli = createStandInCli(dir, "current");
      const prompting = { ...bridge, permissionPromptTool: "babel_approve" };
      const runs: Array<Partial<Parameters<typeof runClaudeCliTurn>[0]>> = [
        { permissionMode: "ask", mcpBridge: prompting },
        { permissionMode: "auto", mcpBridge: prompting },
        { permissionMode: "ask", mcpBridge: bridge },
        { permissionMode: "auto", mcpBridge: bridge },
        { permissionMode: "full", mcpBridge: prompting },
        { permissionMode: "review", mcpBridge: prompting },
        { permissionMode: "ask", mcpBridge: prompting, enableTools: false }
      ];
      for (const overrides of runs) {
        await runClaudeCliTurn({ ...turnInput(dir, cli.binaryPath, []), ...overrides });
      }

      const [askPrompting, autoPrompting, askHeadless, autoHeadless, full, review, withoutTools] = cli.invocations();
      for (const [run, cliMode] of [
        [askPrompting, "manual"],
        [autoPrompting, "acceptEdits"]
      ] as const) {
        assert.equal(flagValue(run, "--permission-mode"), cliMode);
        assert.equal(flagValue(run, "--permission-prompts"), "host");
        assert.equal(flagValue(run, "--permission-prompt-tool"), "mcp__babel__babel_approve");
        assert.equal(flagValue(run, "--disallowedTools"), "mcp__babel__babel_approve", "the model cannot call the prompt tool itself");
        assert.equal(flagValue(run, "--allowedTools"), "mcp__babel");
      }
      for (const [run, cliMode] of [
        [askHeadless, "manual"],
        [autoHeadless, "acceptEdits"],
        [full, "bypassPermissions"],
        [review, "dontAsk"],
        [withoutTools, "dontAsk"]
      ] as const) {
        assert.equal(flagValue(run, "--permission-mode"), cliMode);
        assert.equal(flagValue(run, "--permission-prompts"), "none");
        assert.equal(run.includes("--permission-prompt-tool"), false);
      }
      assert.equal(askHeadless.includes("--disallowedTools"), false);
      assert.equal(flagValue(review, "--disallowedTools"), "Edit,Write,NotebookEdit,Bash,PowerShell");
      assert.equal(withoutTools.includes("--allowedTools"), false, "a turn without tools has no bridge to ask");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
);

test("prepareClaudeLaunchFiles writes the prompt and the MCP configuration into a private directory", () => {
  const launch = prepareClaudeLaunchFiles({ systemContext: "  Follow the playbooks.\nLine two.  ", bridge });
  try {
    assert.equal(path.dirname(launch.dir), path.resolve(os.tmpdir()));
    assert.match(path.basename(launch.dir), /^babel-claude-/);

    const promptPath = flagValue(launch.args, "--append-system-prompt-file");
    const configPath = flagValue(launch.args, "--mcp-config");
    assert.ok(promptPath && configPath);
    assert.equal(path.dirname(promptPath), launch.dir);
    assert.equal(path.dirname(configPath), launch.dir);
    assert.equal(launch.args.includes("--strict-mcp-config"), true);
    assert.equal(fs.readFileSync(promptPath, "utf8"), "Follow the playbooks.\nLine two.");
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")), buildClaudeMcpConfig(bridge));
    assert.equal(
      launch.args.some((arg) => arg.includes(bridge.token)),
      false,
      "the token is handed over in a file, never as an argument"
    );
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(launch.dir).mode & 0o077, 0, "the directory is closed to other users");
      assert.equal(fs.statSync(configPath).mode & 0o077, 0, "the file that holds the token is closed to other users");
    }
  } finally {
    launch.dispose();
  }
  assert.equal(fs.existsSync(launch.dir), false);
  launch.dispose();

  const bare = prepareClaudeLaunchFiles({ systemContext: "   " });
  try {
    assert.equal(bare.args.includes("--append-system-prompt-file"), false, "an empty prompt is not passed at all");
    assert.deepEqual(bare.args.slice(0, 1), ["--mcp-config"]);
    assert.deepEqual(JSON.parse(fs.readFileSync(bare.args[1], "utf8")), { mcpServers: {} });
    assert.deepEqual(bare.args.slice(2), ["--strict-mcp-config"]);
  } finally {
    bare.dispose();
  }
  assert.equal(fs.existsSync(bare.dir), false);

  assert.throws(() => prepareClaudeLaunchFiles({ bridge: { ...bridge, serverName: "no spaces" } }), /Invalid MCP bridge server name/);
});

test(
  "runClaudeCliTurn hands the system prompt and the bridge over as files and removes them after the turn",
  { skip: shimUnsupported },
  async () => {
    const dir = createTempDir();
    try {
      const cli = createStandInCli(dir, "current");
      // Longer than a command line may be, with characters a shell would interpret.
      const systemContext = [
        "[Babel Learned Playbooks]",
        '- (global) Quoting: keep "double" and \'single\' quotes, %PATH%, ^carets, a|pipe, <tags> & ampersands.',
        ...Array.from({ length: 400 }, (_, index) => `- (global) Rule ${index}: ${"x".repeat(40)}`),
        "[End of context]"
      ].join("\n");
      assert.ok(systemContext.length > 16_000);

      const events: Array<Record<string, unknown>> = [];
      const result = await runClaudeCliTurn({
        ...turnInput(dir, cli.binaryPath, events),
        systemContext,
        permissionMode: "auto",
        mcpBridge: bridge
      });
      assert.equal(result.text, "echo:hello");

      const [run, ...rest] = cli.invocations();
      assert.deepEqual(rest, []);
      assert.equal(run.includes("--append-system-prompt"), false, "the prompt is no longer an inline argument");
      assert.equal(run.includes("--strict-mcp-config"), true);
      assert.equal(flagValue(run, "--allowedTools"), "mcp__babel");
      assert.equal(flagValue(run, "--permission-mode"), "acceptEdits");
      assert.equal(run.some((arg) => arg.includes(bridge.token)), false, "the bridge token never reaches the command line");

      const promptPath = flagValue(run, "--append-system-prompt-file");
      const configPath = flagValue(run, "--mcp-config");
      assert.ok(promptPath && configPath);
      assert.equal(path.dirname(promptPath), path.dirname(configPath));
      assert.match(path.basename(path.dirname(configPath)), /^babel-claude-/);

      const [launch] = cli.launches();
      assert.equal(launch.systemPrompt, systemContext, "the whole prompt arrives, unshortened and unaltered");
      assert.deepEqual(JSON.parse(launch.mcpConfig ?? "null"), buildClaudeMcpConfig(bridge));
      assert.equal(launch.mcpToolIdleTimeout, "0");

      assert.equal(fs.existsSync(path.dirname(configPath)), false, "the launch files are gone once the turn has ended");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
);

test(
  "runClaudeCliTurn starts every turn on a strict MCP configuration, which is empty without a bridge",
  { skip: shimUnsupported },
  async () => {
    const dir = createTempDir();
    try {
      const cli = createStandInCli(dir, "current");
      await withoutInheritedIdleTimeout(async () => {
        await runClaudeCliTurn(turnInput(dir, cli.binaryPath, []));
        // A turn without tools gets no bridge, even when one is attached.
        await runClaudeCliTurn({ ...turnInput(dir, cli.binaryPath, []), enableTools: false, mcpBridge: bridge });
        await runClaudeCliTurn({
          ...turnInput(dir, cli.binaryPath, []),
          permissionMode: "review",
          mcpBridge: { ...bridge, serverName: "babel_dev" }
        });
      });

      const [plain, withoutTools, review] = cli.invocations();
      const [plainLaunch, withoutToolsLaunch, reviewLaunch] = cli.launches();

      for (const [run, launch] of [
        [plain, plainLaunch],
        [withoutTools, withoutToolsLaunch]
      ] as const) {
        assert.equal(run.includes("--strict-mcp-config"), true);
        assert.equal(run.includes("--allowedTools"), false);
        assert.equal(run.includes("--append-system-prompt-file"), false);
        assert.deepEqual(JSON.parse(launch.mcpConfig ?? "null"), { mcpServers: {} });
        assert.equal(launch.systemPrompt, null);
        assert.equal(launch.mcpToolIdleTimeout, null, "the idle limit is only lifted for a turn that has a bridge");
      }
      assert.equal(flagValue(withoutTools, "--permission-mode"), "dontAsk");

      assert.equal(flagValue(review, "--permission-mode"), "dontAsk");
      assert.equal(flagValue(review, "--disallowedTools"), "Edit,Write,NotebookEdit,Bash,PowerShell");
      assert.equal(flagValue(review, "--allowedTools"), "mcp__babel_dev", "a read-only turn still reaches the bridge");
      assert.deepEqual(Object.keys((JSON.parse(reviewLaunch.mcpConfig ?? "{}") as { mcpServers: object }).mcpServers), ["babel_dev"]);
      assert.equal(reviewLaunch.mcpToolIdleTimeout, "0");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
);

test(
  "runClaudeCliTurn removes the launch files when the CLI fails and when the turn is aborted",
  { skip: shimUnsupported },
  async () => {
    const dir = createTempDir();
    try {
      const cli = createStandInCli(dir, "current");
      const launchDirOf = (run: string[]): string => path.dirname(flagValue(run, "--mcp-config") ?? "");

      await assert.rejects(
        () =>
          runClaudeCliTurn({
            ...turnInput(dir, cli.binaryPath, []),
            prompt: "scenario:crash",
            systemContext: "context",
            mcpBridge: bridge
          }),
        /stand-in crash/
      );
      const crashed = cli.invocations()[0];
      assert.match(path.basename(launchDirOf(crashed)), /^babel-claude-/);
      assert.equal(fs.existsSync(launchDirOf(crashed)), false, "a failed turn leaves no token behind");

      const controller = new AbortController();
      const hanging = runClaudeCliTurn({
        ...turnInput(dir, cli.binaryPath, []),
        prompt: "scenario:hang",
        systemContext: "context",
        mcpBridge: bridge,
        signal: controller.signal,
        onEvent(ev: unknown) {
          if ((ev as { type?: string }).type === "session.init") controller.abort();
        }
      });
      await assert.rejects(() => hanging, /Execution aborted by user\./);
      const aborted = cli.invocations()[1];
      assert.notEqual(launchDirOf(aborted), launchDirOf(crashed), "every turn gets a directory of its own");
      assert.equal(fs.existsSync(launchDirOf(aborted)), false, "an aborted turn leaves no token behind");

      await assert.rejects(
        () => runClaudeCliTurn({ ...turnInput(dir, cli.binaryPath, []), mcpBridge: { ...bridge, serverName: "bad name" } }),
        /Invalid MCP bridge server name "bad name"/
      );
      assert.equal(cli.invocations().length, 2, "the CLI is not started with an unusable bridge");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
);

test(
  "runClaudeCliTurn never reports a time to first token beyond the duration of the turn",
  { skip: shimUnsupported },
  async () => {
    const dir = createTempDir();
    try {
      const cli = createStandInCli(dir, "current");

      // The CLI reports a duration shorter than the time the adapter waited for the first token.
      const slowEvents: Array<Record<string, unknown>> = [];
      const slow = await runClaudeCliTurn({ ...turnInput(dir, cli.binaryPath, slowEvents), prompt: "scenario:slow-first-token" });
      assert.equal(slow.durationMs, 20);
      assert.equal(slow.ttftMs, 20, "the locally measured value is bounded by the reported duration");
      const slowUsage = slowEvents.find((ev) => ev.type === "usage.update");
      assert.equal(slowUsage?.ttftMs, 20);
      assert.equal(slowUsage?.durationMs, 20);

      // The CLI itself reports a time to first token beyond its duration.
      const lateEvents: Array<Record<string, unknown>> = [];
      const late = await runClaudeCliTurn({ ...turnInput(dir, cli.binaryPath, lateEvents), prompt: "scenario:late-ttft" });
      assert.equal(late.durationMs, 400);
      assert.equal(late.ttftMs, 400);
      assert.equal(lateEvents.find((ev) => ev.type === "usage.update")?.ttftMs, 400);

      // Without a reported duration both figures come from the adapter's clock and stay ordered.
      const plain = await runClaudeCliTurn(turnInput(dir, cli.binaryPath, []));
      assert.ok(typeof plain.ttftMs === "number" && plain.ttftMs <= plain.durationMs);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
);

test("runClaudeCliTurn summarizes the text blocks of an MCP tool result", { skip: shimUnsupported }, async () => {
  const dir = createTempDir();
  try {
    const cli = createStandInCli(dir, "current");
    const events: Array<Record<string, unknown>> = [];
    await runClaudeCliTurn({ ...turnInput(dir, cli.binaryPath, events), prompt: "scenario:mcp-tool", mcpBridge: bridge });

    const started = events.find((ev) => ev.type === "tool.start");
    assert.equal(started?.name, "mcp__babel__babel_library_search");
    assert.equal(started?.callId, "toolu_stand_in");
    const ended = events.find((ev) => ev.type === "tool.end");
    assert.equal(ended?.callId, "toolu_stand_in");
    assert.equal(ended?.ok, true);
    assert.equal(ended?.outputSummary, "- [card-1] Spotlight card\n- [card-2] Pricing card");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/** Twelve alternating messages, "message 1" to "message 12". */
function numberedConversation(): ConversationMessage[] {
  return Array.from({ length: 12 }, (_, index) => ({
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `message ${index + 1}`
  }));
}

const EARLIER_CONVERSATION: ConversationMessage = {
  role: "user",
  content: "[Earlier conversation]\nSummary of the compacted conversation:\nGoal:\nShip the parser\n[End of earlier conversation]",
  pinned: true
};

test("renderPriorConversation keeps pinned context whole ahead of the ten most recent messages", () => {
  const recent = numberedConversation();
  const lastTen = recent
    .slice(-10)
    .map((message) => `${message.role === "user" ? "User" : "Assistant"}: ${message.content}`)
    .join("\n\n");

  assert.equal(renderPriorConversation(recent), lastTen, "without pinned context only the recent messages are carried over");
  assert.equal(
    renderPriorConversation([EARLIER_CONVERSATION, ...recent]),
    `${EARLIER_CONVERSATION.content}\n\n${lastTen}`,
    "a pinned entry is kept although it is older than the ten most recent messages, and carries no speaker label"
  );
  assert.equal(renderPriorConversation([]), "");
  assert.equal(renderPriorConversation([{ role: "user", content: "   " }]), "");

  const long = renderPriorConversation([{ role: "user", content: "x".repeat(5_000) }]);
  assert.equal(long, `User: ${"x".repeat(3_000)}`, "a recent message is cut to its first 3000 characters");

  const oversized = renderPriorConversation([{ role: "user", content: `${"h".repeat(20_000)}${"t".repeat(20_000)}`, pinned: true }]);
  assert.equal(oversized, `${"h".repeat(8_000)}\n[... 24000 chars omitted ...]\n${"t".repeat(8_000)}`);
});

test(
  "runClaudeCliTurn seeds a session it cannot resume with the pinned context, and sends only the prompt when it resumes",
  { skip: shimUnsupported },
  async () => {
    const dir = createTempDir();
    try {
      const cli = createStandInCli(dir, "current");
      const history = [EARLIER_CONVERSATION, ...numberedConversation()];
      const turns = (): string[][] => cli.invocations().filter((args) => args.includes("--output-format"));

      const seeded = await runClaudeCliTurn({ ...turnInput(dir, cli.binaryPath, []), history });
      assert.equal(
        seeded.text,
        `echo:Prior conversation context:\n${renderPriorConversation(history)}\n\nCurrent user message:\nhello`
      );
      assert.ok(seeded.text.includes("Ship the parser"), "the summary of the compacted conversation reaches the CLI");
      assert.equal(seeded.text.includes("message 2\n"), false, "messages older than the recent window are not replayed");
      assert.equal(turns()[0].includes("--resume"), false);

      const resumed = await runClaudeCliTurn({
        ...turnInput(dir, cli.binaryPath, []),
        history,
        runtimeSessionId: "stand-in-session"
      });
      assert.equal(resumed.text, "echo:hello", "a resumed CLI session already holds the conversation");
      assert.equal(flagValue(turns()[1], "--resume"), "stand-in-session");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
);
