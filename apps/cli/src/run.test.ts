import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { createBabelDaemon } from "@babel-harness/daemon";

const CLI_ENTRY = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const DAEMON_TOKEN = "cli-run-test-token";

/** Variables that could point the CLI under test at a Babel installation outside the test. */
const ISOLATED_ENV = new Set(["BABEL_HOME", "BABEL_TOKEN", "BABEL_DAEMON_URL", "SQLITE_PATH", "PORT", "BIND_HOST", "STATIC_DIR"]);

/** Private Babel home of every CLI process started here; each run also names its daemon explicitly. */
const CLI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "babel-cli-run-home-"));
after(() => {
  fs.rmSync(CLI_HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const answerSchema = {
  type: "object",
  properties: { answer: { type: "string" }, count: { type: "integer" } },
  required: ["answer", "count"],
  additionalProperties: false
};

type ChatRequest = Record<string, unknown>;

const textChunk = (text: string) => ({ choices: [{ delta: { content: text } }] });
const toolCallChunk = (id: string, name: string, args: Record<string, unknown>) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }]
});
/** Usage of one request. `cachedTokens`, when given, is the part of `promptTokens` read from the provider's prompt cache. */
const usageChunk = (promptTokens: number, completionTokens: number, cachedTokens?: number) => ({
  choices: [],
  usage: {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    ...(cachedTokens === undefined ? {} : { prompt_tokens_details: { cached_tokens: cachedTokens } })
  }
});

function lastUserPrompt(body: ChatRequest): string {
  const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : [];
  const user = [...messages].reverse().find((m) => m.role === "user");
  return typeof user?.content === "string" ? user.content : "";
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

interface PairedDaemon {
  url: string;
  workspace: string;
  modelId: string;
  /** Every chat completion request the scripted provider received. */
  requests: ChatRequest[];
}

/**
 * Runs `fn` against a daemon with a private home whose only model is served by an OpenAI-compatible
 * endpoint; `respond` returns the stream chunks of each reply.
 */
async function withPairedDaemon(
  respond: (body: ChatRequest, ordinal: number) => unknown[],
  fn: (ctx: PairedDaemon) => Promise<void>
): Promise<void> {
  const requests: ChatRequest[] = [];
  const provider = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as ChatRequest;
      requests.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const chunk of respond(body, requests.length)) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  const providerPort = await listen(provider);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "babel-cli-run-"));
  const workspace = path.join(home, "workspace");
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "notes.txt"), "notes\n", "utf8");

  const daemon = await createBabelDaemon({
    port: 0,
    bindHost: "127.0.0.1",
    babelHomeDir: home,
    sqlitePath: path.join(home, "babel.sqlite"),
    vaultKeyPath: path.join(home, "vault.key"),
    userModulesDir: path.join(home, "modules"),
    defaultWorkspaceDir: workspace,
    staticDir: null,
    authToken: DAEMON_TOKEN
  });
  const registered = daemon.providers.upsert({
    name: "Scripted Provider",
    kind: "openai",
    baseUrl: `http://127.0.0.1:${providerPort}/v1`,
    apiKey: "scripted-key",
    defaultModels: ["scripted-model"]
  });
  const port = await daemon.listen();

  try {
    await fn({ url: `http://127.0.0.1:${port}`, workspace, modelId: `${registered.id}::scripted-model`, requests });
  } finally {
    await daemon.close();
    await closeServer(provider);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

interface CliRun {
  code: number | null;
  /** The JSON document the command printed on stdout. */
  envelope: Record<string, unknown>;
}

/** Runs the built CLI in a child process and parses the envelope it prints for --json. */
function runBabel(argv: string[]): Promise<CliRun> {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !ISOLATED_ENV.has(name.toUpperCase()))
  );
  env.BABEL_HOME = CLI_HOME;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...argv], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        resolve({ code, envelope: JSON.parse(stdout) as Record<string, unknown> });
      } catch {
        reject(new Error(`The CLI printed no JSON envelope (exit code ${code}).\nstdout: ${stdout}\nstderr: ${stderr}`));
      }
    });
  });
}

/** Arguments of a headless JSON run against the daemon of `ctx`, which must be given explicitly. */
function runArgs(ctx: PairedDaemon, prompt: string, ...flags: string[]): string[] {
  return [
    "run",
    prompt,
    "--json",
    "--no-stdin",
    "--model",
    ctx.modelId,
    "--mode",
    "review",
    "--cwd",
    ctx.workspace,
    "--url",
    ctx.url,
    "--token",
    DAEMON_TOKEN,
    ...flags
  ];
}

