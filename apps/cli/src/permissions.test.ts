import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createBabelDaemon } from "@babel-harness/daemon";
import { connectBabelClient } from "../dist/client.js";
import {
  PERMISSION_MODE_SUMMARY,
  PermissionPromptQueue,
  describePermissionOutcome,
  describePermissionPrompt,
  parsePermissionAnswer,
  permissionChoices
} from "../dist/permission-prompt.js";

const CLI_ENTRY = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const DAEMON_TOKEN = "cli-permission-test-token";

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
const CLI_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "babel-cli-permission-home-"));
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

const request = (overrides: Record<string, unknown> = {}) => ({
  requestId: "perm_1",
  sessionId: "sess_1",
  toolName: "babel_shell_exec",
  inputSummary: "pnpm test",
  canAlwaysAllow: true,
  ...overrides
});

test("parsePermissionAnswer accepts an approval only as the whole answer and lets a refusal carry a reason", () => {
  for (const line of ["a", "A", " allow ", "y", "YES"]) {
    assert.deepEqual(parsePermissionAnswer(line, true), { kind: "decision", decision: "allow" }, line);
    assert.deepEqual(parsePermissionAnswer(line, false), { kind: "decision", decision: "allow" }, line);
  }
  for (const line of ["s", "Session", "always"]) {
    assert.deepEqual(parsePermissionAnswer(line, true), { kind: "decision", decision: "always" }, line);
  }
  for (const line of ["d", "deny", "N", "no"]) {
    assert.deepEqual(parsePermissionAnswer(line, true), { kind: "decision", decision: "deny" }, line);
  }
  assert.deepEqual(parsePermissionAnswer("d use pnpm, not npm", true), {
    kind: "decision",
    decision: "deny",
    reason: "use pnpm, not npm"
  });
  assert.deepEqual(parsePermissionAnswer("  No   not in this repository  ", false), {
    kind: "decision",
    decision: "deny",
    reason: "not in this repository"
  });

  const long = parsePermissionAnswer(`deny ${"x".repeat(5000)}`, true);
  assert.equal(long.kind === "decision" && long.reason?.length, 2000, "a reason is cut to what the daemon accepts");

  // Text typed for another purpose never approves a call.
  const unclear = { kind: "unclear", hint: "Type a, s or d, then Enter." };
  for (const line of ["", "   ", "a lot is left to fix", "yes please", "allow it", "s now", "always allow", "ok", "data", "also run the tests"]) {
    assert.deepEqual(parsePermissionAnswer(line, true), unclear, JSON.stringify(line));
  }
  assert.deepEqual(parsePermissionAnswer("maybe", false), { kind: "unclear", hint: "Type a or d, then Enter." });
});

test("parsePermissionAnswer does not offer the session to a request that cannot be remembered", () => {
  for (const line of ["s", "session", "ALWAYS"]) {
    assert.deepEqual(
      parsePermissionAnswer(line, false),
      {
        kind: "unclear",
        hint: "This request cannot be allowed for the session. Type a to allow it once or d to deny it, then Enter."
      },
      line
    );
  }
  assert.equal(permissionChoices(true), "[a] Allow once   [s] Allow for session   [d] Deny");
  assert.equal(permissionChoices(false), "[a] Allow once   [d] Deny");
});

