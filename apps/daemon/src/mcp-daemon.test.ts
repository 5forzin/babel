import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { MCP_MAX_PERMISSION_MODE_ENV, loadDaemonConfig } from "../dist/config.js";
import { createBabelDaemon } from "../dist/index.js";
import { MAX_EXTERNAL_MCP_RUNS } from "../dist/mcp-tools.js";

type Json = Record<string, any>;
type ChatRequest = Record<string, unknown>;

const DAEMON_TOKEN = "mcp-daemon-test-token";
/** A model that always runs through the Claude CLI, whatever providers are configured. */
const CLI_MODEL_ID = "cli-claude::stand-in-model";

const DAEMON_TOOL_NAMES = [
  "babel_run",
  "babel_session_get",
  "babel_swarm",
  "babel_sessions_list",
  "babel_library_search",
  "babel_library_get",
  "babel_research",
  "babel_nodes_list"
];

/** Babel's own tools as a Claude CLI turn in "auto" mode sees them, before the module tools. */
const BRIDGE_TOOL_NAMES = [
  "babel_library_search",
  "babel_library_get",
  "babel_research",
  "babel_browser_navigate",
  "babel_browser_snapshot",
  "babel_browser_click",
  "babel_browser_type",
  "babel_browser_console",
  "babel_terminal_read",
  "babel_remote_spawn",
  "babel_spawn_agent",
  "babel_spawn_parallel"
];

/**
 * Stand-in for the Claude CLI that behaves as an MCP client. It connects to every server of the
 * MCP configuration it was started with, lists the tools, and makes the tool calls its prompt
 * asks for (a JSON document `{ "calls": [{ "tool", "arguments" }] }`; any other prompt asks for
 * none). Its answer is a JSON report of how it was launched and what the servers replied.
 */
const STAND_IN_CLI_SOURCE = String.raw`
import fs from "node:fs";

const [logPath, ...args] = process.argv.slice(2);
fs.appendFileSync(logPath, JSON.stringify(args) + "\n");

if (args.includes("--version")) {
  console.log("0.0.0 (stand-in)");
  process.exit(0);
}
const maxTurnsIndex = args.indexOf("--max-turns");
if (maxTurnsIndex !== -1 && !/^\d+$/.test(args[maxTurnsIndex + 1] ?? "")) {
  console.error(
    "error: option '--max-turns <turns>' argument '" + (args[maxTurnsIndex + 1] ?? "") + "' is invalid. must be a number"
  );
  process.exit(1);
}

const flagValue = (flag) => {
  const index = args.indexOf(flag);
  return index === -1 ? null : (args[index + 1] ?? null);
};
const readFlagFile = (flag) => {
  const file = flagValue(flag);
  if (file === null) return null;
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    return "unreadable: " + err.message;
  }
};
const emit = (message) => process.stdout.write(JSON.stringify(message) + "\n");

let nextRequestId = 0;
async function rpc(server, method, params, isNotification) {
  const body = { jsonrpc: "2.0", method };
  if (!isNotification) body.id = ++nextRequestId;
  if (params !== undefined) body.params = params;
  const res = await fetch(server.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...server.headers },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  const streamed = (res.headers.get("content-type") ?? "").startsWith("text/event-stream");
  const messages = [];
  if (streamed) {
    for (const block of text.split("\n\n")) {
      const data = block
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice("data: ".length))
        .join("\n");
      if (data) messages.push(JSON.parse(data));
    }
  } else if (text) {
    messages.push(JSON.parse(text));
  }
  return {
    status: res.status,
    streamed,
    reply: messages.find((message) => "id" in message) ?? null,
    progressCount: messages.filter((message) => message.method === "notifications/progress").length
  };
}

async function run(prompt) {
  emit({ type: "system", subtype: "init", session_id: "stand-in-session", model: flagValue("--model") });

  let plan = {};
  try {
    const parsed = JSON.parse(prompt);
    if (parsed && typeof parsed === "object") plan = parsed;
  } catch {
    plan = {};
  }

  const mcpConfigText = readFlagFile("--mcp-config");
  const mcpServers = mcpConfigText ? (JSON.parse(mcpConfigText).mcpServers ?? {}) : {};
  const report = {
    args,
    prompt,
    systemPrompt: readFlagFile("--append-system-prompt-file"),
    mcpToolIdleTimeout: process.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT ?? null,
    servers: [],
    calls: []
  };

  const connected = new Map();
  for (const [name, definition] of Object.entries(mcpServers)) {
    const server = { url: definition.url, headers: definition.headers ?? {} };
    const initialized = await rpc(server, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "stand-in-cli", version: "0.0.0" }
    });
    await rpc(server, "notifications/initialized", undefined, true);
    const listed = await rpc(server, "tools/list");
    connected.set(name, server);
    report.servers.push({
      name,
      type: definition.type ?? null,
      url: definition.url,
      authorization: server.headers.Authorization ?? null,
      protocolVersion: initialized.reply?.result?.protocolVersion ?? null,
      tools: (listed.reply?.result?.tools ?? []).map((tool) => tool.name)
    });
  }

  let ordinal = 0;
  for (const call of Array.isArray(plan.calls) ? plan.calls : []) {
    ordinal += 1;
    const serverName = call.server ?? "babel";
    const server = connected.get(serverName);
    const toolUseId = "toolu_stand_in_" + ordinal;
    const input = call.arguments ?? {};
    emit({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: toolUseId, name: "mcp__" + serverName + "__" + call.tool, input }] }
    });

    let outcome;
    if (!server) {
      outcome = { status: null, isError: true, text: "No MCP server named " + serverName, streamed: false, progressCount: 0, errorCode: null };
    } else {
      const answered = await rpc(server, "tools/call", {
        name: call.tool,
        arguments: input,
        _meta: { "claudecode/toolUseId": toolUseId, progressToken: ordinal }
      });
      const result = answered.reply?.result ?? null;
      outcome = {
        status: answered.status,
        isError: result ? result.isError === true : true,
        text: result ? result.content.map((block) => block.text ?? "").join("") : (answered.reply?.error?.message ?? ""),
        streamed: answered.streamed,
        progressCount: answered.progressCount,
        errorCode: answered.reply?.error?.code ?? null,
        content: result ? result.content : null
      };
    }
    emit({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: toolUseId, is_error: outcome.isError, content: outcome.content ?? outcome.text }
        ]
      }
    });
    delete outcome.content;
    report.calls.push({ tool: call.tool, ...outcome });
  }

  const text = JSON.stringify(report);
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
}

let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  prompt += chunk;
});
process.stdin.on("end", () => {
  run(prompt).catch((err) => {
    console.error("stand-in failure: " + (err && err.stack ? err.stack : String(err)));
    process.exit(1);
  });
});
`;

interface StandInReport {
  args: string[];
  prompt: string;
  systemPrompt: string | null;
  mcpToolIdleTimeout: string | null;
  servers: Array<{
    name: string;
    type: string | null;
    url: string;
    authorization: string | null;
    protocolVersion: string | null;
    tools: string[];
  }>;
  calls: Array<{
    tool: string;
    status: number | null;
    isError: boolean;
    text: string;
    streamed: boolean;
    progressCount: number;
    errorCode: number | null;
  }>;
}

const standInRoot = fs.mkdtempSync(path.join(os.tmpdir(), "babel-mcp-cli-"));
const standInLog = path.join(standInRoot, "invocations.jsonl");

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
  // The idle limit of the CLI is asserted below, so one inherited from the environment is dropped.
  delete process.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT;
}

installStandInCli();
after(() => {
  fs.rmSync(standInRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Argument lists of the turns the stand-in CLI was started for. */
function standInTurns(): string[][] {
  if (!fs.existsSync(standInLog)) return [];
  return fs
    .readFileSync(standInLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[])
    .filter((args) => args.includes("--output-format"));
}

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

function cliPlan(calls: Array<{ tool: string; arguments?: Json }>): string {
  return JSON.stringify({ calls });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(20);
  }
}

function lastUserPrompt(body: ChatRequest): string {
  const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : [];
  const user = [...messages].reverse().find((m) => m.role === "user");
  return typeof user?.content === "string" ? user.content : "";
}

function offeredToolNames(body: ChatRequest): string[] {
  const tools = Array.isArray(body.tools) ? (body.tools as Array<{ function?: { name?: string } }>) : [];
  return tools.map((tool) => tool.function?.name ?? "");
}

/**
 * OpenAI-compatible chat completions endpoint. It answers a prompt with a short text, unless the
 * prompt selects another behaviour by a keyword: "hold-reply" keeps the answer back until the test
 * releases it and "fail-upstream" is answered with an HTTP error. A request that offers the
 * structured-result tool is answered with a call to it.
 */
async function startScriptedProvider() {
  const requests: ChatRequest[] = [];
  const held: Array<() => void> = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as ChatRequest;
      requests.push(body);
      const prompt = lastUserPrompt(body);
      if (prompt.includes("fail-upstream")) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "upstream exploded" } }));
        return;
      }

      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (chunk: unknown) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      const finish = () => {
        res.write("data: [DONE]\n\n");
        res.end();
      };
      if (offeredToolNames(body).includes("babel_submit_result")) {
        send({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_submit",
                    function: { name: "babel_submit_result", arguments: JSON.stringify({ answer: "ok", count: 3 }) }
                  }
                ]
              }
            }
          ]
        });
        return finish();
      }
      const answer = () => {
        if (res.destroyed) return;
        send({ choices: [{ delta: { content: `Scripted answer for: ${prompt}` } }] });
        finish();
      };
      if (prompt.includes("hold-reply")) held.push(answer);
      else answer();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    heldCount: () => held.length,
    releaseHeld: () => {
      for (const release of held.splice(0)) release();
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}