function advertisedSubmitSchema(request: ChatRequest): unknown {
  const tools = (request.tools ?? []) as Array<{ function: { name: string; parameters: unknown } }>;
  return tools.find((tool) => tool.function.name === "babel_submit_result")?.function.parameters;
}

test("babel run --output-schema returns the accepted result as structuredOutput in the babel.run/v1 envelope", async () => {
  await withPairedDaemon(
    () => [toolCallChunk("call_1", "babel_submit_result", { answer: "ok", count: 3 }), usageChunk(120, 30)],
    async (ctx) => {
      const schemaFile = path.join(ctx.workspace, "answer.schema.json");
      fs.writeFileSync(schemaFile, JSON.stringify(answerSchema, null, 2), "utf8");

      const fromFile = await runBabel(runArgs(ctx, "Answer in the requested shape", "--output-schema", schemaFile, "--max-budget-tokens", "5000"));
      assert.equal(fromFile.code, 0);
      const envelope = fromFile.envelope;
      assert.equal(envelope.schema, "babel.run/v1");
      assert.equal(envelope.ok, true);
      assert.equal(envelope.status, "completed");
      assert.equal(envelope.exitCode, 0);
      assert.equal(envelope.error, null);
      assert.equal(envelope.modelId, ctx.modelId);
      assert.equal(envelope.stopReason, "structured_output");
      assert.deepEqual(envelope.structuredOutput, { answer: "ok", count: 3 });
      assert.equal(envelope.result, '{"answer":"ok","count":3}');
      assert.equal(envelope.text, '{"answer":"ok","count":3}', "without prose the accepted result is the reply text");
      assert.deepEqual(
        (envelope.toolCalls as Array<{ name: string; ok?: boolean }>).map((call) => [call.name, call.ok]),
        [["babel_submit_result", true]]
      );
      const usage = envelope.usage as Record<string, unknown>;
      assert.deepEqual(
        [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens],
        [120, 30, 0, 0]
      );
      assert.equal(ctx.requests.length, 1, "an accepted result ends the turn without another model request");
      assert.deepEqual(advertisedSubmitSchema(ctx.requests[0]), answerSchema, "the schema file reaches the model as the tool schema");

      const inline = await runBabel(runArgs(ctx, "Answer in the requested shape", `--output-schema=${JSON.stringify(answerSchema)}`));
      assert.equal(inline.code, 0);
      assert.equal(inline.envelope.status, "completed");
      assert.deepEqual(inline.envelope.structuredOutput, { answer: "ok", count: 3 });
      assert.deepEqual(advertisedSubmitSchema(ctx.requests[1]), answerSchema, "inline JSON is accepted in place of a file");
    }
  );
});

test("babel run --json reports the prompt tokens read from the provider's cache apart from the input tokens", async () => {
  await withPairedDaemon(
    // The second request of the turn reads 380 of its 500 prompt tokens from the cache.
    (_body, ordinal) =>
      ordinal === 1
        ? [toolCallChunk("call_1", "babel_fs_list", { path: "." }), usageChunk(400, 20)]
        : [textChunk("One file."), usageChunk(500, 40, 380)],
    async (ctx) => {
      const run = await runBabel(runArgs(ctx, "List the workspace"));
      assert.equal(run.code, 0);
      assert.equal(run.envelope.status, "completed");
      assert.equal(run.envelope.text, "One file.");
      assert.equal(ctx.requests.length, 2);
      const usage = run.envelope.usage as Record<string, unknown>;
      assert.deepEqual(
        [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens],
        [520, 60, 380, 0],
        "cached prompt tokens are counted once, as cache reads"
      );
    }
  );
});

