import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { createBabelDaemon } from "@babel-harness/daemon";
import { formatCacheUsage } from "../dist/ansi.js";
import { connectBabelClient } from "../dist/client.js";

const CLI_ENTRY = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const DAEMON_TOKEN = "cli-context-test-token";

/** Variables that could point the CLI under test at a Babel installation outside the test, or color its output. */
const ISOLATED_ENV = new Set([
  "BABEL_HOME",
  "BABEL_TOKEN",
  "BABEL_DAEMON_URL",
  "SQLITE_PATH",
  "PORT",
  "BIND_HOST",
  "STATIC_DIR",
  "FORCE_COLOR"
]);

/** Private Babel home of every CLI process started here; each run also names its daemon explicitly. */
const CLI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "babel-cli-context-home-"));
after(() => {
  fs.rmSync(CLI_HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function cliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !ISOLATED_ENV.has(name.toUpperCase()))
  );
  env.BABEL_HOME = CLI_HOME;
  return env;
}

type ChatRequest = Record<string, unknown>;

const textChunk = (text: string) => ({ choices: [{ delta: { content: text } }] });
/** Usage of one request: `cachedTokens` of its `promptTokens` were read from the provider's prompt cache. */
const usageChunk = (promptTokens: number, completionTokens: number, cachedTokens: number) => ({
  choices: [],
  usage: {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    prompt_tokens_details: { cached_tokens: cachedTokens }
  }
});

/** The conversation of a chat completions request: every message after the system prompt. */
function conversationOf(body: ChatRequest): Array<{ role: string; content: string }> {
  const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role: string; content: string }>) : [];
  return messages.filter((message) => message.role !== "system").map(({ role, content }) => ({ role, content }));
}

/** Resolves once `condition` holds. */
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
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
  daemon: Awaited<ReturnType<typeof createBabelDaemon>>;
  /** Every chat completion request the scripted provider received. */
  requests: ChatRequest[];
  /** Makes the provider wait with its replies to the requests that arrive from now on, until the returned function is called. */
  holdReplies: () => () => void;
}

/**
 * Runs `fn` against a daemon with a private home whose only model is served by an OpenAI-compatible
 * endpoint. That endpoint answers request number N with "Answer N." and the usage `usage` returns.
 */
async function withPairedDaemon(
  usage: (ordinal: number) => { promptTokens: number; completionTokens: number; cachedTokens: number },
  fn: (ctx: PairedDaemon) => Promise<void>
): Promise<void> {
  const requests: ChatRequest[] = [];
  let hold: Promise<void> | null = null;
  const provider = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      requests.push(JSON.parse(raw || "{}") as ChatRequest);
      const ordinal = requests.length;
      const reported = usage(ordinal);
      void (hold ?? Promise.resolve()).then(() => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify(textChunk(`Answer ${ordinal}.`))}\n\n`);
        res.write(
          `data: ${JSON.stringify(usageChunk(reported.promptTokens, reported.completionTokens, reported.cachedTokens))}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
  });
  const providerPort = await listen(provider);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "babel-cli-context-"));
  const workspace = path.join(home, "workspace");
  fs.mkdirSync(workspace);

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

  let releaseHeld = (): void => {};
  try {
    await fn({
      url: `http://127.0.0.1:${port}`,
      workspace,
      modelId: `${registered.id}::scripted-model`,
      daemon,
      requests,
      holdReplies: () => {
        let release = (): void => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        hold = gate;
        releaseHeld = () => {
          if (hold === gate) hold = null;
          release();
        };
        return releaseHeld;
      }
    });
  } finally {
    releaseHeld();
    await daemon.close();
    await closeServer(provider);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

interface TuiProcess {
  stdout: () => string;
  /** Enters one line, as a person at the terminal would. */
  type: (line: string) => void;
  /** Resolves once the TUI has printed `text` at least `count` times on stdout. */
  waitFor: (text: string, count?: number) => Promise<void>;
  /** Closes the terminal input and resolves with the exit code. */
  end: () => Promise<number | null>;
  stop: () => void;
}

/** Starts the interactive TUI of the built CLI with its terminal replaced by pipes. */
function startTui(ctx: PairedDaemon, argv: string[]): TuiProcess {
  const child = spawn(
    process.execPath,
    [CLI_ENTRY, ...argv, "--model", ctx.modelId, "--cwd", ctx.workspace, "--url", ctx.url, "--token", DAEMON_TOKEN],
    { env: cliEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
  );
  let stdout = "";
  let stderr = "";
  let exitCode: number | null | undefined;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      exitCode = code;
      resolve(code);
    });
  });

  return {
    stdout: () => stdout,
    type: (line) => {
      child.stdin.write(`${line}\n`);
    },
    waitFor: (text, count = 1) =>
      new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 30_000;
        const check = (): void => {
          if (stdout.split(text).length - 1 >= count) return resolve();
          if (exitCode !== undefined || Date.now() > deadline) {
            const why = exitCode !== undefined ? `exited with code ${exitCode}` : "did not answer in time";
            return reject(
              new Error(`The TUI ${why} before printing ${JSON.stringify(text)} ${count} time(s).\nstdout: ${stdout}\nstderr: ${stderr}`)
            );
          }
          setTimeout(check, 20);
        };
        check();
      }),
    end: () => {
      child.stdin.end();
      return new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`The TUI did not exit after its input was closed.\nstdout: ${stdout}\nstderr: ${stderr}`)),
          30_000
        );
        exited.then(resolve, reject).finally(() => clearTimeout(timer));
      });
    },
    stop: () => {
      if (exitCode === undefined) child.kill();
    }
  };
}