/** A client of the endpoint that takes its answers as plain JSON. */
function createMcpClient(port: number, token: string) {
  let nextId = 0;
  const post = async (message: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${token}`,
        ...headers
      },
      body: JSON.stringify(message)
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? (JSON.parse(text) as Json) : null };
  };
  const request = (method: string, params?: unknown, headers?: Record<string, string>) => {
    nextId += 1;
    return post({ jsonrpc: "2.0", id: nextId, method, ...(params === undefined ? {} : { params }) }, headers);
  };
  return {
    post,
    request,
    async listTools(): Promise<Json[]> {
      const res = await request("tools/list");
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body?.result.tools as Json[];
    },
    /** Calls a tool and returns its text, parsed when the text is a JSON document. */
    async call(name: string, args: Json = {}): Promise<{ isError: boolean; text: string; data: Json }> {
      const res = await request("tools/call", { name, arguments: args });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.ok(res.body?.result, `expected a tool result, got ${JSON.stringify(res.body)}`);
      const text = String(res.body.result.content[0].text);
      let data: Json = {};
      try {
        data = JSON.parse(text) as Json;
      } catch {
        data = {};
      }
      return { isError: res.body.result.isError === true, text, data };
    }
  };
}

/** A request with exactly the headers a test names, for what `fetch` would add or refuse to send. */
function rawRequest(
  port: number,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string }
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "POST",
        path: options.path ?? "/mcp",
        headers: options.headers
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      }
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

async function startContext(
  overrides: Parameters<typeof createBabelDaemon>[0] = {},
  options: { listen?: boolean } = {}
) {
  const provider = await startScriptedProvider();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "babel-mcp-"));
  const daemon = await createBabelDaemon({
    port: 0,
    babelHomeDir: home,
    sqlitePath: path.join(home, "babel.sqlite"),
    vaultKeyPath: path.join(home, "vault.key"),
    userModulesDir: path.join(home, "modules"),
    defaultWorkspaceDir: home,
    authToken: DAEMON_TOKEN,
    ...overrides
  });
  const registered = daemon.providers.upsert({
    name: "Scripted Provider",
    kind: "openai",
    baseUrl: provider.baseUrl,
    apiKey: "scripted-key",
    defaultModels: ["gpt-5", "scripted-model"]
  });
  const port = options.listen === false ? 0 : await daemon.listen();
  return {
    daemon,
    provider,
    home,
    port,
    modelId: `${registered.id}::scripted-model`,
    firstCatalogModelId: `${registered.id}::gpt-5`,
    client: createMcpClient(port, DAEMON_TOKEN),
    cleanup: async () => {
      provider.releaseHeld();
      await daemon.close();
      await provider.close();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}

type Context = Awaited<ReturnType<typeof startContext>>;

/** Runs one turn of a Claude CLI session and returns the report of the stand-in CLI. */
async function runCliTurn(
  ctx: Context,
  input: { sessionId: string; prompt: string; enableTools?: boolean; nodeId?: string; interactivePermissions?: boolean }
) {
  const events: Json[] = [];
  const { message } = await ctx.daemon.sessions.runSessionTurn({
    ...input,
    onEvent: (event) => events.push(event as unknown as Json)
  });
  return { report: JSON.parse(message.content) as StandInReport, message, events };
}

/** Starts a turn of a Claude CLI session and exposes its events while the stand-in CLI still runs. */
function startCliTurn(ctx: Context, input: { sessionId: string; prompt: string; interactivePermissions?: boolean }) {
  const events: Json[] = [];
  const done = ctx.daemon.sessions
    .runSessionTurn({ ...input, onEvent: (event) => events.push(event as unknown as Json) })
    .then(({ message }) => ({ report: JSON.parse(message.content) as StandInReport, message }));
  done.catch(() => {});
  return { events, done };
}

/** Waits for the permission request at position `index` among those a turn has announced. */
async function nextPermissionRequest(events: Json[], index: number): Promise<Json> {
  const find = () => events.filter((event) => event.type === "permission.request")[index];
  assert.equal(await waitFor(() => find() !== undefined), true, `expected permission request #${index + 1}`);
  return find();
}

/** Text of the tools offered to the model in the most recent request the provider received. */
function lastOfferedTools(ctx: Context): string[] {
  return offeredToolNames(ctx.provider.requests[ctx.provider.requests.length - 1] ?? {});
}

test("the daemon serves the endpoint behind its token and its origin policy", async () => {
  const ctx = await startContext();
  const { port, daemon } = ctx;
  const bearer = { authorization: `Bearer ${DAEMON_TOKEN}` };
  const json = { "content-type": "application/json", accept: "application/json" };
  const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
  try {
    const anonymous = await rawRequest(port, { headers: json, body: ping });
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.headers["www-authenticate"], 'Bearer realm="babel"');
    assert.equal((await rawRequest(port, { headers: { ...json, authorization: "Bearer wrong" }, body: ping })).status, 401);
    assert.equal((await rawRequest(port, { method: "GET" })).status, 401);

    const authorized = await rawRequest(port, { headers: { ...json, ...bearer }, body: ping });
    assert.equal(authorized.status, 200);
    assert.deepEqual(JSON.parse(authorized.body), { jsonrpc: "2.0", id: 1, result: {} });

    // Opaque and foreign origins are refused even with the token, as on the rest of the API.
    for (const origin of ["null", "file://", "https://example.com", "http://127.0.0.1.example.com"]) {
      const res = await rawRequest(port, { headers: { ...json, ...bearer, origin }, body: ping });
      assert.equal(res.status, 403, `origin ${JSON.stringify(origin)} must be rejected`);
      assert.deepEqual(JSON.parse(res.body), { error: "Forbidden cross-origin request." });
      assert.equal(res.headers["access-control-allow-origin"], undefined);
    }

    // A page served from loopback may use the endpoint and read the session header it answers with.
    const loopback = "http://localhost:6274";
    const preflight = await rawRequest(port, {
      method: "OPTIONS",
      headers: { origin: loopback, "access-control-request-method": "POST" }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers["access-control-allow-origin"], loopback);
    assert.match(String(preflight.headers["access-control-allow-headers"]), /mcp-protocol-version/);
    assert.match(String(preflight.headers["access-control-allow-headers"]), /mcp-session-id/);
    const initialize = await rawRequest(port, {
      headers: { ...json, ...bearer, origin: loopback },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-11-25" } })
    });
    assert.equal(initialize.status, 200);
    assert.equal(initialize.headers["access-control-allow-origin"], loopback);
    assert.equal(initialize.headers["access-control-expose-headers"], "mcp-session-id");
    assert.match(String(initialize.headers["mcp-session-id"]), /^[0-9a-f-]{36}$/);
    assert.deepEqual(JSON.parse(initialize.body).result.serverInfo, {
      name: "babel",
      title: "Babel",
      version: daemon.config.appVersion
    });
    assert.equal(
      (await rawRequest(port, { headers: { ...json, origin: loopback }, body: ping })).status,
      401,
      "a loopback origin still needs a token"
    );

    // Only POST is offered, and only on the endpoint itself.
    for (const method of ["GET", "DELETE"]) {
      const res = await rawRequest(port, { method, headers: { ...bearer, accept: "text/event-stream" } });
      assert.equal(res.status, 405, `${method} must be refused`);
      assert.equal(res.headers.allow, "POST");
    }
    assert.equal((await rawRequest(port, { path: "/mcp/messages", headers: json, body: ping })).status, 401);
    assert.equal((await rawRequest(port, { path: "/mcp/messages", headers: { ...json, ...bearer }, body: ping })).status, 404);

    // The token of a turn opens the endpoint and nothing else on the daemon.
    const bridge = daemon.turnBridges.open({
      sessionId: "sess_probe",
      workspaceDir: ctx.home,
      nodeId: "local",
      modelId: CLI_MODEL_ID,
      effort: "high",
      permissionMode: "auto",
      subagentDepth: 0,
      tools: [],
      onEvent: () => {},
      signal: new AbortController().signal
    });
    assert.ok(bridge);
    assert.equal(bridge.url, `http://127.0.0.1:${port}/mcp`);
    const turnBearer = { authorization: `Bearer ${bridge.token}` };
    assert.equal((await rawRequest(port, { headers: { ...json, ...turnBearer }, body: ping })).status, 200);
    assert.equal((await rawRequest(port, { method: "GET", path: "/api/sessions", headers: turnBearer })).status, 401);
    assert.equal((await rawRequest(port, { method: "GET", path: "/api/bootstrap", headers: turnBearer })).status, 401);
    assert.equal((await rawRequest(port, { method: "GET", path: "/api/sessions", headers: bearer })).status, 200);
    bridge.close();
    assert.equal((await rawRequest(port, { headers: { ...json, ...turnBearer }, body: ping })).status, 401);
  } finally {
    await ctx.cleanup();
  }
});

test("an external client sees the daemon tools and reads what Babel knows", async () => {
  const ctx = await startContext();
  const { client, daemon } = ctx;
  try {
    const tools = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name),
      DAEMON_TOOL_NAMES
    );
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, "object", `${tool.name} publishes an object schema`);
      assert.ok(String(tool.description).length > 20, `${tool.name} is described`);
    }
    assert.deepEqual(
      tools.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name),
      ["babel_session_get", "babel_sessions_list", "babel_library_search", "babel_library_get", "babel_research", "babel_nodes_list"]
    );
    assert.deepEqual(tools[0].inputSchema.required, ["prompt"]);
    assert.deepEqual(Object.keys(tools[0].inputSchema.properties), [
      "prompt",
      "model",
      "effort",
      "workspaceDir",
      "permissionMode",
      "sessionId",
      "outputSchema",
      "maxBudgetUsd",
      "maxBudgetTokens",
      "maxToolRounds",
      "background"
    ]);

    const found = await client.call("babel_library_search", { query: "spotlight" });
    assert.equal(found.isError, false);
    assert.match(found.text, /\[studio-spotlight-card\]/);
    const item = await client.call("babel_library_get", { id: "studio-spotlight-card" });
    assert.equal(item.isError, false);
    assert.match(item.text, /^Title: /);
    assert.equal((await client.call("babel_library_get", { id: "no-such-item" })).isError, true);

    const research = await client.call("babel_research", { query: "anything", sources: ["no-such-source"] });
    assert.deepEqual(research, {
      isError: false,
      text: "No results found across enabled knowledge sources.",
      data: {}
    });

    const node = daemon.nodeHub.registerNode({ name: "Build Box", endpoint: "ws://127.0.0.1:9", authToken: "node-secret" });
    const nodes = (await client.call("babel_nodes_list")).data.nodes as Json[];
    assert.deepEqual(
      nodes.map((entry) => [entry.id, entry.name, entry.isLocal, entry.status]),
      [
        ["local", nodes[0].name, true, nodes[0].status],
        [node.id, "Build Box", false, "offline"]
      ]
    );
    assert.equal(JSON.stringify(nodes).includes("node-secret"), false, "the credentials of a node are never listed");

    assert.deepEqual((await client.call("babel_sessions_list")).data, { sessions: [] });
    const missingArgument = await client.call("babel_session_get");
    assert.deepEqual([missingArgument.isError, missingArgument.text], [true, '"sessionId" is required.']);
    const missingSession = await client.call("babel_session_get", { sessionId: "sess_missing" });
    assert.deepEqual([missingSession.isError, missingSession.text], [true, "Session not found: sess_missing"]);

    // The workspace and shell tools of a session are not part of this endpoint.
    const outOfScope = await client.request("tools/call", { name: "babel_shell_exec", arguments: { command: "whoami" } });
    assert.equal(outOfScope.body?.error.message, "Unknown tool: babel_shell_exec");
  } finally {
    await ctx.cleanup();
  }
});

