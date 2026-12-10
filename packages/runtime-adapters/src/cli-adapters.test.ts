import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyMaxTurnsProbeOutput, probeClaudeMaxTurnsSupport, runClaudeCliTurn } from "../dist/index.js";

/**
 * Stand-in for the Claude CLI. It reproduces the option-parser replies the adapter probes for and
 * a minimal stream-json transcript; every invocation is appended to a log for assertions.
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

let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  prompt += chunk;
});
process.stdin.on("end", () => {
  const emit = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
  const usage = { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 11, cache_creation_input_tokens: 13 };
  emit({ type: "system", subtype: "init", session_id: "stand-in-session", model: "stand-in-model" });
  emit({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text: "echo:" + prompt } }
  });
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
