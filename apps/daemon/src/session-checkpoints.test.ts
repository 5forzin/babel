import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import WebSocket from "ws";
import { CHECKPOINT_LIMITS } from "../dist/checkpoint-service.js";
import { createBabelDaemon } from "../dist/index.js";

type Json = Record<string, any>;
type ChatRequest = Record<string, unknown>;
type Daemon = Awaited<ReturnType<typeof createBabelDaemon>>;

const DAEMON_TOKEN = "checkpoint-test-token";
const CLI_MODEL_ID = "cli-claude::stand-in-model";

// Every git process of this file, those of the daemon included, reads this configuration and not
// the machine's: it names no user, forbids git to guess one, and converts no line endings. Looking
// for a repository stops below the temporary directory, wherever that directory itself lies.
const gitConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "babel-session-checkpoint-gitconfig-"));
fs.writeFileSync(path.join(gitConfigDir, "gitconfig"), "[user]\n\tuseConfigOnly = true\n");
process.env.GIT_CONFIG_GLOBAL = path.join(gitConfigDir, "gitconfig");
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CEILING_DIRECTORIES = fs.realpathSync(os.tmpdir());
for (const name of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"]) {
  delete process.env[name];
}
after(() => {
  fs.rmSync(gitConfigDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const OWNER = ["-c", "user.name=Repo Owner", "-c", "user.email=owner@example.invalid"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

function write(root: string, relPath: string, content: string): void {
  const target = path.join(root, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function read(root: string, relPath: string): string {
  return fs.readFileSync(path.join(root, ...relPath.split("/")), "utf8");
}

function exists(root: string, relPath: string): boolean {
  return fs.existsSync(path.join(root, ...relPath.split("/")));
}

/** A repository with one commit: two tracked files, and two files its .gitignore keeps out of git. */
function createRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  write(dir, ".gitignore", ".env\n*.log\n");
  write(dir, "a.txt", "alpha\n");
  write(dir, "remove-me.txt", "to be removed\n");
  write(dir, ".env", "SECRET=1\n");
  write(dir, "ignored.log", "log line\n");
  git(dir, "add", "-A");
  git(dir, ...OWNER, "commit", "-q", "-m", "Initial commit");
  return dir;
}

/** What belongs to the user of a repository: the index byte for byte, HEAD, the branch and every ref outside refs/babel. */
function userState(repo: string) {
  return {
    index: crypto.createHash("sha256").update(fs.readFileSync(path.join(repo, ".git", "index"))).digest("hex"),
    staged: git(repo, "ls-files", "--stage"),
    head: git(repo, "rev-parse", "HEAD"),
    branch: git(repo, "symbolic-ref", "HEAD"),
    refs: git(repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags", "refs/remotes", "refs/stash")
  };
}

function checkpointRefs(repo: string, sessionId: string): string[] {
  return git(repo, "for-each-ref", "--format=%(refname)", `refs/babel/checkpoints/${sessionId}/`)
    .split("\n")
    .filter(Boolean)
    .sort();
}

const ref = (sessionId: string, name: string | number): string => `refs/babel/checkpoints/${sessionId}/${name}`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (condition()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(20);
  }
}

const textChunk = (text: string) => ({ choices: [{ delta: { content: text } }] });
const toolCallChunk = (id: string, name: string, args: Record<string, unknown>) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }]
});

interface WireMessage {
  role?: string;
  content?: unknown;
}

function wireMessages(body: ChatRequest): WireMessage[] {
  return Array.isArray(body.messages) ? (body.messages as WireMessage[]) : [];
}

/** The texts of the user messages of a chat completions request, oldest first. */
function userTexts(body: ChatRequest): string[] {
  return wireMessages(body)
    .filter((message) => message.role === "user")
    .map((message) => String(message.content));
}

interface PlannedCall {
  name: string;
  args: Record<string, unknown>;
}

/**
 * OpenAI-compatible endpoint whose model makes the tool calls planned for a prompt, one per
 * request, and then answers "done". A plan is selected by the end of the last user message, so a
 * notice ahead of the prompt and the framing of a subagent's task do not matter.
 */
async function startPlanProvider(plans: Record<string, PlannedCall[]>) {
  const requests: ChatRequest[] = [];
  let hold: Promise<void> | null = null;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as ChatRequest;
      requests.push(body);
      const ordinal = requests.length;
      const prompt = userTexts(body).pop() ?? "";
      const key = Object.keys(plans).find((candidate) => prompt.endsWith(candidate));
      const results = wireMessages(body).filter((message) => message.role === "tool").length;
      const planned = key ? plans[key][results] : undefined;
      void (hold ?? Promise.resolve()).then(() => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = planned ? toolCallChunk(`call_${ordinal}`, planned.name, planned.args) : textChunk("done");
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  let releaseHeld = (): void => {};
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    /** Makes the model wait with its answers to the requests that arrive from now on, until the returned function is called. */
    holdReplies: (): (() => void) => {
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
    },
    close: async (): Promise<void> => {
      releaseHeld();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  };
}

/**
 * Starts a daemon on a home directory of its own whose HTTP API listens on a free port. Its home
 * holds a git repository, `repo`, and a directory outside of any repository, `plain`.
 */
async function startDaemon(providerBaseUrl: string) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "babel-session-checkpoints-"));
  const repo = createRepo(path.join(home, "repo"));
  const plain = path.join(home, "plain");
  write(plain, "notes.txt", "notes\n");

  const daemon = await createBabelDaemon({
    port: 0,
    babelHomeDir: home,
    sqlitePath: path.join(home, "babel.sqlite"),
    vaultKeyPath: path.join(home, "vault.key"),
    userModulesDir: path.join(home, "modules"),
    defaultWorkspaceDir: plain,
    staticDir: null,
    authToken: DAEMON_TOKEN
  });
  const provider = daemon.providers.upsert({
    name: "Scripted Provider",
    kind: "openai",
    baseUrl: providerBaseUrl,
    apiKey: "scripted-key",
    defaultModels: ["scripted-model"]
  });
  const port = await daemon.listen();
  const headers = { "content-type": "application/json", authorization: `Bearer ${DAEMON_TOKEN}` };

  // Counts how often a turn asks for its checkpoint, whatever becomes of the checkpoint afterwards.
  let captures = 0;
  const beginTurn = daemon.checkpoints.beginTurn.bind(daemon.checkpoints);
  daemon.checkpoints.beginTurn = (target) => {
    const checkpoint = beginTurn(target);
    return {
      capture: () => {
        captures += 1;
        return checkpoint.capture();
      },
      finalize: () => checkpoint.finalize()
    };
  };

  return {
    daemon,
    home,
    repo,
    plain,
    port,
    modelId: `${provider.id}::scripted-model`,
    captures: () => captures,
    async api(method: string, route: string, body?: unknown): Promise<{ status: number; body: Json }> {
      const res = await fetch(`http://127.0.0.1:${port}${route}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: res.status, body: (await res.json()) as Json };
    },
    cleanup: async (): Promise<void> => {
      await daemon.close();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

type Context = Awaited<ReturnType<typeof startDaemon>>;

function runTurn(daemon: Daemon, sessionId: string, prompt: string, options: { enableTools?: boolean } = {}) {
  return daemon.sessions.runSessionTurn({ sessionId, prompt, ...options, onEvent() {} });
}

/** Follows /ws/events and keeps every event the daemon broadcasts. */
async function followEvents(port: number) {
  const events: Json[] = [];
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/events?token=${DAEMON_TOKEN}`);
  socket.on("message", (raw) => {
    events.push(JSON.parse(String(raw)) as Json);
  });
  await new Promise<void>((resolve, reject) => {
    socket.on("open", () => resolve());
    socket.on("error", reject);
  });
  return { events, close: () => socket.terminate() };
}

const undoNotice = (prompt: string): string =>
  `[Workspace notice] The workspace files were reverted to their state before the earlier turn that began with "${prompt}". File changes made from that turn onward are no longer on disk.`;
const redoNotice = (prompt: string): string =>
  `[Workspace notice] The workspace files were restored to their state after the earlier turn that began with "${prompt}".`;

/**
 * Stand-in for the Claude CLI. It records what it was started with, changes the files its prompt
 * names on a last line that starts with "FILES ", and answers with one line. Told to fail, it
 * exits with an error after the file changes; told to hang, it never ends its turn.
 */
const STAND_IN_CLI_SOURCE = String.raw`
import fs from "node:fs";
import path from "node:path";

const [logPath, ...args] = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("0.0.0 (stand-in)");
  process.exit(0);
}

const flagValue = (flag) => {
  const index = args.indexOf(flag);
  return index === -1 ? null : (args[index + 1] ?? null);
};
const emit = (message) => process.stdout.write(JSON.stringify(message) + "\n");

let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  prompt += chunk;
});
process.stdin.on("end", () => {
  fs.appendFileSync(logPath, JSON.stringify({ args, prompt, cwd: process.cwd() }) + "\n");

  const lastLine = prompt.trimEnd().split("\n").pop() ?? "";
  const plan = lastLine.startsWith("FILES ") ? JSON.parse(lastLine.slice("FILES ".length)) : {};
  for (const [relPath, content] of Object.entries(plan.write ?? {})) {
    const target = path.join(process.cwd(), relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  for (const relPath of plan.remove ?? []) {
    fs.rmSync(path.join(process.cwd(), relPath), { recursive: true, force: true });
  }

  emit({ type: "system", subtype: "init", session_id: "stand-in-session", model: flagValue("--model") });
  if (plan.fail) {
    process.stderr.write("stand-in failure after the file changes\n", () => process.exit(1));
    return;
  }
  const text = "Stand-in answer.";
  emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  if (plan.hang) {
    setInterval(() => {}, 1000);
    return;
  }
  const result = {
    type: "result",
    subtype: "success",
    is_error: false,
    result: text,
    session_id: "stand-in-session",
    usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  };
  process.stdout.write(JSON.stringify(result) + "\n", () => process.exit(0));
});
`;

interface StandInFiles {
  write?: Record<string, string>;
  remove?: string[];
  fail?: boolean;
  hang?: boolean;
}

/** A prompt that makes the stand-in CLI change files. */
const cliPrompt = (text: string, files: StandInFiles): string => `${text}\nFILES ${JSON.stringify(files)}`;

const standInRoot = fs.mkdtempSync(path.join(os.tmpdir(), "babel-session-checkpoint-cli-"));
const standInLog = path.join(standInRoot, "turns.jsonl");

// The daemon launches .cmd shims through "cmd.exe /d /s /c", which cannot address a shim whose path contains spaces.
const shimUnsupported = process.platform === "win32" && /\s/.test(os.tmpdir());

/**
 * Makes the stand-in the Claude CLI the daemon finds. Binary detection looks in the home directory
 * first and on PATH afterwards, so the process gets an empty home directory of its own: a CLI
 * installed on this machine is never launched by these tests.
 */
function installStandInCli(): void {
  const script = path.join(standInRoot, "stand-in-cli.mjs");
  fs.writeFileSync(script, STAND_IN_CLI_SOURCE);
  const home = path.join(standInRoot, "home");
  fs.mkdirSync(home, { recursive: true });

  if (process.platform === "win32") {
    const binDir = path.join(standInRoot, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "claude.cmd"), `@echo off\r\n"${process.execPath}" "${script}" "${standInLog}" %*\r\n`);
    process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH ?? ""}`;
  } else {
    const binDir = path.join(home, ".local", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "${standInLog}" "$@"\n`, {
      mode: 0o755
    });
  }
  process.env.HOME = home;
  process.env.USERPROFILE = home;
}