test("babel_run runs a turn to its end, continues a session and reports what went wrong", async () => {
  const ctx = await startContext();
  const { client, daemon, provider } = ctx;
  try {
    const run = await client.call("babel_run", { prompt: "Say hello", model: "scripted-model", effort: "low" });
    assert.equal(run.isError, false, run.text);
    assert.match(run.data.sessionId, /^sess_[0-9a-f]{12}$/);
    assert.equal(run.data.status, "completed");
    assert.equal(run.data.stopReason, "stop");
    assert.equal(run.data.text, "Scripted answer for: Say hello");
    assert.equal(run.data.structuredOutput, null);
    assert.equal(typeof run.data.usage.durationMs, "number");

    const stored = daemon.sessions.getSession(run.data.sessionId);
    assert.equal(stored?.modelId, ctx.modelId);
    assert.equal(stored?.effort, "low");
    assert.equal(stored?.permissionMode, "auto", "a new session runs at the ceiling of the endpoint");
    assert.equal(path.resolve(stored?.workspaceDir ?? ""), path.resolve(ctx.home));

    const state = (await client.call("babel_session_get", { sessionId: run.data.sessionId })).data;
    assert.equal(state.session.id, run.data.sessionId);
    assert.equal(state.session.modelId, ctx.modelId);
    assert.equal(state.active, false);
    assert.equal(state.status, "completed");
    assert.equal(state.lastMessage.role, "assistant");
    assert.equal(state.lastMessage.content, "Scripted answer for: Say hello");
    assert.equal(state.lastMessage.usage.stopReason, "stop");
    assert.equal(state.structuredOutput, null);

    // Continuing the session keeps its model and its history.
    const next = await client.call("babel_run", { prompt: "And again", sessionId: run.data.sessionId });
    assert.equal(next.data.sessionId, run.data.sessionId);
    assert.equal(next.data.text, "Scripted answer for: And again");
    assert.equal(daemon.sessions.listMessages(run.data.sessionId).length, 4);
    assert.equal(daemon.sessions.getSession(run.data.sessionId)?.modelId, ctx.modelId);
    const continued = provider.requests[provider.requests.length - 1].messages as Array<{ role: string; content: string }>;
    assert.ok(continued.some((message) => message.role === "assistant" && message.content === "Scripted answer for: Say hello"));

    const listed = (await client.call("babel_sessions_list")).data.sessions as Json[];
    assert.deepEqual(Object.keys(listed[0]), ["id", "title", "modelId", "workspaceDir", "active", "updatedAt"]);
    assert.deepEqual(
      listed.map((session) => [session.id, session.title, session.modelId, session.active]),
      [[run.data.sessionId, "Say hello", ctx.modelId, false]]
    );

    // Without a model the default of the daemon is used; a named directory becomes the workspace.
    const projectDir = path.join(ctx.home, "project-a");
    fs.mkdirSync(projectDir);
    const inProject = await client.call("babel_run", { prompt: "Work here", workspaceDir: projectDir });
    assert.equal(inProject.isError, false, inProject.text);
    const projectSession = daemon.sessions.getSession(inProject.data.sessionId);
    assert.equal(path.resolve(projectSession?.workspaceDir ?? ""), path.resolve(projectDir));
    assert.equal(projectSession?.modelId, ctx.firstCatalogModelId);
    assert.equal((await client.call("babel_sessions_list", { limit: 1 })).data.sessions.length, 1);

    // An output schema makes the turn return a value that satisfies it.
    const structured = await client.call("babel_run", {
      prompt: "Answer in the requested shape",
      model: "scripted-model",
      outputSchema: {
        type: "object",
        properties: { answer: { type: "string" }, count: { type: "integer" } },
        required: ["answer", "count"],
        additionalProperties: false
      }
    });
    assert.equal(structured.isError, false, structured.text);
    assert.equal(structured.data.stopReason, "structured_output");
    assert.deepEqual(structured.data.structuredOutput, { answer: "ok", count: 3 });
    const structuredState = (await client.call("babel_session_get", { sessionId: structured.data.sessionId })).data;
    assert.deepEqual(structuredState.structuredOutput, { answer: "ok", count: 3 });

    // A turn the provider fails keeps its session, which then reports the failure.
    const failed = await client.call("babel_run", { prompt: "fail-upstream please", model: "scripted-model" });
    assert.equal(failed.isError, true);
    assert.equal(failed.data.status, "failed");
    assert.match(failed.data.error, /Provider HTTP 500: upstream exploded/);
    const failedState = (await client.call("babel_session_get", { sessionId: failed.data.sessionId })).data;
    assert.equal(failedState.status, "failed");
    assert.match(failedState.error, /upstream exploded/);
    assert.equal(failedState.active, false);
    assert.equal(failedState.lastMessage.role, "user");

    // Requests that cannot be run are refused and leave no session behind.
    const sessionCount = daemon.sessions.listSessions({ limit: 500 }).length;
    const refusals: Array<[Json, RegExp]> = [
      [{}, /^"prompt" is required\.$/],
      [{ prompt: "   " }, /^"prompt" must be a non-empty string\.$/],
      [{ prompt: "x", effort: "extreme" }, /^"effort" must be one of: low, medium, high, xhigh, max\.$/],
      [{ prompt: "x", permissionMode: "root" }, /^"permissionMode" must be one of: review, ask, auto, full\.$/],
      [{ prompt: "x", background: "yes" }, /^"background" must be true or false\.$/],
      [{ prompt: "x", maxToolRounds: 0 }, /^"maxToolRounds" must be a positive whole number\.$/],
      [{ prompt: "x", model: "no-such-model-anywhere" }, /^No configured model matches "no-such-model-anywhere"\.$/],
      [{ prompt: "x", sessionId: "sess_missing" }, /^Session not found: sess_missing$/],
      [{ prompt: "x", workspaceDir: "relative/dir" }, /^"workspaceDir" must be an absolute path/],
      [{ prompt: "x", workspaceDir: path.join(ctx.home, "missing-dir") }, /^"workspaceDir" is not an existing directory: /],
      [{ prompt: "x", sessionId: run.data.sessionId, workspaceDir: projectDir }, /Omit workspaceDir to continue it/],
      [{ prompt: "x", outputSchema: { type: "array" } }, /must declare "type": "object" at its root/]
    ];
    for (const [args, expected] of refusals) {
      const refused = await client.call("babel_run", args);
      assert.equal(refused.isError, true, JSON.stringify(args));
      assert.match(refused.text, expected);
    }
    // A guardrail the model cannot enforce is refused by the turn itself, before anything is stored.
    for (const background of [false, true]) {
      const refused = await client.call("babel_run", { prompt: "x", model: "scripted-model", maxBudgetUsd: 1, background });
      assert.equal(refused.isError, true);
      assert.equal(refused.data.status, "failed");
      assert.equal("sessionId" in refused.data, false, "the session created for the refused turn is removed again");
      assert.match(refused.data.error, /^USD spend caps require a runtime that reports USD cost/);
    }
    assert.equal(daemon.sessions.listSessions({ limit: 500 }).length, sessionCount);
  } finally {
    await ctx.cleanup();
  }
});

