import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { createBabelNodeServer } from "../../node/dist/server.js";
import { openBabelDatabase } from "../dist/db.js";
import { createBabelDaemon } from "../dist/index.js";
import { WORKSPACE_INSTRUCTIONS_HEADER } from "../dist/instruction-discovery.js";
import { EARLIER_CONVERSATION_CLOSE, EARLIER_CONVERSATION_OPEN, TOOL_DIGEST_HEADER } from "../dist/session-history.js";

type Json = Record<string, any>;
type ChatRequest = Record<string, unknown>;
type Daemon = Awaited<ReturnType<typeof createBabelDaemon>>;

const DAEMON_TOKEN = "context-test-token";
const CLI_MODEL_ID = "cli-claude::stand-in-model";

const INSTRUCTIONS_INTRODUCTION =
  "Instruction files of this repository, from its root down to the workspace. Where two of them disagree, the later one, which is closer to the workspace, applies.";

const NODES_INTRODUCTION =
  "Remote machines paired with this Babel instance. Their live connection state is not listed here: a node connects when it is used, and a call to a node that cannot be reached fails with that reason.";

interface SseReply {
  send: (chunk: unknown) => void;
  end: () => void;
}

function startSse(res: http.ServerResponse): SseReply {
  res.writeHead(200, { "content-type": "text/event-stream" });
  return {
    send: (chunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`),
    end: () => {
      res.write("data: [DONE]\n\n");
      res.end();
    }
  };
}

const textChunk = (text: string) => ({ choices: [{ delta: { content: text } }] });
const toolCallChunk = (id: string, name: string, args: Record<string, unknown>) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }]
});

interface WireMessage {
  role: string;
  content: unknown;
}

function wireMessages(body: ChatRequest): WireMessage[] {
  return Array.isArray(body.messages) ? (body.messages as WireMessage[]) : [];
}

/** The system prompt of a chat completions request. */
function systemPromptOf(body: ChatRequest): string {
  const system = wireMessages(body).find((message) => message.role === "system");
  return typeof system?.content === "string" ? system.content : "";
}

/** The conversation of a chat completions request: every message after the system prompt. */
function conversationOf(body: ChatRequest): WireMessage[] {
  return wireMessages(body)
    .filter((message) => message.role !== "system")
    .map((message) => ({ role: message.role, content: message.content }));
}

function lastUserText(body: ChatRequest): string {
  const user = [...wireMessages(body)].reverse().find((message) => message.role === "user");
  return typeof user?.content === "string" ? user.content : "";
}

/** OpenAI-compatible chat completions endpoint whose replies are scripted per test. */
async function startMockProvider(respond: (body: ChatRequest, res: http.ServerResponse, ordinal: number) => void) {
  const requests: ChatRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as ChatRequest;
      requests.push(body);
      respond(body, res, requests.length);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}

/** Answers the request with ordinal N by the Nth text. */
function replyInOrder(texts: string[]) {
  return (_body: ChatRequest, res: http.ServerResponse, ordinal: number): void => {
    const reply = startSse(res);
    reply.send(textChunk(texts[ordinal - 1] ?? `Reply ${ordinal}.`));
    reply.end();
  };
}

function daemonOptions(home: string) {
  return {
    port: 0,
    babelHomeDir: home,
    sqlitePath: path.join(home, "babel.sqlite"),
    vaultKeyPath: path.join(home, "vault.key"),
    userModulesDir: path.join(home, "modules"),
    defaultWorkspaceDir: home,
    authToken: DAEMON_TOKEN
  };
}

/**
 * Starts a daemon on a home directory of its own with one provider, whose model "scripted-model"
 * has no published context window. With `listen` its HTTP API is served on a free port.
 */
async function startDaemon(providerBaseUrl: string, options: { listen?: boolean } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "babel-context-"));
  const daemon = await createBabelDaemon(daemonOptions(home));
  const provider = daemon.providers.upsert({
    name: "Scripted Provider",
    kind: "openai",
    baseUrl: providerBaseUrl,
    apiKey: "scripted-key",
    defaultModels: ["gpt-5", "scripted-model"]
  });
  const port = options.listen ? await daemon.listen() : 0;
  const headers = { "content-type": "application/json", authorization: `Bearer ${DAEMON_TOKEN}` };

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await daemon.close();
  };
  return {
    daemon,
    home,
    modelId: `${provider.id}::scripted-model`,
    /** Sends a request to the HTTP API. Only a daemon started with `listen` answers. */
    async api(method: string, route: string, body?: unknown): Promise<{ status: number; body: Json }> {
      const res = await fetch(`http://127.0.0.1:${port}${route}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: res.status, body: (await res.json()) as Json };
    },
    close,
    cleanup: async (): Promise<void> => {
      await close();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (condition()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(20);
  }
}

function runTurn(daemon: Daemon, sessionId: string, prompt: string) {
  return daemon.sessions.runSessionTurn({ sessionId, prompt, onEvent() {} });
}

/** The entry that stands in for the conversation below the floor of a session. */
function earlierConversation(openingRequest: string | null, summary: string | null): string {
  return [
    `${EARLIER_CONVERSATION_OPEN}\nMessages before this point are not replayed in full.`,
    ...(openingRequest ? [`Request that opened the conversation:\n${openingRequest}`] : []),
    ...(summary ? [`Summary of the compacted conversation:\n${summary}`] : []),
    EARLIER_CONVERSATION_CLOSE
  ].join("\n\n");
}

/**
 * A repository in a fresh temporary directory, which lies outside this one, with instruction files
 * on three levels. Its packages/app directory is the workspace.
 */
function createInstructionTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "babel-context-tree-"));
  const workspace = path.join(root, "packages", "app");
  fs.mkdirSync(path.join(root, ".git"));
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(root, "AGENTS.md"), "Root rule ROOT-MARKER\n");
  fs.writeFileSync(path.join(root, "CLAUDE.md"), "Passed over PASSED-OVER-MARKER\n");
  fs.writeFileSync(path.join(root, "packages", "CLAUDE.md"), "Packages rule PACKAGES-MARKER\n");
  fs.writeFileSync(path.join(workspace, "AGENTS.md"), "App rule APP-MARKER\n");
  return {
    root,
    workspace,
    /** The section an HTTP turn in the workspace is given, for the given content of the innermost file. */
    rendered: (appRule = "App rule APP-MARKER") =>
      [
        `${WORKSPACE_INSTRUCTIONS_HEADER}\n${INSTRUCTIONS_INTRODUCTION}`,
        "--- AGENTS.md ---\nRoot rule ROOT-MARKER",
        "--- packages/CLAUDE.md ---\nPackages rule PACKAGES-MARKER",
        `--- packages/app/AGENTS.md ---\n${appRule}`
      ].join("\n\n"),
    remove: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  };
}