test("babel run exits with code 2 when a turn ends without the requested result or at its token budget", async () => {
  await withPairedDaemon(
    (body, ordinal) =>
      lastUserPrompt(body) === "Reply in prose"
        ? [textChunk("The answer is ok."), usageChunk(80, 20)]
        : [toolCallChunk(`call_${ordinal}`, "babel_fs_list", { path: "." }), usageChunk(500, 100)],
    async (ctx) => {
      const missing = await runBabel(runArgs(ctx, "Reply in prose", `--output-schema=${JSON.stringify(answerSchema)}`));
      assert.equal(missing.code, 2);
      assert.equal(missing.envelope.ok, false);
      assert.equal(missing.envelope.status, "incomplete");
      assert.equal(missing.envelope.exitCode, 2);
      assert.equal(missing.envelope.stopReason, "structured_output_missing");
      assert.equal(missing.envelope.error, "Turn did not finish cleanly (structured_output_missing).");
      assert.equal(missing.envelope.result, "The answer is ok.");
      assert.equal("structuredOutput" in missing.envelope, false);

      const requestsBefore = ctx.requests.length;
      const capped = await runBabel(runArgs(ctx, "List the workspace", "--max-budget-tokens", "1000"));
      assert.equal(capped.code, 2);
      assert.equal(capped.envelope.ok, false);
      assert.equal(capped.envelope.status, "incomplete");
      assert.equal(capped.envelope.exitCode, 2);
      assert.equal(capped.envelope.stopReason, "budget_exceeded");
      assert.equal(capped.envelope.error, "Turn stopped before completion: the budget was reached (budget_exceeded).");
      assert.equal(ctx.requests.length - requestsBefore, 2, "600 tokens allow a second request, 1200 tokens forbid a third");
      const usage = capped.envelope.usage as Record<string, unknown>;
      assert.deepEqual([usage.inputTokens, usage.outputTokens], [1000, 200]);
      assert.deepEqual(
        (capped.envelope.toolCalls as Array<{ name: string; ok?: boolean }>).map((call) => [call.name, call.ok]),
        [
          ["babel_fs_list", true],
          ["babel_fs_list", true]
        ]
      );
    }
  );
});

test("babel run reports a guardrail that cannot be parsed or enforced as an error and starts no turn", async () => {
  const parseFailure = await runBabel(["run", "hello", "--json", "--max-budget-tokens", "1.5"]);
  assert.equal(parseFailure.code, 2);
  assert.deepEqual(parseFailure.envelope, {
    schema: "babel.run/v1",
    ok: false,
    status: "error",
    exitCode: 2,
    error: "Invalid --max-budget-tokens value. Expected a positive integer."
  });

  await withPairedDaemon(
    () => [textChunk("ok")],
    async (ctx) => {
      const usdCap = await runBabel(runArgs(ctx, "hello", "--max-budget-usd", "0.5"));
      assert.equal(usdCap.code, 1);
      assert.equal(usdCap.envelope.ok, false);
      assert.equal(usdCap.envelope.status, "error");
      assert.equal(usdCap.envelope.exitCode, 1);
      assert.match(
        String(usdCap.envelope.error),
        /^USD spend caps require a runtime that reports USD cost, such as the Claude CLI\..*--max-budget-tokens \/ maxBudgetTokens\)\.$/
      );
      assert.equal(ctx.requests.length, 0, "the provider is never contacted");

      const unsupportedSchema = await runBabel(
        runArgs(ctx, "hello", `--output-schema=${JSON.stringify({ type: "object", properties: { id: { type: "string", format: "uuid" } } })}`)
      );
      assert.equal(unsupportedSchema.code, 1);
      assert.equal(unsupportedSchema.envelope.status, "error");
      assert.match(String(unsupportedSchema.envelope.error), /Unsupported keyword "format"\./);
      assert.equal(ctx.requests.length, 0);
    }
  );
});

test("babel run refuses turn guardrails when the connected daemon does not advertise support for them", async () => {
  // A daemon built before turn guardrails existed: it pairs normally but lacks the feature flag.
  const seen: string[] = [];
  const olderDaemon = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const replies: Record<string, unknown> = {
      "/health": { ok: true },
      "/api/profile": { profile: {} },
      "/api/bootstrap": { manifest: { features: { remoteNodes: true } }, profile: {} }
    };
    const reply = req.method === "GET" ? replies[req.url ?? ""] : undefined;
    res.writeHead(reply ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(reply ?? { error: "Not found" }));
  });
  const port = await listen(olderDaemon);
  try {
    const url = `http://127.0.0.1:${port}`;
    for (const flags of [
      ["--max-budget-tokens", "1000"],
      ["--max-budget-usd", "1"],
      [`--output-schema=${JSON.stringify(answerSchema)}`]
    ]) {
      const refused = await runBabel(["run", "hello", "--json", "--no-stdin", "--url", url, "--token", DAEMON_TOKEN, ...flags]);
      assert.equal(refused.code, 1, flags[0]);
      assert.deepEqual(refused.envelope, {
        schema: "babel.run/v1",
        ok: false,
        status: "error",
        exitCode: 1,
        error:
          "The connected Babel daemon does not support --output-schema, --max-budget-usd or --max-budget-tokens. Restart it on the current build and retry."
      });
    }
    assert.deepEqual(
      seen.filter((entry) => !entry.startsWith("GET ")),
      [],
      "no session is created and no turn is posted"
    );
    assert.ok(seen.includes("GET /api/bootstrap"));
  } finally {
    await closeServer(olderDaemon);
  }
});