test("a background run returns at once, is followed through babel_session_get, and runs are capped", async () => {
  const ctx = await startContext();
  const { client, daemon, provider } = ctx;
  try {
    const started = await client.call("babel_run", {
      prompt: "hold-reply for a long task",
      model: "scripted-model",
      background: true
    });
    assert.equal(started.isError, false, started.text);
    assert.deepEqual(Object.keys(started.data), ["sessionId", "status"]);
    assert.equal(started.data.status, "running");
    const sessionId = started.data.sessionId as string;

    assert.equal(await waitFor(() => provider.heldCount() === 1), true, "the turn reached the provider");
    const running = (await client.call("babel_session_get", { sessionId })).data;
    assert.equal(running.status, "running");
    assert.equal(running.active, true);
    assert.equal(running.lastMessage.role, "user");
    assert.equal(running.structuredOutput, null);
    assert.equal((await client.call("babel_sessions_list")).data.sessions[0].active, true);

    const busy = await client.call("babel_run", { prompt: "one more", sessionId });
    assert.equal(busy.isError, true);
    assert.match(busy.text, /already has an active turn/);

    provider.releaseHeld();
    let finished: Json = {};
    assert.equal(
      await waitFor(async () => {
        finished = (await client.call("babel_session_get", { sessionId })).data;
        return finished.status !== "running";
      }),
      true
    );
    assert.equal(finished.status, "completed");
    assert.equal(finished.active, false);
    assert.equal(finished.lastMessage.role, "assistant");
    assert.equal(finished.lastMessage.content, "Scripted answer for: hold-reply for a long task");

    // The slots are shared by runs and swarms; a call beyond the limit starts nothing.
    const background: string[] = [];
    for (let index = 0; index < MAX_EXTERNAL_MCP_RUNS; index += 1) {
      const run = await client.call("babel_run", {
        prompt: `hold-reply slot ${index}`,
        model: "scripted-model",
        background: true
      });
      assert.equal(run.data.status, "running", run.text);
      background.push(run.data.sessionId as string);
    }
    assert.equal(await waitFor(() => provider.heldCount() === MAX_EXTERNAL_MCP_RUNS), true);
    const sessionCount = daemon.sessions.listSessions({ limit: 500 }).length;

    const overLimit = await client.call("babel_run", { prompt: "one too many", model: "scripted-model" });
    assert.equal(overLimit.isError, true);
    assert.match(overLimit.text, new RegExp(`already working on ${MAX_EXTERNAL_MCP_RUNS} runs .* the limit \\(${MAX_EXTERNAL_MCP_RUNS}\\)\\. Nothing was started\\.`));
    const swarmOverLimit = await client.call("babel_swarm", {
      goal: "one too many",
      workers: [{ role: "Worker", prompt: "anything", model: "scripted-model" }]
    });
    assert.equal(swarmOverLimit.isError, true);
    assert.match(swarmOverLimit.text, /Nothing was started\./);
    assert.equal(daemon.sessions.listSessions({ limit: 500 }).length, sessionCount);
    assert.equal((await client.call("babel_sessions_list")).data.sessions.filter((s: Json) => s.active).length, MAX_EXTERNAL_MCP_RUNS);

    provider.releaseHeld();
    assert.equal(await waitFor(() => daemon.sessions.getActiveSessionIds().length === 0), true);
    for (const id of background) {
      assert.equal((await client.call("babel_session_get", { sessionId: id })).data.status, "completed");
    }
    const afterRelease = await client.call("babel_run", { prompt: "room again", model: "scripted-model" });
    assert.equal(afterRelease.data.status, "completed", afterRelease.text);
  } finally {
    await ctx.cleanup();
  }
});

test("a blocking run ends with the request that started it, a background run does not", async () => {
  const ctx = await startContext();
  const { daemon, provider, port } = ctx;
  try {
    const controller = new AbortController();
    const abandoned = fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${DAEMON_TOKEN}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "babel_run", arguments: { prompt: "hold-reply until dropped", model: "scripted-model" } }
      })
    });
    abandoned.catch(() => {});
    assert.equal(await waitFor(() => provider.heldCount() === 1), true);
    const [sessionId] = daemon.sessions.getActiveSessionIds();
    assert.ok(sessionId);

    controller.abort();
    assert.equal(
      await waitFor(() => daemon.sessions.getActiveSessionIds().length === 0),
      true,
      "the turn is aborted when its client goes away"
    );
    const state = (await ctx.client.call("babel_session_get", { sessionId })).data;
    assert.equal(state.status, "failed");
    assert.match(state.error, /aborted/i);

    const detached = await ctx.client.call("babel_run", {
      prompt: "hold-reply in the background",
      model: "scripted-model",
      background: true
    });
    assert.equal(await waitFor(() => provider.heldCount() === 2), true);
    await sleep(100);
    assert.deepEqual(daemon.sessions.getActiveSessionIds(), [detached.data.sessionId], "nothing ties the run to a request");
  } finally {
    await ctx.cleanup();
  }
});

test("the permission mode an external client asks for is capped by the ceiling of the daemon", async () => {
  const open = await startContext();
  try {
    const { client, daemon } = open;
    assert.equal(daemon.config.mcpMaxPermissionMode, "auto");

    const full = await client.call("babel_run", { prompt: "as much as possible", model: "scripted-model", permissionMode: "full" });
    assert.equal(daemon.sessions.getSession(full.data.sessionId)?.permissionMode, "auto");
    assert.ok(lastOfferedTools(open).includes("babel_shell_exec"));

    const review = await client.call("babel_run", { prompt: "only look", model: "scripted-model", permissionMode: "review" });
    assert.equal(daemon.sessions.getSession(review.data.sessionId)?.permissionMode, "review", "a mode below the ceiling is kept");
    const reviewTools = lastOfferedTools(open);
    assert.ok(reviewTools.includes("babel_fs_read"));
    for (const name of ["babel_fs_edit", "babel_fs_write", "babel_shell_exec", "babel_remote_spawn"]) {
      assert.equal(reviewTools.includes(name), false, `${name} is not offered in review mode`);
    }
  } finally {
    await open.cleanup();
  }

  const restricted = await startContext({ mcpMaxPermissionMode: "review" });
  try {
    const { client, daemon } = restricted;
    const tools = await client.listTools();
    assert.match(tools[0].inputSchema.properties.permissionMode.description, /ceiling of this endpoint \("review"\)/);

    for (const permissionMode of ["full", "auto", "ask", undefined]) {
      const run = await client.call("babel_run", { prompt: `mode ${permissionMode}`, model: "scripted-model", permissionMode });
      assert.equal(run.isError, false, run.text);
      assert.equal(daemon.sessions.getSession(run.data.sessionId)?.permissionMode, "review");
      assert.equal(lastOfferedTools(restricted).includes("babel_shell_exec"), false);
    }

    // A session that was given more elsewhere is lowered for the turn an external client runs.
    const privileged = daemon.sessions.createSession({ workspaceDir: restricted.home, modelId: restricted.modelId, permissionMode: "full" });
    const continued = await client.call("babel_run", { prompt: "continue", sessionId: privileged.id });
    assert.equal(continued.isError, false, continued.text);
    assert.equal(lastOfferedTools(restricted).includes("babel_shell_exec"), false);
    assert.equal(daemon.sessions.getSession(privileged.id)?.permissionMode, "review");

    const swarm = await client.call("babel_swarm", {
      goal: "check the ceiling",
      permissionMode: "full",
      synthesize: false,
      workers: [{ role: "Worker", prompt: "try everything", model: "scripted-model", permissionMode: "full" }]
    });
    assert.equal(swarm.isError, false, swarm.text);
    assert.equal(daemon.sessions.getSession(swarm.data.workers[0].sessionId)?.permissionMode, "review");
    assert.equal(lastOfferedTools(restricted).includes("babel_shell_exec"), false);
  } finally {
    await restricted.cleanup();
  }
});