const INSTRUCTION_FILE_MARKERS = ["ROOT-MARKER", "PACKAGES-MARKER", "APP-MARKER", "PASSED-OVER-MARKER"];

/**
 * Stand-in for the Claude CLI. It records how it was started and what it was sent (its arguments,
 * the prompt on stdin and the system prompt file) and answers with one line that repeats the last
 * line of the prompt.
 */
const STAND_IN_CLI_SOURCE = String.raw`
import fs from "node:fs";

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
  const systemPromptFile = flagValue("--append-system-prompt-file");
  const systemPrompt = systemPromptFile === null ? null : fs.readFileSync(systemPromptFile, "utf8");
  fs.appendFileSync(logPath, JSON.stringify({ args, prompt, systemPrompt }) + "\n");

  const text = "Stand-in answer to: " + prompt.trimEnd().split("\n").pop();
  emit({ type: "system", subtype: "init", session_id: "stand-in-session", model: flagValue("--model") });
  emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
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

interface StandInTurn {
  args: string[];
  prompt: string;
  systemPrompt: string | null;
}

const standInRoot = fs.mkdtempSync(path.join(os.tmpdir(), "babel-context-cli-"));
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
    fs.writeFileSync(
      path.join(binDir, "claude.cmd"),
      `@echo off\r\n"${process.execPath}" "${script}" "${standInLog}" %*\r\n`
    );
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

/** The turns the stand-in CLI was started for, oldest first. */
function standInTurns(): StandInTurn[] {
  if (!fs.existsSync(standInLog)) return [];
  return fs
    .readFileSync(standInLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as StandInTurn);
}

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

/** Runs one turn of a Claude CLI session and returns what the stand-in CLI was started with. */
async function runCliTurn(daemon: Daemon, sessionId: string, prompt: string) {
  const before = standInTurns().length;
  const { message } = await runTurn(daemon, sessionId, prompt);
  const turns = standInTurns();
  assert.equal(turns.length, before + 1, "the turn started the CLI once");
  return { message, cli: turns[turns.length - 1] };
}

test("a session replays one prefix from turn to turn and persists a floor that moves by half the window", async () => {
  const provider = await startMockProvider((_body, res, ordinal) => {
    const reply = startSse(res);
    reply.send(textChunk(`Answer ${ordinal}.`));
    reply.end();
  });
  const ctx = await startDaemon(provider.baseUrl);
  let reopened: Daemon | null = null;
  try {
    // The model has no published context window, which budgets 115200 characters of history. A
    // request below is 25000 characters long: four exchanges fit, five do not.
    const request = (index: number) => `Request ${index} `.padEnd(25_000, String(index));
    const { sessions } = ctx.daemon;
    const session = sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "review" });

    for (let turn = 1; turn <= 5; turn += 1) await runTurn(ctx.daemon, session.id, request(turn));
    assert.equal(sessions.getSession(session.id)?.historyFloorMessageId, null, "a history that fits has no floor");
    assert.deepEqual(conversationOf(provider.requests[0]), [{ role: "user", content: request(1) }]);
    for (let turn = 2; turn <= 5; turn += 1) {
      const previous = conversationOf(provider.requests[turn - 2]);
      const current = conversationOf(provider.requests[turn - 1]);
      assert.deepEqual(current.slice(0, previous.length), previous, `turn ${turn} repeats the conversation of turn ${turn - 1}`);
      assert.deepEqual(current.slice(previous.length), [
        { role: "assistant", content: `Answer ${turn - 1}.` },
        { role: "user", content: request(turn) }
      ]);
    }

    // Five exchanges exceed the budget. The floor moves to the fourth request, which has more than
    // half of the window before it, and the request that opened the session is pinned ahead of it.
    await runTurn(ctx.daemon, session.id, request(6));
    const fourthRequest = sessions.listMessages(session.id).filter((message) => message.role === "user")[3];
    assert.equal(fourthRequest.content, request(4));
    assert.equal(sessions.getSession(session.id)?.historyFloorMessageId, fourthRequest.id);
    const steppedConversation = [
      { role: "user", content: `${earlierConversation(request(1), null)}\n\n${request(4)}` },
      { role: "assistant", content: "Answer 4." },
      { role: "user", content: request(5) },
      { role: "assistant", content: "Answer 5." },
      { role: "user", content: request(6) }
    ];
    assert.deepEqual(conversationOf(provider.requests[5]), steppedConversation);

    // The floor is stored with the session: a daemon started on the same home continues from it,
    // and its next request extends the one sent before the restart.
    await ctx.close();
    reopened = await createBabelDaemon(daemonOptions(ctx.home));
    assert.equal(reopened.sessions.getSession(session.id)?.historyFloorMessageId, fourthRequest.id);
    await runTurn(reopened, session.id, request(7));
    assert.equal(reopened.sessions.getSession(session.id)?.historyFloorMessageId, fourthRequest.id, "the floor stays while the window fits");
    assert.deepEqual(conversationOf(provider.requests[6]), [
      ...steppedConversation,
      { role: "assistant", content: "Answer 6." },
      { role: "user", content: request(7) }
    ]);

    assert.equal(provider.requests.length, 7);
    const systemPrompts = new Set(provider.requests.map(systemPromptOf));
    assert.equal(systemPrompts.size, 1, "every turn sends the same system prompt, across the restart as well");
    assert.match([...systemPrompts][0], /^You are Babel, /);
  } finally {
    await reopened?.close();
    await ctx.cleanup();
    await provider.close();
  }
});

test("the reply of a turn is replayed with a digest of the tool calls it made", async () => {
  const provider = await startMockProvider((_body, res, ordinal) => {
    const reply = startSse(res);
    if (ordinal === 1) reply.send(toolCallChunk("call_notes", "babel_fs_read", { path: "notes.txt" }));
    else if (ordinal === 2) reply.send(toolCallChunk("call_missing", "babel_fs_read", { path: "missing.txt" }));
    else if (ordinal === 3) reply.send(textChunk("The notes say hello."));
    else reply.send(textChunk("Nothing else."));
    reply.end();
  });
  const ctx = await startDaemon(provider.baseUrl);
  try {
    fs.writeFileSync(path.join(ctx.home, "notes.txt"), "hello from the notes");
    const { sessions } = ctx.daemon;
    const session = sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "review" });

    await runTurn(ctx.daemon, session.id, "Read the notes");
    await runTurn(ctx.daemon, session.id, "Anything else?");
    assert.equal(provider.requests.length, 4);

    // The stored reply stays as the model wrote it; the digest exists only in what is replayed.
    const reply = sessions.listMessages(session.id)[1];
    assert.equal(reply.content, "The notes say hello.");
    assert.deepEqual(
      reply.toolCalls.map((call) => [call.name, call.inputSummary, call.ok]),
      [
        ["babel_fs_read", "notes.txt", true],
        ["babel_fs_read", "missing.txt", false]
      ]
    );
    assert.deepEqual(conversationOf(provider.requests[3]), [
      { role: "user", content: "Read the notes" },
      {
        role: "assistant",
        content: `The notes say hello.\n\n${TOOL_DIGEST_HEADER}\n- babel_fs_read notes.txt (ok)\n- babel_fs_read missing.txt (failed)`
      },
      { role: "user", content: "Anything else?" }
    ]);
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("an HTTP turn is given the instruction files between the repository root and its workspace", async () => {
  const provider = await startMockProvider(replyInOrder([]));
  const ctx = await startDaemon(provider.baseUrl, { listen: true });
  const tree = createInstructionTree();
  try {
    const { sessions, learning, nodeHub } = ctx.daemon;
    const project = await ctx.api("POST", "/api/projects", {
      name: "Context Project",
      rootDir: tree.workspace,
      instructions: "Project rule PROJECT-MARKER"
    });
    assert.equal(project.status, 201);
    learning.upsertPlaybook({ title: "Context rule", rule: "Mention PLAYBOOK-MARKER." });

    const session = sessions.createSession({ workspaceDir: tree.workspace, modelId: ctx.modelId, permissionMode: "review" });
    await runTurn(ctx.daemon, session.id, "First");
    await runTurn(ctx.daemon, session.id, "Second");

    // The files follow the instructions of the project, from the repository root down to the workspace.
    const prompt = systemPromptOf(provider.requests[0]);
    assert.ok(
      prompt.includes(`[Project Instructions: Context Project]\nProject rule PROJECT-MARKER\n\n${tree.rendered()}\n\n`),
      prompt
    );
    assert.equal(prompt.includes("PASSED-OVER-MARKER"), false, "CLAUDE.md is passed over in a directory that has AGENTS.md");
    assert.ok(prompt.includes("[Babel Learned Playbooks]\n- (global) Context rule: Mention PLAYBOOK-MARKER."), prompt);
    assert.equal(systemPromptOf(provider.requests[1]), prompt, "unchanged files give the same system prompt on the next turn");

    // The files are read for every turn: an edit applies from the next one.
    fs.writeFileSync(path.join(tree.workspace, "AGENTS.md"), "App rule EDITED-MARKER\n");
    await runTurn(ctx.daemon, session.id, "Third");
    const edited = systemPromptOf(provider.requests[2]);
    assert.ok(edited.includes(tree.rendered("App rule EDITED-MARKER")), edited);
    assert.equal(edited.includes("APP-MARKER"), false);

    // A workspace without instruction files gets no section at all.
    const plain = sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "review" });
    await runTurn(ctx.daemon, plain.id, "Fourth");
    assert.equal(systemPromptOf(provider.requests[3]).includes(WORKSPACE_INSTRUCTIONS_HEADER), false);

    // The workspace of a remote node is not on this machine's disk, so nothing is read for it.
    const node = nodeHub.registerNode({ name: "Build Box", endpoint: "ws://127.0.0.1:9", authToken: "node-secret" });
    const remote = sessions.createSession({
      workspaceDir: tree.workspace,
      modelId: ctx.modelId,
      nodeId: node.id,
      permissionMode: "review"
    });
    await runTurn(ctx.daemon, remote.id, "Fifth");
    const remotePrompt = systemPromptOf(provider.requests[4]);
    assert.ok(remotePrompt.includes("[Active Remote Execution Target]"), remotePrompt);
    assert.ok(remotePrompt.includes("[Project Instructions: Context Project]\nProject rule PROJECT-MARKER"), remotePrompt);
    assert.equal(remotePrompt.includes(WORKSPACE_INSTRUCTIONS_HEADER), false);
    for (const marker of INSTRUCTION_FILE_MARKERS) assert.equal(remotePrompt.includes(marker), false, marker);

    // An automation that runs on an HTTP runtime is given the same files as a turn.
    const automation = await sessions.runAutomationHeadless({
      prompt: "Nightly check",
      workspaceDir: tree.workspace,
      nodeId: "local",
      modelId: ctx.modelId,
      effort: "high",
      permissionMode: "review",
      libraryPackIds: [],
      knowledgeSourceIds: []
    });
    assert.equal(automation.ok, true, automation.errorText);
    assert.equal(provider.requests.length, 6);
    assert.ok(systemPromptOf(provider.requests[5]).includes(tree.rendered("App rule EDITED-MARKER")));
  } finally {
    await ctx.cleanup();
    await provider.close();
    tree.remove();
  }
});

test("a Claude CLI turn is not given the instruction files, which the CLI discovers itself", { skip: shimUnsupported }, async () => {
  const provider = await startMockProvider(replyInOrder([]));
  const ctx = await startDaemon(provider.baseUrl, { listen: true });
  const tree = createInstructionTree();
  try {
    const { sessions, learning } = ctx.daemon;
    const project = await ctx.api("POST", "/api/projects", {
      name: "Context Project",
      rootDir: tree.workspace,
      instructions: "Project rule PROJECT-MARKER"
    });
    assert.equal(project.status, 201);
    learning.upsertPlaybook({ title: "Context rule", rule: "Mention PLAYBOOK-MARKER." });

    const session = sessions.createSession({ workspaceDir: tree.workspace, modelId: CLI_MODEL_ID, permissionMode: "auto" });
    const { cli } = await runCliTurn(ctx.daemon, session.id, "Summarize the workspace");

    // The instructions of the project and the playbooks reach the CLI as on an HTTP runtime.
    const prompt = cli.systemPrompt ?? "";
    assert.match(prompt, /^You are Babel, /);
    assert.ok(prompt.includes("[Project Instructions: Context Project]\nProject rule PROJECT-MARKER"), prompt);
    assert.ok(prompt.includes("[Babel Learned Playbooks]\n- (global) Context rule: Mention PLAYBOOK-MARKER."), prompt);

    assert.equal(prompt.includes(WORKSPACE_INSTRUCTIONS_HEADER), false);
    assert.equal(cli.prompt, "Summarize the workspace");
    for (const marker of INSTRUCTION_FILE_MARKERS) {
      assert.equal(prompt.includes(marker), false, `${marker} must not be in the system prompt`);
      assert.equal(cli.args.join("\n").includes(marker), false, `${marker} must not be in the arguments`);
    }

    // The same holds for an automation that runs on the CLI.
    const turnsBefore = standInTurns().length;
    const automation = await sessions.runAutomationHeadless({
      prompt: "Nightly check",
      workspaceDir: tree.workspace,
      nodeId: "local",
      modelId: CLI_MODEL_ID,
      effort: "high",
      permissionMode: "auto",
      libraryPackIds: [],
      knowledgeSourceIds: []
    });
    assert.equal(automation.ok, true, automation.errorText);
    const turns = standInTurns();
    assert.equal(turns.length, turnsBefore + 1);
    const automationPrompt = turns[turns.length - 1].systemPrompt ?? "";
    assert.match(automationPrompt, /^You are Babel, /);
    assert.equal(automationPrompt.includes(WORKSPACE_INSTRUCTIONS_HEADER), false);
    for (const marker of INSTRUCTION_FILE_MARKERS) assert.equal(automationPrompt.includes(marker), false, marker);

    assert.equal(provider.requests.length, 0, "no request went to the HTTP provider");
  } finally {
    await ctx.cleanup();
    await provider.close();
    tree.remove();
  }
});

test("a remote node that connects or disconnects changes neither the system prompt nor the tools", async () => {
  const provider = await startMockProvider((_body, res, ordinal) => {
    const reply = startSse(res);
    if (ordinal === 1) reply.send(toolCallChunk("call_notes", "babel_fs_read", { path: "notes.txt" }));
    else reply.send(textChunk(`Answer ${ordinal}.`));
    reply.end();
  });
  const ctx = await startDaemon(provider.baseUrl, { listen: true });
  const tree = createInstructionTree();
  const remoteNode = createBabelNodeServer({
    name: "Loopback Node",
    bindHost: "127.0.0.1",
    port: 0,
    authToken: "bn_context_test_token",
    allowedWorkspaces: [ctx.home]
  });
  try {
    const remotePort = await remoteNode.listen();
    const { sessions, nodeHub, learning } = ctx.daemon;

    // Every optional section of the system prompt is present: project instructions, instruction
    // files, nodes, the library, playbooks and a tool note.
    const project = await ctx.api("POST", "/api/projects", {
      name: "Context Project",
      rootDir: tree.workspace,
      instructions: "Project rule PROJECT-MARKER"
    });
    assert.equal(project.status, 201);
    learning.upsertPlaybook({ title: "Context rule", rule: "Mention PLAYBOOK-MARKER." });
    learning.upsertToolNote({ toolName: "babel_fs_read", note: "Read whole files." });
    fs.writeFileSync(path.join(tree.workspace, "notes.txt"), "hello from the notes");
    // Paired in this order; the prompt lists nodes by id, whatever the order they were added in.
    nodeHub.registerNode({
      id: "node_b",
      name: "Loopback Node",
      endpoint: `ws://127.0.0.1:${remotePort}`,
      authToken: "bn_context_test_token",
      defaultWorkspace: ctx.home
    });
    nodeHub.registerNode({ id: "node_a", name: "Spare Node", endpoint: "ws://127.0.0.1:9", authToken: "node-secret" });
    const liveStatus = () => nodeHub.listNodes().find((node) => node.id === "node_b")?.status;

    const session = sessions.createSession({ workspaceDir: tree.workspace, modelId: ctx.modelId, permissionMode: "review" });

    assert.equal(liveStatus(), "offline");
    // The first turn calls a tool, which records a call pattern for it before the next turn.
    await runTurn(ctx.daemon, session.id, "Read the notes");
    const connected = await nodeHub.connectNode("node_b");
    assert.equal(connected.status, "online");
    assert.equal(liveStatus(), "online");
    await runTurn(ctx.daemon, session.id, "Second");
    nodeHub.disconnectNode("node_b");
    assert.equal(liveStatus(), "offline");
    await runTurn(ctx.daemon, session.id, "Third");

    assert.equal(provider.requests.length, 4);
    const prompt = systemPromptOf(provider.requests[0]);
    assert.ok(
      prompt.includes(
        `[Connected Babel Nodes]\n${NODES_INTRODUCTION}\n` +
          "- node_a (Spare Node): workspace=default\n" +
          `- node_b (Loopback Node): workspace=${ctx.home}\n\n`
      ),
      prompt
    );
    assert.equal(/status=/.test(prompt), false, "the connection state of a node is not written into the prompt");
    for (const section of [
      "[Project Instructions: Context Project]\n",
      `${WORKSPACE_INSTRUCTIONS_HEADER}\n`,
      "[Babel Living Library]\n",
      "[Babel Learned Playbooks]\n",
      "[Babel Learned Tool Usage Notes]\n- babel_fs_read: Read whole files.",
      "[Multi-Agent Delegation]\n"
    ]) {
      assert.ok(prompt.includes(section), `${section.trim()} is part of the prompt`);
    }

    const tools = JSON.stringify(provider.requests[0].tools);
    assert.ok(Array.isArray(provider.requests[0].tools) && provider.requests[0].tools.length > 0);
    provider.requests.forEach((request, index) => {
      assert.equal(systemPromptOf(request), prompt, `request ${index + 1} sends the same system prompt`);
      assert.equal(JSON.stringify(request.tools), tools, `request ${index + 1} offers the same tools`);
    });

    // With the prefix unchanged, each turn extends the conversation of the turn before it.
    assert.deepEqual(conversationOf(provider.requests[2]), [
      { role: "user", content: "Read the notes" },
      { role: "assistant", content: `Answer 2.\n\n${TOOL_DIGEST_HEADER}\n- babel_fs_read notes.txt (ok)` },
      { role: "user", content: "Second" }
    ]);
    assert.deepEqual(conversationOf(provider.requests[3]), [
      ...conversationOf(provider.requests[2]),
      { role: "assistant", content: "Answer 3." },
      { role: "user", content: "Third" }
    ]);
  } finally {
    await ctx.cleanup();
    await provider.close();
    await remoteNode.close();
    tree.remove();
  }
});