test("describePermissionPrompt lays a request out for the terminal: escaped, clipped and bounded", () => {
  const plain = describePermissionPrompt(
    request({ detail: "Runs on Babel Node contabo.\nRequested by subagent \"Coder\".\n\n" }),
    { columns: 100 }
  );
  assert.deepEqual(plain, {
    toolName: "babel_shell_exec",
    summary: "pnpm test",
    detail: ["Runs on Babel Node contabo.", 'Requested by subagent "Coder".'],
    choices: "[a] Allow once   [s] Allow for session   [d] Deny"
  });

  const escape = String.fromCharCode(0x1b);
  const override = String.fromCharCode(0x202e);
  const hostile = describePermissionPrompt(
    request({
      toolName: `Bash${escape}[2K\nfake`,
      inputSummary: `echo ok${escape}[1A${escape}[2K\r\nrm -rf ${override}tmp`,
      detail: `line one${String.fromCharCode(0x07)}\r\n\tindented${String.fromCharCode(0x2028)}same line`,
      canAlwaysAllow: false
    })
  );
  assert.equal(hostile.toolName, "Bash\\u001b[2K fake");
  assert.equal(hostile.summary, "echo ok\\u001b[1A\\u001b[2K rm -rf \\u202etmp");
  assert.deepEqual(hostile.detail, ["line one\\u0007", "  indented\\u2028same line"]);
  assert.equal(hostile.choices, "[a] Allow once   [d] Deny");
  const everything = [hostile.toolName, hostile.summary, ...hostile.detail].join("\n");
  for (let i = 0; i < everything.length; i += 1) {
    const code = everything.charCodeAt(i);
    assert.ok(code === 0x0a || (code >= 0x20 && code !== 0x7f && code < 0x2028), `character ${code.toString(16)} is printed as is`);
  }

  const narrow = describePermissionPrompt(
    request({
      inputSummary: "x".repeat(300),
      detail: Array.from({ length: 30 }, (_, index) => `line ${index + 1} ${"y".repeat(200)}`).join("\n")
    }),
    { columns: 46, maxDetailLines: 3 }
  );
  assert.equal(narrow.summary, `${"x".repeat(39)}…`);
  assert.equal(narrow.detail.length, 4);
  assert.equal(narrow.detail[0], `${"line 1 ".padEnd(39, "y")}…`);
  assert.equal(narrow.detail[3], "… (27 more lines)");

  const empty = describePermissionPrompt(request({ toolName: "  ", inputSummary: "" }));
  assert.equal(empty.toolName, "(unnamed tool)");
  assert.equal(empty.summary, "(no preview)");
  assert.deepEqual(empty.detail, []);
});

test("PermissionPromptQueue shows requests in the order they arrived and forgets the ones that end", () => {
  const queue = new PermissionPromptQueue();
  assert.equal(queue.current, null);
  assert.equal(queue.waiting, 0);
  assert.equal(queue.remove("perm_1"), null);

  assert.equal(queue.add(request({ requestId: "perm_1" })), true);
  assert.equal(queue.add(request({ requestId: "perm_2" })), true);
  assert.equal(queue.add(request({ requestId: "perm_3" })), true);
  assert.equal(queue.add(request({ requestId: "perm_2" })), false, "a request that is delivered twice is queued once");
  assert.equal(queue.current?.requestId, "perm_1");
  assert.equal(queue.waiting, 2);

  assert.equal(queue.remove("perm_2"), "waiting");
  assert.equal(queue.current?.requestId, "perm_1");
  assert.equal(queue.remove("perm_1"), "current");
  assert.equal(queue.current?.requestId, "perm_3");
  assert.equal(queue.waiting, 0);
  assert.equal(queue.remove("perm_1"), null);

  assert.equal(queue.add(request({ requestId: "perm_4" })), true);
  assert.deepEqual(
    queue.clear().map((queued) => queued.requestId),
    ["perm_3", "perm_4"]
  );
  assert.equal(queue.current, null);
});

test("describePermissionOutcome and the mode summaries say what happened and what each mode does", () => {
  assert.equal(describePermissionOutcome("allow", true), "Allowed once");
  assert.equal(describePermissionOutcome("always", true), "Allowed for this session");
  assert.equal(describePermissionOutcome("deny", true), "Denied");
  assert.equal(describePermissionOutcome("allow", false), "Allowed once from another client");
  assert.equal(describePermissionOutcome("always", false), "Allowed for this session from another client");
  assert.equal(describePermissionOutcome("deny", false), "Denied or cancelled outside this terminal");
  assert.deepEqual(Object.keys(PERMISSION_MODE_SUMMARY), ["review", "ask", "auto", "full"]);
});

type ChatRequest = Record<string, unknown>;
type ChatMessage = { role?: string; content?: unknown };

const textChunk = (text: string) => ({ choices: [{ delta: { content: text } }] });
const toolCallChunk = (id: string, name: string, args: Record<string, unknown>) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }]
});

/** The prompt a model request belongs to, and the answer of the tool the model called for it, if any. */
function readModelRequest(body: ChatRequest): { prompt: string; toolResult: string | null } {
  const messages = Array.isArray(body.messages) ? (body.messages as ChatMessage[]) : [];
  const lastUser = messages.map((message) => message.role).lastIndexOf("user");
  const prompt = typeof messages[lastUser]?.content === "string" ? (messages[lastUser].content as string) : "";
  const results = messages.slice(lastUser + 1).filter((message) => message.role === "tool");
  return { prompt, toolResult: results.length > 0 ? String(results[results.length - 1].content) : null };
}

/**
 * The scripted model: "write <file>" writes that file, "run <command>" runs that command, and once
 * the tool has answered the model repeats the answer in its reply.
 */