test("the ceiling of the endpoint is read from the daemon configuration", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "babel-mcp-config-"));
  const previous = process.env[MCP_MAX_PERMISSION_MODE_ENV];
  const load = (overrides: Parameters<typeof loadDaemonConfig>[0] = {}) =>
    loadDaemonConfig({ babelHomeDir: home, authToken: "config-test-token", ...overrides }).mcpMaxPermissionMode;
  try {
    assert.equal(MCP_MAX_PERMISSION_MODE_ENV, "BABEL_MCP_MAX_PERMISSION_MODE");
    delete process.env[MCP_MAX_PERMISSION_MODE_ENV];
    assert.equal(load(), "auto");
    process.env[MCP_MAX_PERMISSION_MODE_ENV] = "   ";
    assert.equal(load(), "auto");
    process.env[MCP_MAX_PERMISSION_MODE_ENV] = " Full ";
    assert.equal(load(), "full");
    assert.equal(load({ mcpMaxPermissionMode: "ask" }), "ask", "an explicit setting wins over the environment");

    // A ceiling that cannot be read stops the daemon instead of silently becoming the default.
    process.env[MCP_MAX_PERMISSION_MODE_ENV] = "everything";
    assert.throws(load, /^Error: Invalid BABEL_MCP_MAX_PERMISSION_MODE "everything": expected one of review, ask, auto, full\.$/);
  } finally {
    if (previous === undefined) delete process.env[MCP_MAX_PERMISSION_MODE_ENV];
    else process.env[MCP_MAX_PERMISSION_MODE_ENV] = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("babel_swarm runs its workers, merges their results and validates its input", async () => {
  const ctx = await startContext();
  const { client, daemon, provider } = ctx;
  try {
    const swarm = await client.call("babel_swarm", {
      goal: "Compare two approaches",
      coordinatorModel: "scripted-model",
      workers: [
        { role: "Alpha", prompt: "Describe approach A", model: "scripted-model" },
        { role: "Beta", prompt: "Describe approach B" }
      ]
    });
    assert.equal(swarm.isError, false, swarm.text);
    assert.equal(swarm.data.ok, true);
    assert.equal(swarm.data.goal, "Compare two approaches");
    assert.deepEqual(
      swarm.data.workers.map((worker: Json) => [worker.role, worker.ok, worker.modelId]),
      [
        ["Alpha", true, ctx.modelId],
        ["Beta", true, ctx.modelId]
      ]
    );
    assert.match(swarm.data.workers[0].text, /^Scripted answer for: .*Describe approach A$/s);
    assert.match(swarm.data.workers[1].text, /Describe approach B$/);
    assert.match(swarm.data.synthesis, /^Scripted answer for: Synthesize the worker outputs/);
    assert.equal(swarm.data.synthesisError, null);

    // The full conversation of a worker stays readable through the session tools.
    const workerSession = daemon.sessions.getSession(swarm.data.workers[0].sessionId);
    assert.equal(workerSession?.sessionKind, "subagent");
    const workerState = (await client.call("babel_session_get", { sessionId: swarm.data.workers[0].sessionId })).data;
    assert.equal(workerState.lastMessage.content, swarm.data.workers[0].text);
    assert.equal(daemon.sessions.getSession(swarm.data.coordinatorSessionId)?.sessionKind, "swarm");

    const staged = await client.call("babel_swarm", {
      goal: "Build in stages",
      staged: true,
      synthesize: false,
      workers: [
        { role: "Architect", prompt: "Plan it", model: "scripted-model" },
        { role: "Implementer", prompt: "Build it", model: "scripted-model" }
      ]
    });
    assert.equal(staged.data.ok, true, staged.text);
    assert.equal(staged.data.synthesis, null);
    assert.equal(staged.data.coordinatorSessionId, null);
    assert.match(lastUserPrompt(provider.requests[provider.requests.length - 1]), /Build it\n\nPrior stage context:\n[\s\S]*Plan it/);

    const requestCount = provider.requests.length;
    const refusals: Array<[Json, RegExp]> = [
      [{ workers: [{ role: "A", prompt: "x" }] }, /^"goal" is required\.$/],
      [{ goal: "g" }, /^"workers" must be a non-empty array\.$/],
      [{ goal: "g", workers: [] }, /^"workers" must be a non-empty array\.$/],
      [{ goal: "g", workers: ["Alpha"] }, /^workers\[0\] must be an object\.$/],
      [{ goal: "g", workers: [{ role: "A", prompt: "x" }, { role: "B" }] }, /^workers\[1\]: "prompt" is required\.$/],
      [{ goal: "g", workers: [{ role: "A", prompt: "x", effort: "extreme" }] }, /^workers\[0\]: "effort" must be one of/],
      [{ goal: "g", workers: [{ role: "A", prompt: "x" }], workspaceDir: "relative" }, /^"workspaceDir" must be an absolute path/],
      [
        { goal: "g", workers: [{ role: "A", prompt: "x" }], coordinatorModel: "no-such-model-anywhere" },
        /^No configured model matches "no-such-model-anywhere"\.$/
      ],
      [
        { goal: "g", workers: Array.from({ length: 21 }, (_, index) => ({ role: `W${index}`, prompt: "x" })) },
        /^A parallel swarm accepts at most 20 workers per call \(received 21\)\. No worker was started\.$/
      ]
    ];
    for (const [args, expected] of refusals) {
      const refused = await client.call("babel_swarm", args);
      assert.equal(refused.isError, true, JSON.stringify(args));
      assert.match(refused.text, expected);
    }
    assert.equal(provider.requests.length, requestCount, "a refused swarm reaches no model");
  } finally {
    await ctx.cleanup();
  }
});

test("a Claude CLI turn reaches Babel's own tools over its bridge, and only those", { skip: shimUnsupported }, async () => {
  const ctx = await startContext();
  const { daemon, port } = ctx;
  try {
    const node = daemon.nodeHub.registerNode({ name: "Build Box", endpoint: "ws://127.0.0.1:9", authToken: "node-secret" });
    daemon.learning.upsertPlaybook({ title: "Bridge rule", rule: "Mention the marker PLAYBOOK-MARKER-7." });
    daemon.learning.upsertToolNote({ toolName: "babel_library_search", note: "Search with two keywords." });
    daemon.learning.upsertToolNote({ toolName: "babel_fs_read", note: "Read whole files." });

    const session = daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: CLI_MODEL_ID, permissionMode: "auto" });
    const { report, message, events } = await runCliTurn(ctx, {
      sessionId: session.id,
      prompt: cliPlan([
        { tool: "babel_library_search", arguments: { query: "spotlight" } },
        { tool: "babel_library_get", arguments: { id: "studio-spotlight-card" } },
        { tool: "babel_fs_read", arguments: { path: "package.json" } },
        { tool: "babel_run", arguments: { prompt: "escape the turn" } }
      ])
    });

    // The CLI was handed one MCP server, by file, with a token of its own.
    assert.equal(report.servers.length, 1);
    const [server] = report.servers;
    assert.equal(server.name, "babel");
    assert.equal(server.type, "http");
    assert.equal(server.url, `http://127.0.0.1:${port}/mcp`);
    assert.equal(server.protocolVersion, "2025-11-25");
    assert.match(server.authorization ?? "", /^Bearer [A-Za-z0-9_-]{43}$/);
    const bridgeToken = (server.authorization ?? "").slice("Bearer ".length);
    assert.notEqual(bridgeToken, DAEMON_TOKEN);

    const { args } = report;
    assert.equal(args.includes("--strict-mcp-config"), true);
    assert.equal(flagValue(args, "--allowedTools"), "mcp__babel");
    assert.equal(flagValue(args, "--permission-mode"), "acceptEdits");
    assert.equal(report.mcpToolIdleTimeout, "0");
    assert.equal(args.join(" ").includes(bridgeToken), false, "the token is never on the command line");
    assert.equal(args.includes("--append-system-prompt"), false);
    for (const flag of ["--mcp-config", "--append-system-prompt-file"]) {
      const file = flagValue(args, flag);
      assert.ok(file, `${flag} names a file`);
      assert.equal(fs.existsSync(file), false, `the file of ${flag} is removed when the turn ends`);
    }

    // Babel's own tools, in the mode of the session; the workspace stays with the CLI's own tools.
    assert.deepEqual(server.tools.slice(0, BRIDGE_TOOL_NAMES.length), BRIDGE_TOOL_NAMES);
    assert.deepEqual(
      server.tools.slice(BRIDGE_TOOL_NAMES.length),
      daemon.moduleHost.getTools().map((tool: { name: string }) => tool.name),
      "the tools of the enabled modules follow"
    );
    for (const name of server.tools) {
      assert.equal(name.startsWith("babel_fs_") || name === "babel_shell_exec", false, `${name} must not be bridged`);
      assert.equal(DAEMON_TOOL_NAMES.includes(name) && !BRIDGE_TOOL_NAMES.includes(name), false, `${name} belongs to external clients`);
    }

    const [search, get, workspaceTool, daemonTool] = report.calls;
    assert.deepEqual([search.status, search.isError, search.streamed], [200, false, true]);
    assert.match(search.text, /\[studio-spotlight-card\]/);
    assert.equal(get.isError, false);
    assert.match(get.text, /^Title: /);
    assert.deepEqual([workspaceTool.errorCode, workspaceTool.text], [-32602, "Unknown tool: babel_fs_read"]);
    assert.deepEqual([daemonTool.errorCode, daemonTool.text], [-32602, "Unknown tool: babel_run"]);

    // The CLI stream is the only source of tool events: a bridged call is reported exactly once.
    assert.deepEqual(
      events.filter((event) => event.type === "tool.start").map((event) => [event.callId, event.name]),
      [
        ["toolu_stand_in_1", "mcp__babel__babel_library_search"],
        ["toolu_stand_in_2", "mcp__babel__babel_library_get"],
        ["toolu_stand_in_3", "mcp__babel__babel_fs_read"],
        ["toolu_stand_in_4", "mcp__babel__babel_run"]
      ]
    );
    assert.deepEqual(
      events.filter((event) => event.type === "tool.end").map((event) => event.ok),
      [true, true, false, false]
    );
    assert.deepEqual(
      message.toolCalls.map((call) => [call.name, call.ok]),
      [
        ["mcp__babel__babel_library_search", true],
        ["mcp__babel__babel_library_get", true],
        ["mcp__babel__babel_fs_read", false],
        ["mcp__babel__babel_run", false]
      ]
    );
    // A call pattern is learned under the name Babel knows the tool by.
    assert.deepEqual(
      daemon.learning.listToolNotes("babel_library_get").map((note: { exampleInput: string | null }) => note.exampleInput),
      ['{"id":"studio-spotlight-card"}']
    );
    assert.deepEqual(daemon.learning.listToolNotes("mcp__babel__babel_library_get"), []);

    // The system prompt arrives by file and names every Babel tool the way the CLI calls it.
    const prompt = report.systemPrompt ?? "";
    assert.match(prompt, /^You are Babel, /);
    assert.ok(
      prompt.includes(
        '[Babel Tools]\nBabel\'s own tools are available to you as MCP tools of the server "babel". Call them by these exact names:\n' +
          server.tools.map((name) => `- mcp__babel__${name}`).join("\n") +
          "\nKeep using your built-in tools for the files, searches and commands of the workspace."
      ),
      prompt
    );
    assert.ok(
      prompt.includes(
        "[Connected Babel Nodes]\n" +
          "Remote machines paired with this Babel instance. Their live connection state is not listed here: a node connects when it is used, and a call to a node that cannot be reached fails with that reason.\n" +
          `- ${node.id} (Build Box): workspace=default`
      ),
      prompt
    );
    assert.equal(/status=/.test(prompt), false, "the connection state of a node is not written into the prompt");
    assert.ok(prompt.includes("[Babel Living Library]\n"), prompt);
    assert.ok(
      prompt.includes("call `mcp__babel__babel_library_search` first and reuse matching curated components via `mcp__babel__babel_library_get`"),
      prompt
    );
    assert.ok(prompt.includes("[Babel Learned Playbooks]\n- (global) Bridge rule: Mention the marker PLAYBOOK-MARKER-7."), prompt);
    assert.ok(
      prompt.includes("[Babel Learned Tool Usage Notes]\n- mcp__babel__babel_library_search: Search with two keywords."),
      prompt
    );
    assert.ok(
      prompt.includes("[Multi-Agent Delegation]\nYou can delegate independent coding, research, or review sub-tasks via `mcp__babel__babel_spawn_agent` or `mcp__babel__babel_spawn_parallel`"),
      prompt
    );
    assert.equal(prompt.includes("Read whole files."), false, "a note for a tool the turn cannot call is left out");
    assert.equal(prompt.includes("[Active Remote Execution Target]"), false);
    assert.deepEqual(
      prompt.match(/(?<!mcp__babel__)babel_(library|research|browser|terminal|remote|spawn|fs|shell)[a-z_]*/g),
      null,
      "no Babel tool is named without its MCP prefix"
    );

    // The token died with the turn.
    assert.equal(daemon.turnBridges.size, 0);
    const afterTurn = createMcpClient(port, bridgeToken);
    assert.equal((await afterTurn.request("tools/list")).status, 401);
    assert.equal((await afterTurn.request("tools/call", { name: "babel_library_search", arguments: { query: "x" } })).status, 401);
  } finally {
    await ctx.cleanup();
  }
});