test("POST /api/sessions/:id/compact replaces the replayed history of a session by a summary", async () => {
  const provider = await startMockProvider(
    replyInOrder(["Parser created.", "Tests added.", "Exporter started.", "Exporter finished."])
  );
  const ctx = await startDaemon(provider.baseUrl, { listen: true });
  try {
    const { sessions } = ctx.daemon;
    const session = sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "review" });
    const compact = (sessionId: string = session.id) => ctx.api("POST", `/api/sessions/${sessionId}/compact`);

    const bootstrap = await ctx.api("GET", "/api/bootstrap");
    assert.equal(bootstrap.body.manifest.features.sessionCompaction, true);

    const unknown = await compact("sess_missing");
    assert.deepEqual([unknown.status, unknown.body], [404, { error: "Session not found." }]);

    // Before anything was said there is nothing to compact, and nothing is stored.
    const empty = await compact();
    assert.equal(empty.status, 200);
    assert.deepEqual(
      [empty.body.compactedMessages, empty.body.summaryPreview, empty.body.session.id, empty.body.session.historyFloorMessageId],
      [0, "", session.id, null]
    );
    assert.deepEqual(sessions.listMessages(session.id), []);

    await runTurn(ctx.daemon, session.id, "Build a CSV parser");
    await runTurn(ctx.daemon, session.id, "Add tests for quoted fields");

    const summary = [
      "Goal:\nBuild a CSV parser",
      "Requests and decisions since, oldest first:\n- Add tests for quoted fields",
      "Recent progress, oldest first:\n- Parser created.\n- Tests added."
    ].join("\n\n");
    const first = await compact();
    assert.equal(first.status, 200);
    assert.equal(first.body.compactedMessages, 4);
    assert.equal(first.body.summaryPreview, summary);

    // The compacted messages stay stored. A marker follows them and is the new floor.
    let stored = sessions.listMessages(session.id);
    assert.deepEqual(
      stored.map((message) => message.role),
      ["user", "assistant", "user", "assistant", "system"]
    );
    const marker = stored[4];
    assert.equal(marker.content, "Compacted 4 messages into a summary");
    assert.equal(marker.handoff?.summary, summary);
    assert.equal(first.body.session.id, session.id);
    assert.equal(first.body.session.historyFloorMessageId, marker.id);
    assert.equal(sessions.getSession(session.id)?.historyFloorMessageId, marker.id);

    // A second request finds nothing above the floor and leaves the session as it is.
    const repeated = await compact();
    assert.deepEqual([repeated.status, repeated.body.compactedMessages, repeated.body.summaryPreview], [200, 0, ""]);
    assert.equal(repeated.body.session.historyFloorMessageId, marker.id);
    assert.equal(sessions.listMessages(session.id).length, 5);

    // The next turn is sent the summary in place of the four messages, and the turn after it
    // repeats that request before it adds to it.
    const earlier = earlierConversation("Build a CSV parser", summary);
    await runTurn(ctx.daemon, session.id, "Continue with the exporter");
    assert.deepEqual(conversationOf(provider.requests[2]), [
      { role: "user", content: `${earlier}\n\nContinue with the exporter` }
    ]);
    await runTurn(ctx.daemon, session.id, "Finish the exporter");
    assert.deepEqual(conversationOf(provider.requests[3]), [
      { role: "user", content: `${earlier}\n\nContinue with the exporter` },
      { role: "assistant", content: "Exporter started." },
      { role: "user", content: "Finish the exporter" }
    ]);
    // The summary travels in the conversation: the system prompt is the one sent before.
    assert.equal(systemPromptOf(provider.requests[3]), systemPromptOf(provider.requests[0]));
    assert.equal(sessions.getSession(session.id)?.historyFloorMessageId, marker.id);

    // Compacting again summarizes the whole stored conversation and moves the floor past it.
    const second = await compact();
    assert.equal(second.status, 200);
    assert.equal(second.body.compactedMessages, 4);
    assert.equal(
      second.body.summaryPreview,
      [
        "Goal:\nBuild a CSV parser",
        "Requests and decisions since, oldest first:\n- Add tests for quoted fields\n- Continue with the exporter\n- Finish the exporter",
        "Recent progress, oldest first:\n- Tests added.\n- Exporter started.\n- Exporter finished."
      ].join("\n\n")
    );
    stored = sessions.listMessages(session.id);
    const secondMarker = stored[stored.length - 1];
    assert.equal(stored.length, 10);
    assert.equal(secondMarker.content, "Compacted 4 messages into a summary");
    assert.notEqual(secondMarker.id, marker.id);
    assert.equal(second.body.session.historyFloorMessageId, secondMarker.id);

    // A session listing names the floor and leaves the summary out.
    const listing = await ctx.api("GET", "/api/sessions");
    const listed = (listing.body.sessions as Json[]).find((entry) => entry.id === session.id);
    assert.equal(listed?.historyFloorMessageId, secondMarker.id);
    assert.equal(JSON.stringify(listed).includes("Goal:"), false);
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("a session whose turn is still running refuses to be compacted", async () => {
  const held: Array<() => void> = [];
  const releaseHeld = () => {
    for (const release of held.splice(0)) release();
  };
  const provider = await startMockProvider((body, res) => {
    const reply = startSse(res);
    const answer = () => {
      if (res.destroyed) return;
      reply.send(textChunk("Finished."));
      reply.end();
    };
    if (lastUserText(body).includes("hold-reply")) held.push(answer);
    else answer();
  });
  const ctx = await startDaemon(provider.baseUrl, { listen: true });
  try {
    const { sessions } = ctx.daemon;
    const session = sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "review" });
    await runTurn(ctx.daemon, session.id, "Build a CSV parser");

    const running = runTurn(ctx.daemon, session.id, "hold-reply while the session is compacted");
    running.catch(() => {});
    assert.equal(await waitFor(() => held.length === 1), true, "the provider holds the reply of the running turn");

    const busy = `Session "${session.id}" already has an active turn running. Abort it first or wait for completion.`;
    const refused = await ctx.api("POST", `/api/sessions/${session.id}/compact`);
    assert.deepEqual([refused.status, refused.body], [409, { error: busy }]);
    assert.throws(() => sessions.compactSession(session.id), { name: "SessionBusyError", message: busy });

    // The refusal changed nothing: no marker was stored and the history has no floor.
    assert.deepEqual(
      sessions.listMessages(session.id).map((message) => message.role),
      ["user", "assistant", "user"]
    );
    assert.equal(sessions.getSession(session.id)?.historyFloorMessageId, null);

    releaseHeld();
    await running;
    const accepted = await ctx.api("POST", `/api/sessions/${session.id}/compact`);
    assert.deepEqual([accepted.status, accepted.body.compactedMessages], [200, 4]);
  } finally {
    releaseHeld();
    await ctx.cleanup();
    await provider.close();
  }
});