function scriptedReply(request: { prompt: string; toolResult: string | null }, ordinal: number): unknown[] {
  if (request.toolResult !== null) return [textChunk(`Tool result: ${request.toolResult}`)];
  const write = /^write (\S+)$/.exec(request.prompt);
  if (write) return [toolCallChunk(`call_${ordinal}`, "babel_fs_write", { path: write[1], content: "written by the model" })];
  const run = /^run (.+)$/.exec(request.prompt);
  if (run) return [toolCallChunk(`call_${ordinal}`, "babel_shell_exec", { command: run[1] })];
  return [textChunk("Nothing to do.")];
}

/** What a test sees of the scripted model, and how it makes the model wait. */
interface ScriptedModel {
  /** Requests the model has received. */
  requests: number;
  /** Prompts the model was asked to act on, in the order they arrived. */
  prompts: string[];
  /** A request that arrives while this is set is answered only once the promise resolves. */
  hold: Promise<void> | null;
}

/** Makes the model wait with its replies to the requests that arrive from now on, until the returned function is called. */
function holdModel(model: ScriptedModel): () => void {
  let release = (): void => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  model.hold = hold;
  return () => {
    if (model.hold === hold) model.hold = null;
    release();
  };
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
  model: ScriptedModel;
}

/** Runs `fn` against a daemon with a private home whose only model is the scripted one. */
async function withPairedDaemon(fn: (ctx: PairedDaemon) => Promise<void>): Promise<void> {
  const model: ScriptedModel = { requests: 0, prompts: [], hold: null };
  const provider = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      const request = readModelRequest(JSON.parse(raw || "{}") as ChatRequest);
      model.requests += 1;
      if (request.toolResult === null) model.prompts.push(request.prompt);
      const chunks = scriptedReply(request, model.requests);
      void (model.hold ?? Promise.resolve()).then(() => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
  });
  const providerPort = await listen(provider);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "babel-cli-permission-"));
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

  try {
    await fn({ url: `http://127.0.0.1:${port}`, workspace, modelId: `${registered.id}::scripted-model`, daemon, model });
  } finally {
    model.hold = null;
    await daemon.close();
    await closeServer(provider);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test("the CLI client lists the pending permission requests of a session and answers each of them once", async () => {
  await withPairedDaemon(async (ctx) => {
    const client = await connectBabelClient({ url: ctx.url, token: DAEMON_TOKEN });
    try {
      const gate = ctx.daemon.permissions;
      const alwaysKey = "babel_shell_exec\nprefix pnpm test";
      assert.deepEqual(await client.listPendingPermissions("sess_cli"), []);

      const refused = gate.requestApproval({
        sessionId: "sess_cli",
        toolName: "babel_shell_exec",
        inputSummary: "pnpm test",
        detail: "Runs on Babel Node contabo.",
        alwaysKey
      });
      const [pending, ...others] = await client.listPendingPermissions("sess_cli");
      assert.deepEqual(others, []);
      assert.match(pending.requestId, /^perm_[0-9a-f]{16}$/);
      assert.deepEqual(
        { ...pending, requestId: "", createdAt: "" },
        {
          requestId: "",
          sessionId: "sess_cli",
          toolName: "babel_shell_exec",
          inputSummary: "pnpm test",
          detail: "Runs on Babel Node contabo.",
          canAlwaysAllow: true,
          createdAt: ""
        }
      );
      assert.deepEqual(await client.listPendingPermissions("sess_other"), []);

      assert.equal(await client.resolvePermission("sess_other", pending.requestId, "allow"), false, "another session cannot answer it");
      assert.equal(await client.resolvePermission("sess_cli", pending.requestId, "deny", "Not in this repository."), true);
      assert.deepEqual(await refused, { decision: "deny", settledBy: "client", reason: "Not in this repository." });
      assert.equal(await client.resolvePermission("sess_cli", pending.requestId, "allow"), false, "a request is answered once");
      assert.equal(await client.resolvePermission("sess_cli", "perm_unknown", "allow"), false);
      assert.deepEqual(await client.listPendingPermissions("sess_cli"), []);

      const remembered = gate.requestApproval({ sessionId: "sess_cli", toolName: "babel_shell_exec", inputSummary: "pnpm test", alwaysKey });
      const [again] = await client.listPendingPermissions("sess_cli");
      assert.equal(await client.resolvePermission("sess_cli", again.requestId, "always"), true);
      assert.deepEqual(await remembered, { decision: "always", settledBy: "client" });
      assert.equal(gate.hasSessionApproval("sess_cli", alwaysKey), true);

      const open = gate.requestApproval({ sessionId: "sess_cli", toolName: "babel_fs_write", inputSummary: "notes.txt", alwaysKey: null });
      const [last] = await client.listPendingPermissions("sess_cli");
      assert.equal(last.canAlwaysAllow, false);
      await assert.rejects(
        () => client.resolvePermission("sess_cli", last.requestId, "maybe" as never),
        /^Error: Invalid permission decision: "decision" must be "allow", "always" or "deny"/
      );
      assert.equal(gate.pendingCount, 1, "an answer the daemon rejects leaves the request open");
      assert.equal(await client.resolvePermission("sess_cli", last.requestId, "allow"), true);
      assert.deepEqual(await open, { decision: "allow", settledBy: "client" });
    } finally {
      await client.close();
    }
  });
});

interface TuiProcess {
  stdout: () => string;
  /** Enters one line, as a person at the terminal would. */
  type: (line: string) => void;
  /** Sends keystrokes as a terminal delivers them, without a line end of its own. */
  key: (data: string) => void;
  /** Resolves once the TUI has printed `text` at least `count` times on the given stream. */
  waitFor: (text: string, count?: number, stream?: "stdout" | "stderr") => Promise<void>;
  /**
   * Closes the terminal input and resolves with the exit code. A process whose input is a pipe
   * ends only once that pipe is closed, whatever was typed before.
   */
  end: () => Promise<number | null>;
  stop: () => void;
}

/**
 * Preload that makes the pipes of a CLI process report as a terminal. The TUI then runs the code
 * it runs in a real terminal: its line editor echoes and redraws, keys arrive one by one and the
 * spinner is drawn.
 */
const TERMINAL_PRELOAD = path.join(CLI_HOME, "as-terminal.mjs");
fs.writeFileSync(
  TERMINAL_PRELOAD,
  [
    "process.stdin.isTTY = true;",
    "process.stdout.isTTY = true;",
    "process.stderr.isTTY = true;",
    "process.stdout.columns = 100;",
    "process.stderr.columns = 100;",
    "process.stdin.setRawMode = () => process.stdin;",
    ""
  ].join("\n"),
  "utf8"
);

/**
 * Starts the interactive TUI of the built CLI with its terminal replaced by pipes. With
 * `terminal`, the TUI is made to treat those pipes as a terminal.
 */
function startTui(ctx: PairedDaemon, argv: string[], options: { terminal?: boolean } = {}): TuiProcess {
  const env = cliEnv();
  if (options.terminal) {
    env.TERM = "xterm-256color";
    env.NO_COLOR = "1";
  }
  const child = spawn(
    process.execPath,
    [
      ...(options.terminal ? ["--import", pathToFileURL(TERMINAL_PRELOAD).href] : []),
      CLI_ENTRY,
      ...argv,
      "--model",
      ctx.modelId,
      "--cwd",
      ctx.workspace,
      "--url",
      ctx.url,
      "--token",
      DAEMON_TOKEN
    ],
    { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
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
    key: (data) => {
      child.stdin.write(data);
    },
    waitFor: (text, count = 1, stream = "stdout") =>
      new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 30_000;
        const check = (): void => {
          if ((stream === "stdout" ? stdout : stderr).split(text).length - 1 >= count) return resolve();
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

test("the TUI asks before a change, reads the answer from the terminal and sends it to the daemon", async () => {
  await withPairedDaemon(async (ctx) => {
    const file = (name: string): string => path.join(ctx.workspace, name);
    const tui = startTui(ctx, ["--mode", "ask"]);
    try {
      await tui.waitFor("/help for commands");

      // An answer that is not one of the choices changes nothing; "a" allows this call only.
      tui.type("write once.txt");
      await tui.waitFor("  › ");
      assert.match(
        tui.stdout(),
        /\? Permission required · babel_fs_write\n {4}once\.txt\n {4}content: written by the model\n {2}\[a\] Allow once {3}\[s\] Allow for session {3}\[d\] Deny {2}· d <reason> tells the model why\n {2}› $/
      );
      assert.equal(fs.existsSync(file("once.txt")), false, "nothing is written while the request waits");
      tui.type("yes please");
      await tui.waitFor("Type a, s or d, then Enter.");
      assert.equal(fs.existsSync(file("once.txt")), false);
      tui.type("a");
      await tui.waitFor("✓ Allowed once");
      await tui.waitFor("Tool result: ");
      assert.equal(fs.readFileSync(file("once.txt"), "utf8"), "written by the model");

      // A refusal reaches the model with the reason typed after it.
      tui.type("write refused.txt");
      await tui.waitFor("Permission required", 2);
      tui.type("d keep the workspace clean");
      await tui.waitFor("✗ Denied");
      await tui.waitFor('Tool result: Permission denied by the user: "babel_fs_write" was not executed. Reason: keep the workspace clean');
      assert.equal(fs.existsSync(file("refused.txt")), false);

      // "s" allows the tool for the rest of the session: the next write is not asked about.
      tui.type("write first.txt");
      await tui.waitFor("Permission required", 3);
      tui.type("s");
      await tui.waitFor("✓ Allowed for this session");
      await tui.waitFor("Tool result: ", 3);
      assert.equal(fs.existsSync(file("first.txt")), true);
      tui.type("write second.txt");
      await tui.waitFor("Tool result: ", 4);
      assert.equal(fs.existsSync(file("second.txt")), true);
      assert.equal(tui.stdout().split("Permission required").length - 1, 3, "the remembered tool runs without a request");

      // A command that chains others cannot be remembered, so the session is not on offer.
      tui.type("run node -e 1 && node -e 2");
      await tui.waitFor("Permission required", 4);
      await tui.waitFor("  [a] Allow once   [d] Deny  ·");
      assert.match(tui.stdout(), /\? Permission required · babel_shell_exec\n {4}node -e 1 && node -e 2\n {2}\[a\] Allow once {3}\[d\] Deny {2}·/);
      tui.type("s");
      await tui.waitFor("This request cannot be allowed for the session.");
      tui.type("n");
      await tui.waitFor("✗ Denied", 2);
      await tui.waitFor('Tool result: Permission denied by the user: "babel_shell_exec" was not executed.');
      assert.equal(ctx.daemon.permissions.pendingCount, 0);

      tui.type("/exit");
      assert.equal(await tui.end(), 0);
    } finally {
      tui.stop();
    }
  });
});

test("the TUI refuses what nobody can answer once its terminal input has closed, and the turn still ends", async () => {
  await withPairedDaemon(async (ctx) => {
    const tui = startTui(ctx, ["write unattended.txt", "--mode", "ask"]);
    try {
      assert.equal(await tui.end(), 0);
      assert.match(
        tui.stdout(),
        /Tool result: Permission denied by the user: "babel_fs_write" was not executed\. Reason: The terminal that could answer this request was closed\./
      );
      assert.equal(fs.existsSync(path.join(ctx.workspace, "unattended.txt")), false);
      assert.equal(ctx.daemon.permissions.pendingCount, 0);
    } finally {
      tui.stop();
    }
  });
});

test("in a terminal, Esc and Ctrl+C end a turn that waits for an answer, and text typed ahead stays apart from the answer", async () => {
  await withPairedDaemon(async (ctx) => {
    const file = (name: string): string => path.join(ctx.workspace, name);
    const gate = ctx.daemon.permissions;
    const tui = startTui(ctx, ["--mode", "ask"], { terminal: true });
    const otherClient = await connectBabelClient({ url: ctx.url, token: DAEMON_TOKEN });
    try {
      await tui.waitFor("/help for commands");
      const sessionId = /Session (\S+) ·/.exec(tui.stdout())?.[1] ?? "";

      // Esc while a request is on screen ends the turn, and the request with it.
      tui.key("write escaped.txt\r");
      await tui.waitFor("Permission required");
      tui.key("\x1b");
      await tui.waitFor("Turn aborted.", 1, "stderr");
      await until(() => gate.pendingCount === 0, "the request to be cancelled after Esc");
      assert.equal(fs.existsSync(file("escaped.txt")), false);

      // Ctrl+C does the same and takes a half-typed answer with it: the next line is a prompt again.
      tui.key("write interrupted.txt\r");
      await tui.waitFor("Permission required", 2);
      tui.key("d bec");
      await tui.waitFor("d bec");
      tui.key("\x03");
      await tui.waitFor("Turn aborted.", 2, "stderr");
      await until(() => gate.pendingCount === 0, "the request to be cancelled after Ctrl+C");
      assert.equal(fs.existsSync(file("interrupted.txt")), false);

      // Text typed before a request appears is not its answer, and is still in the line editor afterwards.
      const asked = ctx.model.requests;
      const releaseToolCall = holdModel(ctx.model);
      tui.key("write kept.txt\r");
      await until(() => ctx.model.requests === asked + 1, "the model to receive the prompt");
      tui.key("typed ahe");
      await tui.waitFor("typed ahe");
      const releaseReply = holdModel(ctx.model);
      releaseToolCall();
      await tui.waitFor("Permission required", 3);
      tui.key("a\r");
      await tui.waitFor("Allowed once");
      await until(() => ctx.model.requests === asked + 2, "the model to receive the tool result");
      assert.equal(fs.readFileSync(file("kept.txt"), "utf8"), "written by the model");
      tui.key("ad\r");
      await tui.waitFor("[queued", 1, "stderr");
      releaseReply();
      await until(() => ctx.model.prompts.includes("typed ahead"), "the typed-ahead line to run as the next prompt");

      // Another client answers while a refusal is half typed: the prompt goes away, and the text with it.
      tui.key("write elsewhere.txt\r");
      await tui.waitFor("Permission required", 4);
      tui.key("d part");
      await tui.waitFor("d part");
      const [pending] = await otherClient.listPendingPermissions(sessionId);
      assert.equal(await otherClient.resolvePermission(sessionId, pending.requestId, "allow"), true);
      await tui.waitFor("Allowed once from another client");
      await until(() => fs.existsSync(file("elsewhere.txt")), "the allowed call to run");
      const turns = ctx.model.prompts.length;
      tui.key("plain prompt\r");
      await until(() => ctx.model.prompts.length === turns + 1, "the next prompt to reach the model");
      assert.equal(ctx.model.prompts[turns], "plain prompt", "nothing of the abandoned answer is left in the line editor");

      assert.deepEqual(ctx.model.prompts, [
        "write escaped.txt",
        "write interrupted.txt",
        "write kept.txt",
        "typed ahead",
        "write elsewhere.txt",
        "plain prompt"
      ]);
      assert.equal(await tui.end(), 0);
    } finally {
      tui.stop();
      await otherClient.close();
    }
  });
});

/** Runs a headless `babel run --json` and returns its exit code and envelope. */
function runBabelJson(ctx: PairedDaemon, prompt: string, mode: string): Promise<{ code: number | null; envelope: Record<string, unknown> }> {
  const argv = ["run", prompt, "--json", "--no-stdin", "--mode", mode, "--model", ctx.modelId, "--cwd", ctx.workspace, "--url", ctx.url, "--token", DAEMON_TOKEN];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...argv], { env: cliEnv(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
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

test("babel run answers no permission request: what would ask is refused at once and the run completes", async () => {
  await withPairedDaemon(async (ctx) => {
    const calls = (envelope: Record<string, unknown>) =>
      (envelope.toolCalls as Array<{ name: string; ok?: boolean }>).map((call) => [call.name, call.ok]);
    const unattended = (tool: string, mode: string) =>
      `Tool result: Permission denied: "${tool}" needs approval in "${mode}" mode, and nobody can be asked in this turn.`;

    const ask = await runBabelJson(ctx, "write headless-ask.txt", "ask");
    assert.equal(ask.code, 0);
    assert.equal(ask.envelope.status, "completed");
    assert.deepEqual(calls(ask.envelope), [["babel_fs_write", false]]);
    assert.ok(String(ask.envelope.text).startsWith(unattended("babel_fs_write", "ask")), String(ask.envelope.text));
    assert.equal(fs.existsSync(path.join(ctx.workspace, "headless-ask.txt")), false);

    const autoEdit = await runBabelJson(ctx, "write headless-auto.txt", "auto");
    assert.equal(autoEdit.code, 0);
    assert.deepEqual(calls(autoEdit.envelope), [["babel_fs_write", true]]);
    assert.equal(fs.readFileSync(path.join(ctx.workspace, "headless-auto.txt"), "utf8"), "written by the model");

    const autoCommand = await runBabelJson(ctx, "run node --version", "auto");
    assert.equal(autoCommand.code, 0);
    assert.deepEqual(calls(autoCommand.envelope), [["babel_shell_exec", false]]);
    assert.ok(String(autoCommand.envelope.text).startsWith(unattended("babel_shell_exec", "auto")), String(autoCommand.envelope.text));

    const full = await runBabelJson(ctx, "run node --version", "full");
    assert.equal(full.code, 0);
    assert.deepEqual(calls(full.envelope), [["babel_shell_exec", true]]);
    assert.match(String(full.envelope.text), /^Tool result: [\s\S]*v\d+\.\d+\.\d+/);
    assert.equal(ctx.daemon.permissions.pendingCount, 0);
  });
});