test("review mode narrows the bridge; a turn without tools or without an endpoint gets none", { skip: shimUnsupported }, async () => {
  const ctx = await startContext();
  const { daemon } = ctx;
  try {
    daemon.nodeHub.registerNode({ name: "Build Box", endpoint: "ws://127.0.0.1:9", authToken: "node-secret" });
    daemon.learning.upsertPlaybook({ title: "Bridge rule", rule: "Mention the marker PLAYBOOK-MARKER-7." });
    daemon.learning.upsertToolNote({ toolName: "babel_library_search", note: "Search with two keywords." });

    const reviewSession = daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: CLI_MODEL_ID, permissionMode: "review" });
    const review = (await runCliTurn(ctx, { sessionId: reviewSession.id, prompt: "look around" })).report;
    assert.equal(review.servers.length, 1);
    assert.deepEqual(
      review.servers[0].tools.slice(0, BRIDGE_TOOL_NAMES.length - 1),
      BRIDGE_TOOL_NAMES.filter((name) => name !== "babel_remote_spawn"),
      "a review turn cannot run commands on a remote node"
    );
    assert.equal(flagValue(review.args, "--permission-mode"), "dontAsk");
    assert.equal(flagValue(review.args, "--disallowedTools"), "Edit,Write,NotebookEdit,Bash,PowerShell");
    assert.equal(flagValue(review.args, "--allowedTools"), "mcp__babel");
    assert.equal((review.systemPrompt ?? "").includes("mcp__babel__babel_remote_spawn"), false);

    // Without tools the CLI is started with an empty, strict MCP configuration.
    const plainSession = daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: CLI_MODEL_ID, permissionMode: "auto" });
    const plain = (await runCliTurn(ctx, { sessionId: plainSession.id, prompt: "just talk", enableTools: false })).report;
    assert.deepEqual(plain.servers, []);
    assert.equal(plain.args.includes("--strict-mcp-config"), true);
    assert.ok(flagValue(plain.args, "--mcp-config"));
    assert.equal(plain.args.includes("--allowedTools"), false);
    assert.equal(plain.mcpToolIdleTimeout, null);
    const plainPrompt = plain.systemPrompt ?? "";
    assert.ok(plainPrompt.includes("[Babel Learned Playbooks]\n- (global) Bridge rule: Mention the marker PLAYBOOK-MARKER-7."), plainPrompt);
    for (const section of [
      "[Babel Tools]",
      "[Connected Babel Nodes]",
      "[Babel Living Library]",
      "[Babel Learned Tool Usage Notes]",
      "[Multi-Agent Delegation]",
      "babel_"
    ]) {
      assert.equal(plainPrompt.includes(section), false, `${section} must not be promised to a turn without tools`);
    }
    assert.equal(daemon.turnBridges.size, 0);
  } finally {
    await ctx.cleanup();
  }

  // A daemon that is not listening has no endpoint a CLI could connect to.
  const offline = await startContext({}, { listen: false });
  try {
    offline.daemon.learning.upsertPlaybook({ title: "Bridge rule", rule: "Mention the marker PLAYBOOK-MARKER-7." });
    const session = offline.daemon.sessions.createSession({ workspaceDir: offline.home, modelId: CLI_MODEL_ID, permissionMode: "auto" });
    const { report } = await runCliTurn(offline, { sessionId: session.id, prompt: "anyone there" });
    assert.deepEqual(report.servers, []);
    assert.equal(report.args.includes("--strict-mcp-config"), true);
    assert.equal(report.args.includes("--allowedTools"), false);
    assert.equal((report.systemPrompt ?? "").includes("[Babel Tools]"), false);
    assert.ok((report.systemPrompt ?? "").includes("PLAYBOOK-MARKER-7"));
  } finally {
    await offline.cleanup();
  }
});

test("a Claude CLI model is refused for a remote node before anything is stored", { skip: shimUnsupported }, async () => {
  const ctx = await startContext();
  const { daemon, provider } = ctx;
  try {
    const node = daemon.nodeHub.registerNode({ name: "Build Box", endpoint: "ws://127.0.0.1:9", authToken: "node-secret" });
    const expected = new RegExp(
      `^Error: Claude CLI models run on this machine and cannot work on the remote Babel Node "${node.id}"\\. ` +
        "To work on that node directly, select a model served over an HTTP API\\. " +
        "To keep a Claude CLI model, run the session on the local node and delegate commands to the remote node with the babel_remote_spawn tool\\.$"
    );
    const turnsBefore = standInTurns().length;

    const remoteSession = daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: CLI_MODEL_ID, nodeId: node.id });
    await assert.rejects(runCliTurn(ctx, { sessionId: remoteSession.id, prompt: "work over there" }), expected);
    assert.deepEqual(daemon.sessions.listMessages(remoteSession.id), []);

    const localSession = daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: CLI_MODEL_ID, permissionMode: "auto" });
    await assert.rejects(runCliTurn(ctx, { sessionId: localSession.id, prompt: "work over there", nodeId: node.id }), expected);
    assert.deepEqual(daemon.sessions.listMessages(localSession.id), []);
    assert.equal(daemon.sessions.getSession(localSession.id)?.nodeId, "local", "the session is left as it was");
    assert.equal(daemon.sessions.getSession(localSession.id)?.title, "New conversation");

    assert.deepEqual(daemon.sessions.getActiveSessionIds(), []);
    assert.equal(daemon.turnBridges.size, 0);
    assert.equal(standInTurns().length, turnsBefore, "the CLI is never started");

    // The same session works once it runs on the local node.
    const { report } = await runCliTurn(ctx, { sessionId: localSession.id, prompt: "work here" });
    assert.equal(report.servers.length, 1);
    assert.ok(report.servers[0].tools.includes("babel_remote_spawn"));

    // An automation on a gateway model that runs through the CLI reports the same reason.
    const gateway = daemon.providers.upsert({
      name: "Gateway",
      kind: "custom-gateway",
      baseUrl: provider.baseUrl,
      apiKey: "gateway-key",
      defaultModels: ["Claude Code API/stand-in"]
    });
    const automation = {
      prompt: cliPlan([{ tool: "babel_library_search", arguments: { query: "spotlight" } }]),
      workspaceDir: ctx.home,
      modelId: `${gateway.id}::Claude Code API/stand-in`,
      effort: "high" as const,
      permissionMode: "auto" as const,
      libraryPackIds: [],
      knowledgeSourceIds: []
    };
    const refused = await daemon.sessions.runAutomationHeadless({ ...automation, nodeId: node.id });
    assert.equal(refused.ok, false);
    assert.equal(refused.outputText, "");
    assert.match(`Error: ${refused.errorText}`, expected);

    // On the local node the automation gets a bridge of its own, closed when it ends.
    const local = await daemon.sessions.runAutomationHeadless({ ...automation, nodeId: "local" });
    assert.equal(local.ok, true, local.errorText);
    const automationReport = JSON.parse(local.outputText) as StandInReport;
    assert.deepEqual(automationReport.servers[0].tools.slice(0, BRIDGE_TOOL_NAMES.length), BRIDGE_TOOL_NAMES);
    assert.match(automationReport.calls[0].text, /\[studio-spotlight-card\]/);
    assert.ok((automationReport.systemPrompt ?? "").includes("[Babel Tools]"));
    assert.equal(daemon.turnBridges.size, 0);
  } finally {
    await ctx.cleanup();
  }
});