test("compaction drops the Claude CLI session, and the next CLI turn starts from the summary", { skip: shimUnsupported }, async () => {
  const provider = await startMockProvider(replyInOrder([]));
  const ctx = await startDaemon(provider.baseUrl, { listen: true });
  try {
    const { sessions } = ctx.daemon;
    const session = sessions.createSession({ workspaceDir: ctx.home, modelId: CLI_MODEL_ID, permissionMode: "auto" });

    const first = await runCliTurn(ctx.daemon, session.id, "Build a CSV parser");
    assert.equal(first.cli.args.includes("--resume"), false);
    assert.equal(first.cli.prompt, "Build a CSV parser");
    assert.equal(first.message.content, "Stand-in answer to: Build a CSV parser");
    assert.equal(sessions.getSession(session.id)?.runtimeSessionId, "stand-in-session");

    // The CLI holds the conversation itself: a resumed turn is sent the prompt and nothing else.
    const second = await runCliTurn(ctx.daemon, session.id, "Add tests for quoted fields");
    assert.equal(flagValue(second.cli.args, "--resume"), "stand-in-session");
    assert.equal(second.cli.prompt, "Add tests for quoted fields");

    const summary = [
      "Goal:\nBuild a CSV parser",
      "Requests and decisions since, oldest first:\n- Add tests for quoted fields",
      "Recent progress, oldest first:\n- Stand-in answer to: Build a CSV parser\n- Stand-in answer to: Add tests for quoted fields"
    ].join("\n\n");
    const compacted = await ctx.api("POST", `/api/sessions/${session.id}/compact`);
    assert.equal(compacted.status, 200);
    assert.equal(compacted.body.compactedMessages, 4);
    assert.equal(compacted.body.summaryPreview, summary);
    assert.equal(compacted.body.session.runtimeSessionId, null);
    assert.equal(sessions.getSession(session.id)?.runtimeSessionId, null);

    // Nothing is resumed: a fresh CLI session is seeded with the summary, and with none of the
    // messages the summary stands for.
    const third = await runCliTurn(ctx.daemon, session.id, "Continue with the exporter");
    assert.equal(third.cli.args.includes("--resume"), false, "the compacted CLI session is not resumed");
    assert.equal(
      third.cli.prompt,
      `Prior conversation context:\n${earlierConversation("Build a CSV parser", summary)}\n\nCurrent user message:\nContinue with the exporter`
    );
    assert.equal(/^(User|Assistant): /m.test(third.cli.prompt), false, "no compacted message is replayed");
    assert.equal((third.cli.systemPrompt ?? "").includes("Summary of the compacted conversation"), false);
    assert.equal(sessions.getSession(session.id)?.runtimeSessionId, "stand-in-session");

    // The new CLI session is resumed from then on.
    const fourth = await runCliTurn(ctx.daemon, session.id, "Finish the exporter");
    assert.equal(flagValue(fourth.cli.args, "--resume"), "stand-in-session");
    assert.equal(fourth.cli.prompt, "Finish the exporter");

    assert.equal(provider.requests.length, 0, "no request went to the HTTP provider");
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("a fork replays the same history as the session it was made from", async () => {
  const provider = await startMockProvider(
    replyInOrder(["Parser created.", "Tests added.", "Exporter started.", "Another route taken."])
  );
  const ctx = await startDaemon(provider.baseUrl, { listen: true });
  try {
    const { sessions } = ctx.daemon;
    const session = sessions.createSession({ workspaceDir: ctx.home, modelId: ctx.modelId, permissionMode: "review" });

    // A session without a floor is forked without one.
    const early = await ctx.api("POST", `/api/sessions/${session.id}/fork`);
    assert.deepEqual([early.status, early.body.session.historyFloorMessageId], [201, null]);

    await runTurn(ctx.daemon, session.id, "Build a CSV parser");
    await runTurn(ctx.daemon, session.id, "Add tests for quoted fields");
    const compacted = await ctx.api("POST", `/api/sessions/${session.id}/compact`);
    assert.equal(compacted.status, 200);
    const summary = String(compacted.body.summaryPreview);
    await runTurn(ctx.daemon, session.id, "Continue with the exporter");

    const forked = await ctx.api("POST", `/api/sessions/${session.id}/fork`);
    assert.equal(forked.status, 201);
    const fork = forked.body.session as { id: string; historyFloorMessageId: string | null };

    // The floor of the fork names the copy of the message the floor of its source names.
    const sourceFloor = sessions.getSession(session.id)?.historyFloorMessageId ?? null;
    const sourceMessages = sessions.listMessages(session.id);
    const forkMessages = sessions.listMessages(fork.id);
    assert.ok(sourceFloor);
    assert.ok(fork.historyFloorMessageId);
    assert.notEqual(fork.historyFloorMessageId, sourceFloor);
    const floorIndex = sourceMessages.findIndex((message) => message.id === sourceFloor);
    assert.equal(floorIndex, 4);
    assert.equal(forkMessages.findIndex((message) => message.id === fork.historyFloorMessageId), floorIndex);
    assert.equal(forkMessages[floorIndex].content, "Compacted 4 messages into a summary");

    // The summary is carried over with it: a turn of the fork is sent what its source would send.
    await runTurn(ctx.daemon, fork.id, "Take another route");
    assert.deepEqual(conversationOf(provider.requests[3]), [
      { role: "user", content: `${earlierConversation("Build a CSV parser", summary)}\n\nContinue with the exporter` },
      { role: "assistant", content: "Exporter started." },
      { role: "user", content: "Take another route" }
    ]);
  } finally {
    await ctx.cleanup();
    await provider.close();
  }
});

test("the history columns are added to an existing sessions table once and keep what is stored in them", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "babel-context-db-"));
  const sqlitePath = path.join(dir, "babel.sqlite");
  try {
    // The sessions table as it was before the history floor and the compaction summary existed.
    const legacy = new DatabaseSync(sqlitePath);
    legacy.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_dir TEXT NOT NULL,
        project_id TEXT,
        node_id TEXT NOT NULL DEFAULT 'local',
        model_id TEXT NOT NULL,
        runtime TEXT NOT NULL,
        runtime_session_id TEXT,
        effort TEXT NOT NULL DEFAULT 'high',
        permission_mode TEXT NOT NULL DEFAULT 'ask',
        pinned INTEGER NOT NULL DEFAULT 0,
        unread INTEGER NOT NULL DEFAULT 0,
        archived_at TEXT,
        git_repo TEXT,
        git_branch TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const at = "2026-01-01T00:00:00.000Z";
    legacy
      .prepare("INSERT INTO sessions (id, title, workspace_dir, model_id, runtime, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("sess_legacy", "Legacy conversation", "/work/app", "provider::model", "openai-compatible", at, at);
    legacy.close();

    const historyColumns = (db: DatabaseSync) =>
      (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>)
        .map((column) => column.name)
        .filter((name) => name === "history_floor_message_id" || name === "compaction_summary")
        .sort();
    const historyState = (db: DatabaseSync) => {
      const row = db
        .prepare("SELECT title, history_floor_message_id, compaction_summary FROM sessions WHERE id = 'sess_legacy'")
        .get() as { title: string; history_floor_message_id: string | null; compaction_summary: string | null };
      return [row.title, row.history_floor_message_id, row.compaction_summary];
    };

    let db = openBabelDatabase(sqlitePath);
    assert.deepEqual(historyColumns(db), ["compaction_summary", "history_floor_message_id"]);
    assert.deepEqual(historyState(db), ["Legacy conversation", null, null], "an existing session replays from its first message");
    db.prepare("UPDATE sessions SET history_floor_message_id = ?, compaction_summary = ? WHERE id = 'sess_legacy'").run(
      "msg_floor",
      "Goal:\nKeep the summary"
    );
    db.close();

    // Opening the database again neither adds the columns a second time nor resets them.
    db = openBabelDatabase(sqlitePath);
    assert.deepEqual(historyColumns(db), ["compaction_summary", "history_floor_message_id"]);
    assert.deepEqual(historyState(db), ["Legacy conversation", "msg_floor", "Goal:\nKeep the summary"]);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