installStandInCli();
after(() => {
  fs.rmSync(standInRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** The prompts the stand-in CLI was started with, oldest first. */
function standInPrompts(): string[] {
  if (!fs.existsSync(standInLog)) return [];
  return fs
    .readFileSync(standInLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { prompt: string }).prompt);
}

test("an HTTP turn takes its checkpoint before the first call that changes files, and a turn that only reads takes none", async () => {
  const provider = await startPlanProvider({
    "read the file": [{ name: "babel_fs_read", args: { path: "a.txt" } }],
    "rewrite the files": [
      { name: "babel_fs_read", args: { path: "a.txt" } },
      { name: "babel_fs_write", args: { path: "a.txt", content: "alpha rewritten\n" } },
      { name: "babel_fs_write", args: { path: "made/new.txt", content: "new\n" } }
    ],
    "write what is there already": [{ name: "babel_fs_write", args: { path: "a.txt", content: "alpha rewritten\n" } }]
  });
  const ctx = await startDaemon(provider.baseUrl);
  try {
    const { sessions } = ctx.daemon;
    const before = userState(ctx.repo);
    const session = sessions.createSession({ workspaceDir: ctx.repo, modelId: ctx.modelId, permissionMode: "full" });

    // A turn that answers without a tool, and one whose only call reads.
    await runTurn(ctx.daemon, session.id, "just a question");
    await runTurn(ctx.daemon, session.id, "read the file");
    assert.equal(ctx.captures(), 0, "no call of these turns could change a file");
    assert.deepEqual(checkpointRefs(ctx.repo, session.id), []);

    // The checkpoint is taken once, before the first write, and holds the files as they were then.
    await runTurn(ctx.daemon, session.id, "rewrite the files");
    assert.equal(ctx.captures(), 1);
    assert.equal(read(ctx.repo, "a.txt"), "alpha rewritten\n");
    assert.deepEqual(checkpointRefs(ctx.repo, session.id), [ref(session.id, 1)]);
    assert.equal(git(ctx.repo, "show", `${ref(session.id, 1)}:a.txt`), "alpha");
    assert.deepEqual(git(ctx.repo, "ls-tree", "-r", "--name-only", ref(session.id, 1)).split("\n"), [
      ".gitignore",
      "a.txt",
      "remove-me.txt"
    ]);
    assert.deepEqual(await sessions.getCheckpoints(session.id), {
      supported: true,
      limits: CHECKPOINT_LIMITS,
      canUndo: true,
      canRedo: false,
      undoCount: 1,
      redoCount: 0,
      latestUndoPrompt: "rewrite the files"
    });

    // A call that may change files asks for a checkpoint; the turn changed none, so none is kept.
    await runTurn(ctx.daemon, session.id, "write what is there already");
    assert.equal(ctx.captures(), 2);
    assert.deepEqual(checkpointRefs(ctx.repo, session.id), [ref(session.id, 1)]);
    assert.equal((await sessions.getCheckpoints(session.id)).undoCount, 1);

    // A review turn is offered no tool that changes files.
    const review = sessions.createSession({ workspaceDir: ctx.repo, modelId: ctx.modelId, permissionMode: "review" });
    await runTurn(ctx.daemon, review.id, "rewrite the files");
    assert.equal(ctx.captures(), 2);
    assert.deepEqual(checkpointRefs(ctx.repo, review.id), []);

    assert.deepEqual(userState(ctx.repo), before);
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("the checkpoint routes report, undo and redo the file changes of a turn and tell every client that the session changed", async () => {
  const provider = await startPlanProvider({
    "rework the files": [
      { name: "babel_fs_write", args: { path: "a.txt", content: "alpha rewritten\n" } },
      { name: "babel_fs_write", args: { path: "made/new.txt", content: "new\n" } },
      { name: "babel_fs_write", args: { path: "ignored.log", content: "rewritten log\n" } }
    ]
  });
  const ctx = await startDaemon(provider.baseUrl);
  const broadcast = await followEvents(ctx.port);
  try {
    const bootstrap = await ctx.api("GET", "/api/bootstrap");
    assert.equal(bootstrap.body.manifest.features.workspaceCheckpoints, true, "clients detect the routes through the manifest");

    const before = userState(ctx.repo);
    const session = ctx.daemon.sessions.createSession({ workspaceDir: ctx.repo, modelId: ctx.modelId, permissionMode: "full" });
    const route = (name: string): string => `/api/sessions/${session.id}/${name}`;
    const none = { supported: true, limits: CHECKPOINT_LIMITS, canUndo: false, canRedo: false, undoCount: 0, redoCount: 0 };
    const changedSince = (mark: number): number =>
      broadcast.events.slice(mark).filter((ev) => ev.type === "sessions.changed" && ev.sessionId === session.id).length;

    assert.deepEqual(await ctx.api("GET", route("checkpoints")), { status: 200, body: none });
    const nothingToUndo = await ctx.api("POST", route("undo"), {});
    assert.deepEqual(nothingToUndo, {
      status: 400,
      body: {
        error: "Nothing to undo: no turn of this conversation has a checkpoint of the workspace files.",
        code: "nothing_to_undo"
      }
    });

    await runTurn(ctx.daemon, session.id, "rework the files");
    assert.deepEqual(await ctx.api("GET", route("checkpoints")), {
      status: 200,
      body: { ...none, canUndo: true, undoCount: 1, latestUndoPrompt: "rework the files" }
    });

    let mark = broadcast.events.length;
    assert.deepEqual(await ctx.api("POST", route("undo"), {}), {
      status: 200,
      body: {
        ok: true,
        seq: 1,
        restoredPrompt: "rework the files",
        changedFiles: ["a.txt", "made/new.txt"],
        canUndo: false,
        canRedo: true
      }
    });
    assert.equal(read(ctx.repo, "a.txt"), "alpha\n");
    assert.equal(exists(ctx.repo, "made"), false);
    assert.equal(read(ctx.repo, "ignored.log"), "rewritten log\n", "a file git ignores is in no checkpoint and stays as the turn left it");
    assert.equal(read(ctx.repo, ".env"), "SECRET=1\n");
    assert.equal(await waitFor(() => changedSince(mark) === 1), true, "the undo is broadcast on /ws/events");
    assert.deepEqual(await ctx.api("GET", route("checkpoints")), { status: 200, body: { ...none, canRedo: true, redoCount: 1 } });

    mark = broadcast.events.length;
    assert.deepEqual(await ctx.api("POST", route("redo"), {}), {
      status: 200,
      body: { ok: true, seq: 1, changedFiles: ["a.txt", "made/new.txt"], canUndo: true, canRedo: false }
    });
    assert.equal(read(ctx.repo, "a.txt"), "alpha rewritten\n");
    assert.equal(read(ctx.repo, "made/new.txt"), "new\n");
    assert.equal(await waitFor(() => changedSince(mark) === 1), true, "the redo is broadcast on /ws/events");
    assert.deepEqual(await ctx.api("POST", route("redo"), {}), {
      status: 400,
      body: { error: "Nothing to redo: no undone turn of this conversation is left.", code: "nothing_to_redo" }
    });
    await sleep(100);
    assert.equal(changedSince(mark), 1, "a refused request changes nothing and is not broadcast");

    for (const [method, name] of [
      ["GET", "checkpoints"],
      ["POST", "undo"],
      ["POST", "redo"]
    ]) {
      assert.deepEqual(await ctx.api(method, `/api/sessions/sess_missing/${name}`, method === "POST" ? {} : undefined), {
        status: 404,
        body: { error: "Session not found." }
      });
    }

    // While a turn of the session runs, its files are not restored under it.
    const release = provider.holdReplies();
    const requestsBefore = provider.requests.length;
    const running = runTurn(ctx.daemon, session.id, "just a question");
    running.catch(() => {});
    assert.equal(await waitFor(() => provider.requests.length === requestsBefore + 1), true);
    const busy = `Session "${session.id}" already has an active turn running. Abort it first or wait for completion.`;
    assert.deepEqual(await ctx.api("POST", route("undo"), {}), { status: 409, body: { error: busy } });
    assert.deepEqual(await ctx.api("POST", route("redo"), {}), { status: 409, body: { error: busy } });
    assert.equal((await ctx.api("GET", route("checkpoints"))).status, 200);
    release();
    await running;
    assert.equal(read(ctx.repo, "a.txt"), "alpha rewritten\n");
    assert.equal((await ctx.api("POST", route("undo"), {})).status, 200);

    assert.deepEqual(userState(ctx.repo), before);
  } finally {
    broadcast.close();
    await ctx.cleanup();
    await provider.close();
  }
});

test("the turn after an undo or a redo tells the model once what happened to the files, and the stored prompt stays as it was typed", async () => {
  const provider = await startPlanProvider({
    "rewrite the file": [{ name: "babel_fs_write", args: { path: "a.txt", content: "alpha rewritten\n" } }]
  });
  const ctx = await startDaemon(provider.baseUrl);
  try {
    const { sessions } = ctx.daemon;
    const session = sessions.createSession({ workspaceDir: ctx.repo, modelId: ctx.modelId, permissionMode: "full" });
    const lastRequest = (): ChatRequest => provider.requests[provider.requests.length - 1];
    const storedPrompts = (): string[] =>
      sessions
        .listMessages(session.id)
        .filter((message) => message.role === "user")
        .map((message) => message.content);

    await runTurn(ctx.daemon, session.id, "rewrite the file");
    await sessions.undoSession(session.id);

    // A turn that is aborted before the model answered leaves the notice due.
    const release = provider.holdReplies();
    const requestsBefore = provider.requests.length;
    const aborted = runTurn(ctx.daemon, session.id, "this turn is aborted");
    aborted.catch(() => {});
    assert.equal(await waitFor(() => provider.requests.length === requestsBefore + 1), true);
    assert.equal(userTexts(lastRequest()).pop(), `${undoNotice("rewrite the file")}\n\nthis turn is aborted`);
    assert.equal(sessions.abortSession(session.id), true);
    await assert.rejects(aborted);
    release();

    await runTurn(ctx.daemon, session.id, "what now?");
    assert.equal(userTexts(lastRequest()).pop()?.endsWith(`${undoNotice("rewrite the file")}\n\nwhat now?`), true);

    // The notice went out with the turn that completed. What is stored, and replayed from here on,
    // is every prompt as it was typed.
    await runTurn(ctx.daemon, session.id, "and then?");
    assert.equal(userTexts(lastRequest()).pop(), "and then?");
    assert.equal(userTexts(lastRequest()).some((text) => text.includes("[Workspace notice]")), false);
    assert.deepEqual(storedPrompts(), ["rewrite the file", "this turn is aborted", "what now?", "and then?"]);
    assert.equal(sessions.listMessages(session.id).some((message) => message.content.includes("[Workspace notice]")), false);

    await sessions.redoSession(session.id);
    await runTurn(ctx.daemon, session.id, "continue");
    assert.equal(userTexts(lastRequest()).pop(), `${redoNotice("rewrite the file")}\n\ncontinue`);
    await runTurn(ctx.daemon, session.id, "go on");
    assert.equal(userTexts(lastRequest()).pop(), "go on");
    assert.equal(storedPrompts().at(-2), "continue");
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("a session in a folder without git or on a remote node reports that it has no checkpoints, and refuses undo and redo", async () => {
  const provider = await startPlanProvider({
    "write the note": [{ name: "babel_fs_write", args: { path: "note.txt", content: "note\n" } }]
  });
  const ctx = await startDaemon(provider.baseUrl);
  try {
    const { sessions } = ctx.daemon;
    const plain = sessions.createSession({ workspaceDir: ctx.plain, modelId: ctx.modelId, permissionMode: "full" });
    const remote = sessions.createSession({
      workspaceDir: ctx.repo,
      nodeId: "remote-lab-node",
      modelId: ctx.modelId,
      permissionMode: "full"
    });
    const cases: Array<[string, string]> = [
      [plain.id, "The workspace is not inside a git work tree."],
      [remote.id, "The session runs on a remote node, and checkpoints cover workspaces on this machine only."]
    ];

    // A turn in the folder without git runs as it always did.
    await runTurn(ctx.daemon, plain.id, "write the note");
    assert.equal(read(ctx.plain, "note.txt"), "note\n");
    assert.equal(ctx.captures(), 1);

    for (const [sessionId, reason] of cases) {
      assert.deepEqual(await ctx.api("GET", `/api/sessions/${sessionId}/checkpoints`), {
        status: 200,
        body: { supported: false, reason, limits: CHECKPOINT_LIMITS, canUndo: false, canRedo: false, undoCount: 0, redoCount: 0 }
      });
      for (const action of ["undo", "redo"]) {
        assert.deepEqual(await ctx.api("POST", `/api/sessions/${sessionId}/${action}`, {}), {
          status: 400,
          body: {
            error: `Checkpoints are not available for this session. ${reason} ${CHECKPOINT_LIMITS}`,
            code: "checkpoints_unsupported"
          }
        });
      }
    }
    assert.equal(read(ctx.plain, "note.txt"), "note\n");
    assert.equal(git(ctx.repo, "for-each-ref", "refs/babel"), "");
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("the turn that starts a subagent takes the checkpoint that covers the subagent's changes, and the subagent's own session takes none", async () => {
  const provider = await startPlanProvider({
    delegate: [{ name: "babel_spawn_agent", args: { role: "Writer", prompt: "write the sub note", permissionMode: "full" } }],
    "write the sub note": [{ name: "babel_fs_write", args: { path: "sub.txt", content: "from the subagent\n" } }]
  });
  const ctx = await startDaemon(provider.baseUrl);
  try {
    const { sessions } = ctx.daemon;
    const parent = sessions.createSession({ workspaceDir: ctx.repo, modelId: ctx.modelId, permissionMode: "full" });

    await runTurn(ctx.daemon, parent.id, "delegate");
    assert.equal(read(ctx.repo, "sub.txt"), "from the subagent\n");
    const child = sessions.listSessions({ includeChildren: true, limit: 50 }).find((s) => s.parentSessionId === parent.id);
    assert.ok(child);
    assert.equal(child.sessionKind, "subagent");

    assert.deepEqual(git(ctx.repo, "for-each-ref", "--format=%(refname)", "refs/babel").split("\n"), [ref(parent.id, 1)]);
    assert.deepEqual(await sessions.getCheckpoints(child.id), {
      supported: false,
      reason: "The session belongs to a subagent, and checkpoints are taken for the turns of a conversation only.",
      limits: CHECKPOINT_LIMITS,
      canUndo: false,
      canRedo: false,
      undoCount: 0,
      redoCount: 0
    });

    const undone = await sessions.undoSession(parent.id);
    assert.deepEqual([undone.restoredPrompt, undone.changedFiles], ["delegate", ["sub.txt"]]);
    assert.equal(exists(ctx.repo, "sub.txt"), false);
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test(
  "a Claude CLI turn is checkpointed before the CLI starts, and only a turn that changed files keeps its checkpoint",
  { skip: shimUnsupported },
  async () => {
    const provider = await startPlanProvider({});
    const ctx = await startDaemon(provider.baseUrl);
    try {
      const { sessions } = ctx.daemon;
      const before = userState(ctx.repo);
      const session = sessions.createSession({ workspaceDir: ctx.repo, modelId: CLI_MODEL_ID, permissionMode: "auto" });
      const counts = async (): Promise<[number, number]> => {
        const status = await sessions.getCheckpoints(session.id);
        return [status.undoCount, status.redoCount];
      };

      // The CLI changes files with tools of its own, so every turn that may do so is checkpointed
      // first. This one changes nothing, and nothing is left of its checkpoint.
      await runTurn(ctx.daemon, session.id, "Explain the code");
      assert.equal(ctx.captures(), 1);
      assert.deepEqual(await counts(), [0, 0]);
      assert.deepEqual(checkpointRefs(ctx.repo, session.id), []);
      // Neither does a turn that changes nothing but a file git ignores.
      await runTurn(ctx.daemon, session.id, cliPrompt("Write the log", { write: { "ignored.log": "more\n" } }));
      assert.deepEqual(await counts(), [0, 0]);
      assert.deepEqual(checkpointRefs(ctx.repo, session.id), []);

      // A review turn and a turn without tools cannot change files and are not checkpointed.
      const review = sessions.createSession({ workspaceDir: ctx.repo, modelId: CLI_MODEL_ID, permissionMode: "review" });
      await runTurn(ctx.daemon, review.id, "Review the code");
      await runTurn(ctx.daemon, session.id, "Answer from memory", { enableTools: false });
      assert.equal(ctx.captures(), 2);

      const reworkPrompt = cliPrompt("Rework", {
        write: { "a.txt": "by the CLI\n", "made/new.txt": "new\n" },
        remove: ["remove-me.txt"]
      });
      await runTurn(ctx.daemon, session.id, reworkPrompt);
      assert.deepEqual(await counts(), [1, 0]);
      const [turnRef] = checkpointRefs(ctx.repo, session.id);
      assert.equal(git(ctx.repo, "show", `${turnRef}:a.txt`), "alpha", "the checkpoint holds the files from before the CLI ran");
      assert.equal((await sessions.getCheckpoints(session.id)).latestUndoPrompt, reworkPrompt);

      const undone = await sessions.undoSession(session.id);
      assert.deepEqual(
        [undone.restoredPrompt, undone.changedFiles],
        [reworkPrompt, ["a.txt", "made/new.txt", "remove-me.txt"]]
      );
      assert.equal(read(ctx.repo, "a.txt"), "alpha\n");
      assert.equal(read(ctx.repo, "remove-me.txt"), "to be removed\n");
      assert.equal(exists(ctx.repo, "made"), false);
      assert.equal(read(ctx.repo, "ignored.log"), "more\n");
      assert.deepEqual(await counts(), [0, 1]);

      // The next CLI turn is told about the undo once, ahead of its prompt. The notice quotes the
      // prompt of the undone turn on one line.
      await runTurn(ctx.daemon, session.id, "What is left to do?");
      assert.equal(standInPrompts().at(-1), `${undoNotice(reworkPrompt.replace("\n", " "))}\n\nWhat is left to do?`);
      await runTurn(ctx.daemon, session.id, "And after that?");
      assert.equal(standInPrompts().at(-1), "And after that?");
      // Neither turn changed a file, so the undone turn can still be redone.
      assert.deepEqual(await counts(), [0, 1]);

      // A turn that changes files ends that: the redo entry and its ref are gone.
      await runTurn(ctx.daemon, session.id, cliPrompt("Take another approach", { write: { "a.txt": "another approach\n" } }));
      assert.deepEqual(await counts(), [1, 0]);
      assert.equal(checkpointRefs(ctx.repo, session.id).length, 1);
      assert.equal(checkpointRefs(ctx.repo, session.id).some((name) => name.includes("/redo/")), false);

      // A turn that fails after it changed files keeps its checkpoint.
      await assert.rejects(
        runTurn(ctx.daemon, session.id, cliPrompt("Fail halfway", { write: { "half.txt": "half done\n" }, fail: true })),
        /stand-in failure after the file changes/
      );
      assert.deepEqual(await counts(), [2, 0]);
      assert.deepEqual((await sessions.undoSession(session.id)).changedFiles, ["half.txt"]);
      assert.equal(exists(ctx.repo, "half.txt"), false);

      // So does a turn that is aborted, and it can be undone as soon as it has stopped.
      const hanging = runTurn(ctx.daemon, session.id, cliPrompt("Never finish", { write: { "hang.txt": "left behind\n" }, hang: true }));
      hanging.catch(() => {});
      assert.equal(await waitFor(() => exists(ctx.repo, "hang.txt")), true);
      assert.equal(sessions.abortSession(session.id), true);
      const afterAbort = await ctx.api("POST", `/api/sessions/${session.id}/undo`, {});
      assert.deepEqual([afterAbort.status, afterAbort.body.changedFiles], [200, ["hang.txt"]]);
      assert.equal(exists(ctx.repo, "hang.txt"), false);
      await assert.rejects(hanging);

      assert.deepEqual(userState(ctx.repo), before);
    } finally {
      await ctx.cleanup();
      await provider.close();
    }
  }
);

test("deleting a session removes its checkpoint refs from the repository and leaves those of other sessions", async () => {
  const provider = await startPlanProvider({
    "write one": [{ name: "babel_fs_write", args: { path: "a.txt", content: "one\n" } }],
    "write two": [{ name: "babel_fs_write", args: { path: "a.txt", content: "two\n" } }],
    "write three": [{ name: "babel_fs_write", args: { path: "a.txt", content: "three\n" } }]
  });
  const ctx = await startDaemon(provider.baseUrl);
  try {
    const { sessions, db } = ctx.daemon;
    const before = userState(ctx.repo);
    const doomed = sessions.createSession({ workspaceDir: ctx.repo, modelId: ctx.modelId, permissionMode: "full" });
    const kept = sessions.createSession({ workspaceDir: ctx.repo, modelId: ctx.modelId, permissionMode: "full" });
    const rowsOf = (sessionId: string): number =>
      Number(
        (db.prepare("SELECT COUNT(*) AS n FROM session_checkpoints WHERE session_id = ?").get(sessionId) as { n: number }).n
      );

    await runTurn(ctx.daemon, doomed.id, "write one");
    await runTurn(ctx.daemon, doomed.id, "write two");
    await runTurn(ctx.daemon, kept.id, "write three");
    await sessions.undoSession(doomed.id);
    // The session has an entry on either stack, each with a ref.
    assert.deepEqual(checkpointRefs(ctx.repo, doomed.id), [ref(doomed.id, 1), ref(doomed.id, "redo/2")]);
    assert.equal(rowsOf(doomed.id), 2);

    assert.deepEqual(await ctx.api("DELETE", `/api/sessions/${doomed.id}`), { status: 200, body: { ok: true } });
    assert.deepEqual(checkpointRefs(ctx.repo, doomed.id), []);
    assert.equal(rowsOf(doomed.id), 0);
    assert.deepEqual(git(ctx.repo, "for-each-ref", "--format=%(refname)", "refs/babel").split("\n"), [ref(kept.id, 1)]);
    assert.equal((await sessions.getCheckpoints(kept.id)).undoCount, 1);

    assert.equal(sessions.deleteSession(kept.id), true);
    assert.equal(git(ctx.repo, "for-each-ref", "refs/babel"), "");
    assert.deepEqual(userState(ctx.repo), before);
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});