test("a subagent started over the bridge reports to its turn and is aborted with it", { skip: shimUnsupported }, async () => {
  const ctx = await startContext();
  const { daemon, provider } = ctx;
  try {
    const session = daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: CLI_MODEL_ID, permissionMode: "auto" });
    const { report, events } = await runCliTurn(ctx, {
      sessionId: session.id,
      prompt: cliPlan([
        {
          tool: "babel_spawn_agent",
          arguments: { role: "Researcher", prompt: "Summarize the repository", model: "scripted-model", permissionMode: "full" }
        }
      ])
    });

    const [spawned] = report.calls;
    assert.equal(spawned.isError, false, spawned.text);
    assert.match(spawned.text, /^Subagent: Researcher \(.*::scripted-model\)\nSession: sess_[0-9a-f]{12}\nStatus: completed/);
    assert.match(spawned.text, /Scripted answer for: [\s\S]*Summarize the repository$/);

    const child = daemon.sessions
      .listSessions({ includeChildren: true, limit: 50 })
      .find((candidate) => candidate.parentSessionId === session.id);
    assert.ok(child, "the subagent is a child of the session that spawned it");
    assert.equal(child.sessionKind, "subagent");
    assert.equal(child.modelId, ctx.modelId);
    assert.equal(child.permissionMode, "auto", "a subagent never gets more than the turn that spawned it");

    // What the subagent does reaches the events of the turn, although the CLI made the call.
    const progress = events.filter((event) => event.type === "subagent.progress");
    assert.equal(progress[0].status, "running");
    assert.equal(progress[progress.length - 1].status, "done");
    assert.ok(progress.every((event) => event.nodeName === `Researcher · ${ctx.modelId}`));
    assert.deepEqual(
      events.filter((event) => event.type === "tool.start").map((event) => event.name),
      ["mcp__babel__babel_spawn_agent"],
      "the tools of the subagent are not reported as tools of the turn"
    );

    // A subagent that runs through the Claude CLI itself gets a bridge and a token of its own.
    const nested = await runCliTurn(ctx, {
      sessionId: session.id,
      prompt: cliPlan([{ tool: "babel_spawn_agent", arguments: { role: "Nested", prompt: "Report how you were started" } }])
    });
    const nestedText = nested.report.calls[0].text;
    assert.match(nestedText, /^Subagent: Nested \(cli-claude::stand-in-model\)\nSession: sess_[0-9a-f]{12}\nStatus: completed/);
    const nestedReport = JSON.parse(nestedText.slice(nestedText.indexOf("\n\n") + 2)) as StandInReport;
    assert.match(nestedReport.prompt, /^You are acting as a specialized Babel subagent with role: "Nested"\./);
    assert.match(nestedReport.servers[0].authorization ?? "", /^Bearer [A-Za-z0-9_-]{43}$/);
    assert.notEqual(nestedReport.servers[0].authorization, nested.report.servers[0].authorization);
    assert.deepEqual(nestedReport.servers[0].tools.slice(0, BRIDGE_TOOL_NAMES.length), BRIDGE_TOOL_NAMES);
    assert.equal(daemon.turnBridges.size, 0);

    // Aborting the turn cancels the call in flight over the bridge, and the subagent with it.
    const abortable = daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: CLI_MODEL_ID, permissionMode: "auto" });
    const turn = runCliTurn(ctx, {
      sessionId: abortable.id,
      prompt: cliPlan([
        { tool: "babel_spawn_agent", arguments: { role: "Sleeper", prompt: "hold-reply forever", model: "scripted-model" } }
      ])
    });
    turn.catch(() => {});
    assert.equal(await waitFor(() => provider.heldCount() === 1), true, "the subagent reached its model");
    assert.equal(daemon.sessions.getActiveSessionIds().length, 2);
    assert.equal(daemon.turnBridges.size, 1);

    assert.equal(daemon.sessions.abortSession(abortable.id), true);
    await assert.rejects(turn, /Execution aborted by user\./);
    assert.equal(await waitFor(() => daemon.sessions.getActiveSessionIds().length === 0), true, "the subagent stopped as well");
    assert.equal(daemon.turnBridges.size, 0);
  } finally {
    await ctx.cleanup();
  }
});

test("an external client can hand a task to a Claude CLI session, which gets a bridge of its own", { skip: shimUnsupported }, async () => {
  const ctx = await startContext();
  const { client, daemon } = ctx;
  try {
    const session = daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: CLI_MODEL_ID, permissionMode: "full" });
    const run = await client.call("babel_run", {
      sessionId: session.id,
      prompt: cliPlan([{ tool: "babel_library_search", arguments: { query: "spotlight" } }]),
      maxBudgetUsd: 2
    });
    assert.equal(run.isError, false, run.text);
    assert.equal(run.data.status, "completed");

    const report = JSON.parse(run.data.text) as StandInReport;
    assert.equal(report.servers.length, 1);
    assert.notEqual(report.servers[0].authorization, `Bearer ${DAEMON_TOKEN}`, "the CLI never receives the daemon token");
    assert.match(report.calls[0].text, /\[studio-spotlight-card\]/);
    assert.equal(flagValue(report.args, "--permission-mode"), "acceptEdits", "the ceiling also applies to a CLI session");
    assert.equal(flagValue(report.args, "--max-budget-usd"), "2");
    assert.equal(daemon.sessions.getSession(session.id)?.permissionMode, "auto");

    const state = (await client.call("babel_session_get", { sessionId: session.id })).data;
    assert.equal(state.status, "completed");
    assert.deepEqual(
      daemon.sessions.listMessages(session.id)[1].toolCalls.map((call) => [call.name, call.ok]),
      [["mcp__babel__babel_library_search", true]]
    );
    assert.equal(daemon.turnBridges.size, 0);
  } finally {
    await ctx.cleanup();
  }
});

test("a Claude CLI turn gets the permission prompt tool only when a client answers and its mode asks", { skip: shimUnsupported }, async () => {
  const ctx = await startContext();
  const { daemon } = ctx;
  try {
    const run = async (permissionMode: "review" | "ask" | "auto" | "full", interactivePermissions: boolean | undefined, prompt: string) => {
      const session = daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: CLI_MODEL_ID, permissionMode });
      return (await runCliTurn(ctx, { sessionId: session.id, prompt, interactivePermissions })).report;
    };

    // Attended, in the modes that ask: the CLI is pointed at the prompt tool of its bridge.
    for (const [mode, cliMode] of [
      ["ask", "manual"],
      ["auto", "acceptEdits"]
    ] as const) {
      const report = await run(mode, true, "report how you were started");
      assert.equal(flagValue(report.args, "--permission-mode"), cliMode);
      assert.equal(flagValue(report.args, "--permission-prompts"), "host");
      assert.equal(flagValue(report.args, "--permission-prompt-tool"), "mcp__babel__babel_approve");
      assert.equal(flagValue(report.args, "--disallowedTools"), "mcp__babel__babel_approve", "the model cannot call the prompt tool");
      assert.equal(flagValue(report.args, "--allowedTools"), "mcp__babel");
      const tools = report.servers[0].tools;
      assert.equal(tools[tools.length - 1], "babel_approve", "the bridge of the turn serves the prompt tool");
      assert.equal(tools.filter((name) => name === "babel_approve").length, 1);
      assert.equal((report.systemPrompt ?? "").includes("babel_approve"), false, "the model is not told about the prompt tool");
    }

    // Unattended, or in a mode that never asks: nobody is asked and the bridge has no such tool.
    const probe = cliPlan([{ tool: "babel_approve", arguments: { tool_name: "Bash", input: { command: "git status" } } }]);
    const silent: Array<["review" | "ask" | "auto" | "full", boolean | undefined, string]> = [
      ["ask", false, "manual"],
      ["ask", undefined, "manual"],
      ["auto", false, "acceptEdits"],
      ["full", true, "bypassPermissions"],
      ["review", true, "dontAsk"]
    ];
    for (const [mode, interactivePermissions, cliMode] of silent) {
      const label = `${mode}, interactivePermissions: ${interactivePermissions}`;
      const report = await run(mode, interactivePermissions, probe);
      assert.equal(flagValue(report.args, "--permission-mode"), cliMode, label);
      assert.equal(flagValue(report.args, "--permission-prompts"), "none", label);
      assert.equal(report.args.includes("--permission-prompt-tool"), false, label);
      assert.equal(
        flagValue(report.args, "--disallowedTools"),
        mode === "review" ? "Edit,Write,NotebookEdit,Bash,PowerShell" : undefined,
        label
      );
      assert.equal(report.servers[0].tools.includes("babel_approve"), false, label);
      assert.deepEqual([report.calls[0].errorCode, report.calls[0].text], [-32602, "Unknown tool: babel_approve"], label);
    }

    // Every mode but review now offers the tool that runs commands on a paired node; the gate decides per call.
    for (const mode of ["ask", "auto", "full"] as const) {
      assert.ok((await run(mode, false, "list your tools")).servers[0].tools.includes("babel_remote_spawn"), mode);
    }
    assert.equal(daemon.permissions.pendingCount, 0);
    assert.equal(daemon.turnBridges.size, 0);
  } finally {
    await ctx.cleanup();
  }
});