test("formatCacheUsage reports the tokens read and written, and the share read once any was", () => {
  assert.equal(formatCacheUsage({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), "0 read / 0 written");
  // Without a cache read there is no share to report, however much was written.
  assert.equal(
    formatCacheUsage({ inputTokens: 1_200, cacheReadTokens: 0, cacheWriteTokens: 2_500 }),
    `0 read / ${(2_500).toLocaleString()} written`
  );

  // The share is taken of all prompt tokens: those billed in full, those read and those written.
  assert.equal(
    formatCacheUsage({ inputTokens: 100, cacheReadTokens: 300, cacheWriteTokens: 0 }),
    "300 read / 0 written · 75% of prompt tokens read from cache"
  );
  assert.equal(
    formatCacheUsage({ inputTokens: 500, cacheReadTokens: 9_000, cacheWriteTokens: 500 }),
    `${(9_000).toLocaleString()} read / 500 written · 90% of prompt tokens read from cache`
  );
  assert.equal(
    formatCacheUsage({ inputTokens: 0, cacheReadTokens: 50, cacheWriteTokens: 0 }),
    "50 read / 0 written · 100% of prompt tokens read from cache"
  );
  // A share that rounds to nothing is still reported as a read.
  assert.equal(
    formatCacheUsage({ inputTokens: 100_000, cacheReadTokens: 1, cacheWriteTokens: 0 }),
    "1 read / 0 written · <1% of prompt tokens read from cache"
  );
});

test("the CLI client compacts a session and passes on why the daemon refused", async () => {
  await withPairedDaemon(
    () => ({ promptTokens: 200, completionTokens: 30, cachedTokens: 0 }),
    async (ctx) => {
      const client = await connectBabelClient({ url: ctx.url, token: DAEMON_TOKEN });
      try {
        const { session } = await client.createSession({ workspaceDir: ctx.workspace, modelId: ctx.modelId, permissionMode: "review" });
        const turn = (prompt: string) => ctx.daemon.sessions.runSessionTurn({ sessionId: session.id, prompt, onEvent() {} });

        const nothing = await client.compactSession(session.id);
        assert.deepEqual(
          [nothing.compactedMessages, nothing.summaryPreview, nothing.session.id, nothing.session.historyFloorMessageId],
          [0, "", session.id, null]
        );

        await turn("Build a CSV parser");
        const compaction = await client.compactSession(session.id);
        assert.equal(compaction.compactedMessages, 2);
        assert.equal(compaction.summaryPreview, "Goal:\nBuild a CSV parser\n\nRecent progress, oldest first:\n- Answer 1.");
        assert.equal(compaction.session.id, session.id);
        const { messages } = await client.getSessionMessages(session.id);
        const marker = messages[messages.length - 1];
        assert.deepEqual([marker.role, marker.content], ["system", "Compacted 2 messages into a summary"]);
        assert.equal(compaction.session.historyFloorMessageId, marker.id);

        assert.equal((await client.compactSession(session.id)).compactedMessages, 0, "nothing was said since");
        await assert.rejects(() => client.compactSession("sess_missing"), /^Error: Session not found\.$/);

        // While a turn of the session runs, the daemon answers 409 and the client rejects with its reason.
        const release = ctx.holdReplies();
        const running = turn("Add tests for quoted fields");
        running.catch(() => {});
        await until(() => ctx.requests.length === 2, "the request of the running turn");
        await assert.rejects(
          () => client.compactSession(session.id),
          new RegExp(`^Error: Session "${session.id}" already has an active turn running\\. Abort it first or wait for completion\\.$`)
        );
        release();
        await running;
        assert.equal((await client.compactSession(session.id)).compactedMessages, 2);
      } finally {
        await client.close();
      }
    }
  );
});

test("the TUI compacts the conversation with /compact and reports prompt-cache usage with /cost", async () => {
  await withPairedDaemon(
    // The first request reads nothing from the cache; every later one reads 80 of its 200 prompt tokens.
    (ordinal) => ({ promptTokens: 200, completionTokens: 30, cachedTokens: ordinal === 1 ? 0 : 80 }),
    async (ctx) => {
      const tui = startTui(ctx, ["--mode", "review"]);
      try {
        await tui.waitFor("/help for commands");

        tui.type("/help");
        await tui.waitFor("Replace the conversation replayed to the model by a summary to free context");

        // Before the first turn there is nothing to compact and nothing was cached.
        tui.type("/compact");
        await tui.waitFor("Nothing to compact: no messages were exchanged since the conversation started or was last compacted.");
        tui.type("/cost");
        await tui.waitFor("  This CLI:   0 turn(s) · 0 in / 0 out · $0.0000\n  Cache:      0 read / 0 written\n");

        tui.type("Build a CSV parser");
        await tui.waitFor("Answer 1.");
        tui.type("Add tests for quoted fields");
        await tui.waitFor("Answer 2.");

        // 400 prompt tokens in two turns, 80 of them read from the cache.
        tui.type("/cost");
        await tui.waitFor(
          "  This CLI:   2 turn(s) · 320 in / 60 out · $0.0000\n  Cache:      80 read / 0 written · 20% of prompt tokens read from cache\n"
        );

        tui.type("/compact");
        await tui.waitFor("✓ Compacted 4 messages into a summary. The next turn continues from it.\n");
        assert.match(
          tui.stdout(),
          /Compacted 4 messages into a summary\. The next turn continues from it\.\n {2}Goal: Build a CSV parser · Requests and decisions since, oldest first: - Add tests for [^\n]*…\n\n/
        );
        assert.equal(ctx.requests.length, 2, "the summary is built without a model request");

        // The command went to the daemon: the next turn is sent the summary, not the four messages.
        tui.type("Continue with the exporter");
        await tui.waitFor("Answer 3.");
        const summary = [
          "Goal:\nBuild a CSV parser",
          "Requests and decisions since, oldest first:\n- Add tests for quoted fields",
          "Recent progress, oldest first:\n- Answer 1.\n- Answer 2."
        ].join("\n\n");
        assert.deepEqual(conversationOf(ctx.requests[2]), [
          {
            role: "user",
            content: [
              "[Earlier conversation]\nMessages before this point are not replayed in full.",
              "Request that opened the conversation:\nBuild a CSV parser",
              `Summary of the compacted conversation:\n${summary}`,
              "[End of earlier conversation]",
              "Continue with the exporter"
            ].join("\n\n")
          }
        ]);

        tui.type("/compact");
        await tui.waitFor("✓ Compacted 2 messages into a summary.");

        tui.type("/exit");
        assert.equal(await tui.end(), 0);
      } finally {
        tui.stop();
      }
    }
  );
});