test("babel_approve hands the permission prompts of the Claude CLI to the client of the turn", { skip: shimUnsupported }, async () => {
  const ctx = await startContext();
  const { daemon, port } = ctx;
  const answer = async (sessionId: string, requestId: string, body: Json): Promise<number> => {
    const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${sessionId}/permissions/${requestId}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${DAEMON_TOKEN}` },
      body: JSON.stringify(body)
    });
    return res.status;
  };
  const approvals = (prompts: Json[]) => cliPlan(prompts.map((args) => ({ tool: "babel_approve", arguments: args })));
  try {
    const session = daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: CLI_MODEL_ID, permissionMode: "ask" });
    // What the CLI sends before it runs one of its built-in tools: the tool, its input and the id of the tool use.
    const prompts = [
      { tool_name: "Bash", input: { command: "git status", description: "Show the working tree" }, tool_use_id: "toolu_a" },
      { tool_name: "Bash", input: { command: "git status --short" }, tool_use_id: "toolu_b" },
      { tool_name: "Bash", input: { command: "git status && git push --force" }, tool_use_id: "toolu_c" },
      { tool_name: "Write", input: { file_path: "notes.md", content: "first line\nsecond line" }, tool_use_id: "toolu_d" }
    ];
    const turn = startCliTurn(ctx, { sessionId: session.id, prompt: approvals(prompts), interactivePermissions: true });

    const first = await nextPermissionRequest(turn.events, 0);
    assert.deepEqual(first, {
      type: "permission.request",
      requestId: first.requestId,
      sessionId: session.id,
      toolName: "Bash",
      inputSummary: "git status",
      canAlwaysAllow: true
    });
    const listed = await fetch(`http://127.0.0.1:${port}/api/sessions/${session.id}/permissions`, {
      headers: { authorization: `Bearer ${DAEMON_TOKEN}` }
    });
    assert.deepEqual(
      ((await listed.json()) as { pending: Json[] }).pending.map((request) => request.requestId),
      [first.requestId]
    );
    assert.equal(await answer(session.id, first.requestId, { decision: "always" }), 200);

    // The second prompt is covered by that approval; the third chains commands and has to be asked.
    const compound = await nextPermissionRequest(turn.events, 1);
    assert.equal(compound.inputSummary, "git status && git push --force");
    assert.equal(compound.canAlwaysAllow, false);
    assert.equal(await answer(session.id, compound.requestId, { decision: "deny", reason: "No force pushes." }), 200);

    const write = await nextPermissionRequest(turn.events, 2);
    assert.equal(write.toolName, "Write");
    assert.equal(write.inputSummary, "notes.md");
    assert.equal(write.detail, "content:\nfirst line\nsecond line");
    assert.equal(write.canAlwaysAllow, true);
    assert.equal(await answer(session.id, write.requestId, { decision: "allow" }), 200);

    const { report } = await turn.done;
    for (const call of report.calls) {
      assert.deepEqual([call.status, call.isError, call.streamed], [200, false, true], "an answer is a result the CLI can read, never a failed call");
    }
    const answers = report.calls.map((call) => JSON.parse(call.text) as Json);
    assert.deepEqual(answers[0], { behavior: "allow", updatedInput: prompts[0].input });
    assert.deepEqual(answers[1], { behavior: "allow", updatedInput: prompts[1].input });
    assert.deepEqual(Object.keys(answers[2]).sort(), ["behavior", "message"]);
    assert.equal(answers[2].behavior, "deny");
    assert.match(answers[2].message, /^Permission denied by the user: "Bash" was not executed\. Reason: No force pushes\./);
    assert.deepEqual(answers[3], { behavior: "allow", updatedInput: prompts[3].input });
    assert.equal(turn.events.filter((event) => event.type === "permission.request").length, 3);
    assert.deepEqual(
      turn.events.filter((event) => event.type === "permission.resolved").map((event) => event.decision),
      ["always", "deny", "allow"]
    );
    assert.equal(daemon.permissions.pendingCount, 0);

    // The approval lasts for the session: a later turn is not asked about that family of commands.
    const later = startCliTurn(ctx, {
      sessionId: session.id,
      prompt: approvals([{ tool_name: "Bash", input: { command: "git status -b" } }]),
      interactivePermissions: true
    });
    assert.deepEqual(JSON.parse((await later.done).report.calls[0].text), {
      behavior: "allow",
      updatedInput: { command: "git status -b" }
    });
    assert.equal(later.events.some((event) => event.type === "permission.request"), false);

    // A prompt that is still open when its turn is aborted is refused, and nothing is left behind.
    const abortable = daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: CLI_MODEL_ID, permissionMode: "auto" });
    const waiting = startCliTurn(ctx, {
      sessionId: abortable.id,
      prompt: approvals([{ tool_name: "Bash", input: { command: "pnpm publish" } }]),
      interactivePermissions: true
    });
    const open = await nextPermissionRequest(waiting.events, 0);
    assert.equal(open.sessionId, abortable.id);
    assert.equal(daemon.permissions.pendingCount, 1);
    assert.equal(daemon.sessions.abortSession(abortable.id), true);
    await assert.rejects(waiting.done, /Execution aborted by user\./);
    assert.equal(await waitFor(() => daemon.permissions.pendingCount === 0 && daemon.turnBridges.size === 0), true);
    assert.equal(await answer(abortable.id, open.requestId, { decision: "allow" }), 404);
  } finally {
    await ctx.cleanup();
  }
});

test("a Babel tool that runs commands passes the permission gate when a Claude CLI turn calls it over the bridge", { skip: shimUnsupported }, async () => {
  const ctx = await startContext();
  const { daemon } = ctx;
  try {
    const plan = cliPlan([
      { tool: "babel_library_search", arguments: { query: "spotlight" } },
      { tool: "babel_remote_spawn", arguments: { nodeId: "node-not-paired", command: "uptime" } }
    ]);

    // Attended: the search is never gated, the remote command waits for an answer.
    const attended = daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: CLI_MODEL_ID, permissionMode: "auto" });
    const refusedTurn = startCliTurn(ctx, { sessionId: attended.id, prompt: plan, interactivePermissions: true });
    const request = await nextPermissionRequest(refusedTurn.events, 0);
    assert.deepEqual(request, {
      type: "permission.request",
      requestId: request.requestId,
      sessionId: attended.id,
      toolName: "babel_remote_spawn",
      inputSummary: "uptime",
      detail: "Babel Node: node-not-paired\nuptime",
      canAlwaysAllow: true
    });
    assert.equal(daemon.permissions.resolve(attended.id, request.requestId, "deny"), true);
    const refused = (await refusedTurn.done).report.calls;
    assert.equal(refused[0].isError, false);
    assert.equal(refused[1].isError, true);
    assert.match(refused[1].text, /^Permission denied by the user: "babel_remote_spawn" was not executed\./);
    assert.equal(refusedTurn.events.filter((event) => event.type === "permission.request").length, 1);

    // Once allowed, the call reaches the tool, which fails for a reason of its own.
    const allowedTurn = startCliTurn(ctx, { sessionId: attended.id, prompt: plan, interactivePermissions: true });
    const again = await nextPermissionRequest(allowedTurn.events, 0);
    assert.equal(daemon.permissions.resolve(attended.id, again.requestId, "allow"), true);
    assert.match((await allowedTurn.done).report.calls[1].text, /^Node not found: node-not-paired$/);

    // Unattended: refused at once, and nobody hears of it.
    const unattended = daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: CLI_MODEL_ID, permissionMode: "auto" });
    const silent = await runCliTurn(ctx, { sessionId: unattended.id, prompt: plan });
    assert.equal(silent.report.calls[0].isError, false);
    assert.match(
      silent.report.calls[1].text,
      /^Permission denied: "babel_remote_spawn" needs approval in "auto" mode, and nobody can be asked in this turn\./
    );
    assert.equal(silent.events.some((event) => String(event.type).startsWith("permission.")), false);

    // Full mode asks nobody.
    const full = daemon.sessions.createSession({ workspaceDir: ctx.home, modelId: CLI_MODEL_ID, permissionMode: "full" });
    const free = await runCliTurn(ctx, { sessionId: full.id, prompt: plan, interactivePermissions: true });
    assert.match(free.report.calls[1].text, /^Node not found: node-not-paired$/);
    assert.equal(free.events.some((event) => String(event.type).startsWith("permission.")), false);
    assert.equal(daemon.permissions.pendingCount, 0);
  } finally {
    await ctx.cleanup();
  }
});
