import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import {
  MCP_ERROR_CODES,
  MCP_PROTOCOL_VERSIONS,
  McpServer,
  TurnBridgeRegistry,
  parseAcceptHeader,
  resolveLoopbackMcpUrl
} from "../dist/mcp-server.js";
import type { TurnBridgeScope } from "../dist/mcp-server.js";

type ToolContext = { signal?: AbortSignal };
type ToolResult = { ok: boolean; output: string; diff?: Record<string, unknown> };

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly?: boolean;
  execute: (args: Record<string, unknown>, ctx?: ToolContext) => Promise<ToolResult>;
}

type JsonObject = Record<string, any>;

interface McpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  contentType: string;
  body: string;
  /** JSON-RPC messages of the response: the JSON body, or the data of each server-sent event. */
  messages: JsonObject[];
  /** Comment lines of an event stream. */
  comments: string[];
}

interface SendOptions {
  method?: string;
  token?: string;
  /** Sent as is when it is a string, as JSON otherwise. */
  body?: unknown;
  headers?: Record<string, string>;
  /** Value of the Accept header; null sends none. Defaults to JSON only. */
  accept?: string | null;
}

const DAEMON_TOKEN = "daemon-token-for-mcp-tests";
const LOOPBACK_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const STREAMING = "application/json, text/event-stream";

function parseResponse(res: http.IncomingMessage, body: string): McpResponse {
  const contentType = String(res.headers["content-type"] ?? "");
  const messages: JsonObject[] = [];
  const comments: string[] = [];
  if (contentType.startsWith("text/event-stream")) {
    for (const block of body.split("\n\n")) {
      const lines = block.split("\n");
      const data = lines
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice("data: ".length))
        .join("\n");
      if (data) messages.push(JSON.parse(data) as JsonObject);
      for (const line of lines) {
        if (line.startsWith(": ")) comments.push(line.slice(2));
      }
    }
  } else if (body) {
    messages.push(JSON.parse(body) as JsonObject);
  }
  return { status: res.statusCode ?? 0, headers: res.headers, contentType, body, messages, comments };
}

function send(port: number, options: SendOptions): { response: Promise<McpResponse>; abort: () => void } {
  let request: http.ClientRequest | undefined;
  const response = new Promise<McpResponse>((resolve, reject) => {
    const payload =
      options.body === undefined ? undefined : typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    const headers: Record<string, string> = {
      ...(payload !== undefined ? { "content-type": "application/json" } : {}),
      ...(options.accept === null ? {} : { accept: options.accept ?? "application/json" }),
      ...(options.token !== undefined ? { authorization: `Bearer ${options.token}` } : {}),
      ...options.headers
    };
    request = http.request(
      { host: "127.0.0.1", port, method: options.method ?? "POST", path: "/mcp", headers },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve(parseResponse(res, body)));
        res.on("error", reject);
      }
    );
    request.on("error", reject);
    request.end(payload);
  });
  return { response, abort: () => request?.destroy() };
}

async function startHarness(
  options: { daemonTools?: Tool[]; keepaliveIntervalMs?: number; maxBodyBytes?: number } = {}
) {
  let url: string | null = null;
  const bridges = new TurnBridgeRegistry({ resolveEndpointUrl: () => url });
  const mcp = new McpServer({
    serverInfo: { name: "babel", version: "0.0.0-test" },
    daemonToken: DAEMON_TOKEN,
    daemonTools: options.daemonTools ?? [],
    bridges,
    isAllowedOrigin: (origin) => origin === undefined || LOOPBACK_ORIGIN.test(origin),
    keepaliveIntervalMs: options.keepaliveIntervalMs,
    maxBodyBytes: options.maxBodyBytes
  });
  const server = http.createServer((req, res) => {
    void mcp.handle(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  url = resolveLoopbackMcpUrl(address);

  let nextId = 100;
  const post = (token: string | undefined, body: unknown, extra: Omit<SendOptions, "token" | "body"> = {}) =>
    send(port, { ...extra, token, body }).response;
  /** Sends a request with a fresh id and returns its response. */
  const request = (token: string, method: string, params?: unknown, extra: Omit<SendOptions, "token" | "body"> = {}) => {
    nextId += 1;
    return post(token, { jsonrpc: "2.0", id: nextId, method, ...(params === undefined ? {} : { params }) }, extra);
  };

  return {
    port,
    url,
    mcp,
    bridges,
    post,
    request,
    start: (token: string, body: unknown, extra: Omit<SendOptions, "token" | "body"> = {}) => send(port, { ...extra, token, body }),
    async toolNames(token: string): Promise<string[]> {
      const res = await request(token, "tools/list");
      return (res.messages[0].result.tools as Array<{ name: string }>).map((tool) => tool.name);
    },
    callTool: (token: string, name: string, args: Record<string, unknown> = {}, extra: Omit<SendOptions, "token" | "body"> = {}) =>
      request(token, "tools/call", { name, arguments: args }, extra),
    close: () =>
      new Promise<void>((resolve) => {
        mcp.close();
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}

function turnScope(overrides: Partial<TurnBridgeScope> & { tools: Tool[] }): TurnBridgeScope {
  return {
    sessionId: "sess_test",
    workspaceDir: process.cwd(),
    nodeId: "local",
    modelId: "cli-claude::test-model",
    effort: "high",
    permissionMode: "auto",
    subagentDepth: 0,
    onEvent: () => {},
    signal: new AbortController().signal,
    ...overrides
  };
}

function echoTool(name = "echo"): Tool {
  return {
    name,
    description: `Returns its text (${name})`,
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
    readOnly: true,
    async execute(args) {
      return { ok: true, output: `${name}:${String(args.text ?? "")}` };
    }
  };
}

interface Gate {
  promise: Promise<void>;
  open: () => void;
}

function createGate(): Gate {
  let open: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/**
 * A tool whose calls stay in flight until the test opens their gate or their signal fires.
 * `args.id` names the call.
 */
function gatedTool(name: string, readOnly: boolean) {
  const gates = new Map<string, Gate>();
  const started: string[] = [];
  const aborted: string[] = [];
  const tool: Tool = {
    name,
    description: "Stays in flight until released",
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
    ...(readOnly ? { readOnly: true } : {}),
    async execute(args, ctx) {
      const id = String(args.id ?? "call");
      const gate = createGate();
      gates.set(id, gate);
      started.push(id);
      const cancelled = new Promise<void>((resolve) => {
        if (ctx?.signal?.aborted) resolve();
        ctx?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      await Promise.race([gate.promise, cancelled]);
      if (ctx?.signal?.aborted) {
        aborted.push(id);
        return { ok: false, output: `${id} cancelled` };
      }
      return { ok: true, output: `${id} released` };
    }
  };
  return { tool, started, aborted, release: (id: string) => gates.get(id)?.open() };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await sleep(5);
  }
  return condition();
}

test("the endpoint answers the MCP lifecycle: initialize, initialized, ping, tools/list and tools/call", async () => {
  const failing: Tool = {
    name: "refuse",
    description: "Always reports a failure",
    inputSchema: { type: "object", properties: {} },
    async execute() {
      return { ok: false, output: "nothing to do" };
    }
  };
  const throwing: Tool = {
    name: "explode",
    description: "Always throws",
    // A schema without a type is still published as an object schema.
    inputSchema: { properties: {} },
    async execute() {
      throw new Error("tool blew up");
    }
  };
  const harness = await startHarness({ daemonTools: [echoTool(), failing, throwing] });
  try {
    const init = await harness.post(DAEMON_TOKEN, {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } }
    });
    assert.equal(init.status, 200);
    assert.match(init.contentType, /^application\/json/);
    assert.match(String(init.headers["mcp-session-id"]), /^[0-9a-f-]{36}$/);
    const initResult = init.messages[0];
    assert.equal(initResult.jsonrpc, "2.0");
    assert.equal(initResult.id, 0);
    assert.equal(initResult.result.protocolVersion, "2025-06-18", "a supported revision is confirmed as requested");
    assert.deepEqual(initResult.result.capabilities, { tools: { listChanged: false } });
    assert.deepEqual(initResult.result.serverInfo, { name: "babel", version: "0.0.0-test" });
    assert.equal(typeof initResult.result.instructions, "string");

    for (const version of MCP_PROTOCOL_VERSIONS) {
      const res = await harness.request(DAEMON_TOKEN, "initialize", { protocolVersion: version });
      assert.equal(res.messages[0].result.protocolVersion, version);
    }
    const unknownVersion = await harness.request(DAEMON_TOKEN, "initialize", { protocolVersion: "1999-01-01" });
    assert.equal(
      unknownVersion.messages[0].result.protocolVersion,
      MCP_PROTOCOL_VERSIONS[0],
      "an unknown revision is answered with the newest one the endpoint speaks"
    );

    const initialized = await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(initialized.status, 202);
    assert.equal(initialized.body, "");

    const answered = await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: 5, result: {} });
    assert.equal(answered.status, 202, "a response from the client is accepted and needs no answer");

    const ping = await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: "ping-1", method: "ping" });
    assert.deepEqual(ping.messages[0], { jsonrpc: "2.0", id: "ping-1", result: {} });

    const list = await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.deepEqual(list.messages[0], {
      jsonrpc: "2.0",
      id: 2,
      result: {
        tools: [
          {
            name: "echo",
            description: "Returns its text (echo)",
            inputSchema: { type: "object", properties: { text: { type: "string" } } },
            annotations: { readOnlyHint: true }
          },
          { name: "refuse", description: "Always reports a failure", inputSchema: { type: "object", properties: {} } },
          { name: "explode", description: "Always throws", inputSchema: { properties: {}, type: "object" } }
        ]
      }
    });

    const call = await harness.post(DAEMON_TOKEN, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "echo", arguments: { text: "hi" } }
    });
    assert.equal(call.status, 200);
    assert.match(call.contentType, /^application\/json/);
    assert.deepEqual(call.messages[0], {
      jsonrpc: "2.0",
      id: 3,
      result: { content: [{ type: "text", text: "echo:hi" }], isError: false }
    });

    const withoutArguments = await harness.request(DAEMON_TOKEN, "tools/call", { name: "echo" });
    assert.equal(withoutArguments.messages[0].result.content[0].text, "echo:");

    const refused = await harness.callTool(DAEMON_TOKEN, "refuse");
    assert.deepEqual(refused.messages[0].result, { content: [{ type: "text", text: "nothing to do" }], isError: true });

    const exploded = await harness.callTool(DAEMON_TOKEN, "explode");
    assert.deepEqual(
      exploded.messages[0].result,
      { content: [{ type: "text", text: "tool blew up" }], isError: true },
      "a tool that throws is a failed tool result, not a protocol error"
    );
  } finally {
    await harness.close();
  }
});

test("malformed and unsupported requests are answered with the matching HTTP status and JSON-RPC error", async () => {
  const harness = await startHarness({ daemonTools: [echoTool()], maxBodyBytes: 512 });
  try {
    const expectError = (res: McpResponse, status: number, code: number, id: unknown = null): JsonObject => {
      assert.equal(res.status, status, res.body);
      assert.equal(res.messages[0].jsonrpc, "2.0");
      assert.equal(res.messages[0].id, id);
      assert.equal(res.messages[0].error.code, code, res.body);
      assert.equal(typeof res.messages[0].error.message, "string");
      return res.messages[0].error as JsonObject;
    };

    expectError(await harness.post(DAEMON_TOKEN, "{not json"), 400, MCP_ERROR_CODES.parseError);
    expectError(await harness.post(DAEMON_TOKEN, ""), 400, MCP_ERROR_CODES.parseError);
    const batch = expectError(
      await harness.post(DAEMON_TOKEN, [{ jsonrpc: "2.0", id: 1, method: "ping" }]),
      400,
      MCP_ERROR_CODES.invalidRequest
    );
    assert.match(batch.message, /batches are not supported/);
    expectError(await harness.post(DAEMON_TOKEN, { id: 1, method: "ping" }), 400, MCP_ERROR_CODES.invalidRequest);
    expectError(await harness.post(DAEMON_TOKEN, { jsonrpc: "1.0", id: 1, method: "ping" }), 400, MCP_ERROR_CODES.invalidRequest);
    expectError(await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: 1 }), 400, MCP_ERROR_CODES.invalidRequest);
    expectError(await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: null, method: "ping" }), 400, MCP_ERROR_CODES.invalidRequest);
    expectError(await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: { a: 1 }, method: "ping" }), 400, MCP_ERROR_CODES.invalidRequest);
    expectError(await harness.post(DAEMON_TOKEN, '"text"'), 400, MCP_ERROR_CODES.invalidRequest);

    const unknownMethod = expectError(
      await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: 11, method: "resources/list" }),
      200,
      MCP_ERROR_CODES.methodNotFound,
      11
    );
    assert.equal(unknownMethod.message, "Method not found: resources/list");
    expectError(
      await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: "discover", method: "server/discover" }),
      200,
      MCP_ERROR_CODES.methodNotFound,
      "discover"
    );

    const unknownTool = expectError(
      await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "nope" } }),
      200,
      MCP_ERROR_CODES.invalidParams,
      12
    );
    assert.equal(unknownTool.message, "Unknown tool: nope");
    expectError(
      await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: 13, method: "tools/call", params: {} }),
      200,
      MCP_ERROR_CODES.invalidParams,
      13
    );
    expectError(
      await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "echo", arguments: [1] } }),
      200,
      MCP_ERROR_CODES.invalidParams,
      14
    );
    expectError(
      await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: 15, method: "tools/list", params: ["x"] }),
      200,
      MCP_ERROR_CODES.invalidParams,
      15
    );
    expectError(
      await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: 16, method: "tools/list", params: { cursor: "page-2" } }),
      200,
      MCP_ERROR_CODES.invalidParams,
      16
    );
    expectError(
      await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: 17, method: "initialize", params: {} }),
      200,
      MCP_ERROR_CODES.invalidParams,
      17
    );

    // A revision the endpoint does not speak is refused without a revision-specific error code, so
    // a client that probes with a newer revision falls back to initialize.
    const futureVersion = expectError(
      await harness.post(
        DAEMON_TOKEN,
        { jsonrpc: "2.0", id: 18, method: "server/discover" },
        { headers: { "mcp-protocol-version": "2026-07-28" } }
      ),
      400,
      MCP_ERROR_CODES.invalidRequest
    );
    assert.match(futureVersion.message, /Unsupported MCP-Protocol-Version "2026-07-28"\. Supported versions: 2025-11-25, /);
    for (const version of MCP_PROTOCOL_VERSIONS) {
      const res = await harness.post(
        DAEMON_TOKEN,
        { jsonrpc: "2.0", id: 19, method: "ping" },
        { headers: { "mcp-protocol-version": version } }
      );
      assert.equal(res.status, 200);
    }

    for (const method of ["GET", "DELETE", "PUT", "PATCH"]) {
      const res = await send(harness.port, { method, token: DAEMON_TOKEN, accept: "text/event-stream" }).response;
      assert.equal(res.status, 405, `${method} is not offered`);
      assert.equal(res.headers.allow, "POST");
      assert.equal(res.messages[0].error.code, MCP_ERROR_CODES.transportRefused);
    }

    const notAcceptable = await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: 20, method: "ping" }, { accept: "text/html" });
    assert.equal(notAcceptable.status, 406);
    const noAcceptHeader = await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: 21, method: "ping" }, { accept: null });
    assert.equal(noAcceptHeader.status, 200, "a client that states no preference is answered in JSON");
    assert.match(noAcceptHeader.contentType, /^application\/json/);
    const streamOnly = await harness.post(DAEMON_TOKEN, { jsonrpc: "2.0", id: 22, method: "ping" }, { accept: "text/event-stream" });
    assert.equal(streamOnly.status, 200);
    assert.match(streamOnly.contentType, /^text\/event-stream/);
    assert.deepEqual(streamOnly.messages, [{ jsonrpc: "2.0", id: 22, result: {} }]);

    const oversized = await harness.post(DAEMON_TOKEN, {
      jsonrpc: "2.0",
      id: 23,
      method: "tools/call",
      params: { name: "echo", arguments: { text: "x".repeat(2_000) } }
    });
    assert.equal(oversized.status, 413);
    assert.match(oversized.messages[0].error.message, /exceeds 512 bytes/);
    const afterOversized = await harness.request(DAEMON_TOKEN, "ping");
    assert.equal(afterOversized.status, 200, "the endpoint keeps serving after a refused body");
  } finally {
    await harness.close();
  }
});

test("the endpoint requires a valid token and applies the daemon origin policy", async () => {
  const harness = await startHarness({ daemonTools: [echoTool()] });
  try {
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };

    const anonymous = await harness.post(undefined, ping);
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.headers["www-authenticate"], 'Bearer realm="babel"');
    assert.equal(anonymous.messages[0].id, null);
    assert.equal(anonymous.messages[0].error.code, MCP_ERROR_CODES.transportRefused);

    for (const token of ["wrong", `${DAEMON_TOKEN}x`, DAEMON_TOKEN.slice(0, -1), DAEMON_TOKEN.toUpperCase()]) {
      assert.equal((await harness.post(token, ping)).status, 401, `token ${token} must be rejected`);
    }
    for (const authorization of [DAEMON_TOKEN, `Basic ${DAEMON_TOKEN}`, "Bearer", `Bearer ${DAEMON_TOKEN} extra`]) {
      const res = await harness.post(undefined, ping, { headers: { authorization } });
      assert.equal(res.status, 401, `authorization ${JSON.stringify(authorization)} must be rejected`);
    }
    assert.equal(
      (await harness.post(undefined, ping, { headers: { authorization: `bearer ${DAEMON_TOKEN}` } })).status,
      200,
      "the scheme name is case-insensitive"
    );
    assert.equal(
      (await send(harness.port, { method: "GET" }).response).status,
      401,
      "an unauthenticated client learns nothing about the endpoint"
    );

    for (const origin of ["null", "file://", "https://example.com", "http://127.0.0.1.example.com", ""]) {
      const res = await harness.post(DAEMON_TOKEN, ping, { headers: { origin } });
      assert.equal(res.status, 403, `origin ${JSON.stringify(origin)} must be rejected`);
      assert.equal(res.messages[0].error.message, "Forbidden cross-origin request.");
    }
    assert.equal((await harness.post(undefined, ping, { headers: { origin: "null" } })).status, 403);
    for (const origin of ["http://localhost:5173", "http://127.0.0.1:6274", "http://[::1]:3000"]) {
      assert.equal((await harness.post(DAEMON_TOKEN, ping, { headers: { origin } })).status, 200);
      assert.equal((await harness.post("wrong", ping, { headers: { origin } })).status, 401, "a loopback origin still needs the token");
    }
  } finally {
    await harness.close();
  }
});

test("a turn bridge token reaches the tools of its own turn only and dies with the bridge", async () => {
  const harness = await startHarness({ daemonTools: [echoTool("daemon_only")] });
  try {
    const alpha = harness.bridges.open(turnScope({ tools: [echoTool("alpha")] }));
    const beta = harness.bridges.open(turnScope({ tools: [echoTool("beta")] }));
    assert.ok(alpha && beta);
    assert.equal(alpha.url, harness.url);
    assert.equal(alpha.serverName, "babel");
    assert.match(alpha.token, /^[A-Za-z0-9_-]{43}$/, "256 random bits");
    assert.notEqual(alpha.token, beta.token);
    assert.equal(harness.bridges.size, 2);

    assert.deepEqual(await harness.toolNames(alpha.token), ["alpha"]);
    assert.deepEqual(await harness.toolNames(beta.token), ["beta"]);
    assert.deepEqual(await harness.toolNames(DAEMON_TOKEN), ["daemon_only"]);

    const own = await harness.callTool(alpha.token, "alpha", { text: "hi" });
    assert.deepEqual(own.messages[0].result, { content: [{ type: "text", text: "alpha:hi" }], isError: false });
    for (const [token, tool] of [
      [alpha.token, "beta"],
      [alpha.token, "daemon_only"],
      [DAEMON_TOKEN, "alpha"]
    ]) {
      const res = await harness.callTool(token, tool);
      assert.equal(res.messages[0].error.code, MCP_ERROR_CODES.invalidParams);
      assert.equal(res.messages[0].error.message, `Unknown tool: ${tool}`);
    }

    const turnInit = await harness.request(alpha.token, "initialize", { protocolVersion: MCP_PROTOCOL_VERSIONS[0] });
    const daemonInit = await harness.request(DAEMON_TOKEN, "initialize", { protocolVersion: MCP_PROTOCOL_VERSIONS[0] });
    assert.notEqual(turnInit.messages[0].result.instructions, daemonInit.messages[0].result.instructions);

    // A tool that belongs to one turn is added to that turn's bridge alone.
    alpha.registerTool(echoTool("babel_approve"));
    assert.deepEqual(await harness.toolNames(alpha.token), ["alpha", "babel_approve"]);
    assert.deepEqual(await harness.toolNames(beta.token), ["beta"]);
    assert.equal((await harness.callTool(alpha.token, "babel_approve", { text: "ok" })).messages[0].result.content[0].text, "babel_approve:ok");

    alpha.close();
    const revoked = await harness.request(alpha.token, "tools/list");
    assert.equal(revoked.status, 401, "the token is useless once the turn has ended");
    assert.equal((await harness.callTool(alpha.token, "alpha")).status, 401);
    assert.deepEqual(await harness.toolNames(beta.token), ["beta"], "other turns are unaffected");
    alpha.close();
    assert.equal(harness.bridges.size, 1);

    beta.close();
    assert.equal(harness.bridges.size, 0);
    assert.equal((await harness.request(beta.token, "ping")).status, 401);
    assert.equal((await harness.request(DAEMON_TOKEN, "ping")).status, 200);
  } finally {
    await harness.close();
  }

  const unreachable = new TurnBridgeRegistry({ resolveEndpointUrl: () => null });
  assert.equal(unreachable.open(turnScope({ tools: [] })), null, "no bridge is opened without an endpoint to reach it by");
  assert.equal(unreachable.size, 0);
});

test("tools/call streams signs of life while the tool runs and ends with the result", async () => {
  const slow = gatedTool("slow", true);
  const harness = await startHarness({ daemonTools: [slow.tool, echoTool()], keepaliveIntervalMs: 15 });
  try {
    const withToken = harness.start(
      DAEMON_TOKEN,
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "slow", arguments: { id: "first" }, _meta: { progressToken: "tok-1" } }
      },
      { accept: STREAMING }
    );
    assert.equal(await waitFor(() => slow.started.includes("first")), true);
    await sleep(90);
    slow.release("first");
    const streamed = await withToken.response;

    assert.equal(streamed.status, 200);
    assert.match(streamed.contentType, /^text\/event-stream/);
    const progress = streamed.messages.filter((message) => message.method === "notifications/progress");
    assert.ok(progress.length >= 2, `expected repeated progress, got ${progress.length}`);
    assert.deepEqual(
      progress.map((message) => message.params.progress),
      progress.map((_, index) => index + 1),
      "progress increases with every notification"
    );
    for (const message of progress) {
      assert.equal(message.jsonrpc, "2.0");
      assert.equal(message.params.progressToken, "tok-1");
      assert.match(message.params.message, /^slow running \(\d+s\)$/);
      assert.equal("id" in message, false);
    }
    assert.deepEqual(streamed.messages[streamed.messages.length - 1], {
      jsonrpc: "2.0",
      id: 7,
      result: { content: [{ type: "text", text: "first released" }], isError: false }
    });
    assert.equal(streamed.messages.length, progress.length + 1);

    // Without a progress token the stream is kept alive with comments only.
    const withoutToken = harness.start(
      DAEMON_TOKEN,
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "slow", arguments: { id: "second" } } },
      { accept: STREAMING }
    );
    assert.equal(await waitFor(() => slow.started.includes("second")), true);
    await sleep(60);
    slow.release("second");
    const commented = await withoutToken.response;
    assert.ok(commented.comments.length >= 1);
    assert.ok(commented.comments.every((comment) => comment === "keepalive"));
    assert.deepEqual(commented.messages, [
      { jsonrpc: "2.0", id: 8, result: { content: [{ type: "text", text: "second released" }], isError: false } }
    ]);

    // A client that takes JSON only waits for the plain result.
    const plain = harness.start(DAEMON_TOKEN, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "slow", arguments: { id: "third" }, _meta: { progressToken: 3 } }
    });
    assert.equal(await waitFor(() => slow.started.includes("third")), true);
    await sleep(40);
    slow.release("third");
    const json = await plain.response;
    assert.match(json.contentType, /^application\/json/);
    assert.deepEqual(json.messages, [
      { jsonrpc: "2.0", id: 9, result: { content: [{ type: "text", text: "third released" }], isError: false } }
    ]);

    // Requests other than tools/call are answered in JSON even by a client that accepts a stream.
    const list = await harness.request(DAEMON_TOKEN, "tools/list", undefined, { accept: STREAMING });
    assert.match(list.contentType, /^application\/json/);
  } finally {
    await harness.close();
  }
});

test("a call is cancelled by its client, by a dropped connection, and by nothing else", async () => {
  const wait = gatedTool("wait", true);
  const harness = await startHarness({ daemonTools: [wait.tool], keepaliveIntervalMs: 15 });
  try {
    const bridge = harness.bridges.open(turnScope({ tools: [] }));
    assert.ok(bridge);
    const callBody = (id: number, name: string) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "wait", arguments: { id: name } }
    });
    const cancel = (token: string, requestId: unknown, headers?: Record<string, string>) =>
      harness.post(token, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason: "test" } }, { headers });

    // Cancelled by notification, on an event stream: the stream ends and carries no response.
    const session = { "mcp-session-id": "client-a" };
    const streamed = harness.start(DAEMON_TOKEN, callBody(31, "streamed"), { accept: STREAMING, headers: session });
    assert.equal(await waitFor(() => wait.started.includes("streamed")), true);

    // Neither another client of the same token, nor another token, nor another id reaches the call.
    assert.equal((await cancel(DAEMON_TOKEN, 31, { "mcp-session-id": "client-b" })).status, 202);
    assert.equal((await cancel(DAEMON_TOKEN, 31)).status, 202);
    assert.equal((await cancel(bridge.token, 31, session)).status, 202);
    assert.equal((await cancel(DAEMON_TOKEN, "31", session)).status, 202);
    assert.equal((await cancel(DAEMON_TOKEN, 32, session)).status, 202);
    await sleep(40);
    assert.deepEqual(wait.aborted, [], "a cancellation only reaches the call of the client that sent it");

    assert.equal((await cancel(DAEMON_TOKEN, 31, session)).status, 202);
    const cancelledStream = await streamed.response;
    assert.deepEqual(wait.aborted, ["streamed"]);
    assert.equal(cancelledStream.status, 200);
    assert.deepEqual(
      cancelledStream.messages.filter((message) => "id" in message),
      [],
      "a cancelled request is owed no response"
    );

    // Cancelled by notification, in JSON mode: the exchange ends with the cancellation error.
    const plain = harness.start(DAEMON_TOKEN, callBody(33, "plain"));
    assert.equal(await waitFor(() => wait.started.includes("plain")), true);
    await cancel(DAEMON_TOKEN, 33);
    const cancelledPlain = await plain.response;
    assert.equal(cancelledPlain.status, 200);
    assert.equal(cancelledPlain.messages[0].error.code, MCP_ERROR_CODES.requestCancelled);
    assert.deepEqual(wait.aborted, ["streamed", "plain"]);

    // A dropped connection cancels the call it was waiting for, with or without a stream.
    for (const [id, name, accept] of [
      [34, "dropped-json", "application/json"],
      [35, "dropped-stream", STREAMING]
    ] as const) {
      const dropped = harness.start(DAEMON_TOKEN, callBody(id, name), { accept });
      dropped.response.catch(() => {});
      assert.equal(await waitFor(() => wait.started.includes(name)), true);
      dropped.abort();
      assert.equal(await waitFor(() => wait.aborted.includes(name)), true, `${name} must be cancelled`);
    }

    // Two clients that happen to use the same id are both served.
    const first = harness.start(DAEMON_TOKEN, callBody(36, "same-id-a"));
    const second = harness.start(DAEMON_TOKEN, callBody(36, "same-id-b"));
    assert.equal(await waitFor(() => wait.started.includes("same-id-a") && wait.started.includes("same-id-b")), true);
    wait.release("same-id-a");
    wait.release("same-id-b");
    assert.equal((await first.response).messages[0].result.content[0].text, "same-id-a released");
    assert.equal((await second.response).messages[0].result.content[0].text, "same-id-b released");
  } finally {
    await harness.close();
  }
});

test("aborting a turn or closing its bridge cancels the calls in flight over it", async () => {
  const harness = await startHarness();
  try {
    const turn = new AbortController();
    const wait = gatedTool("wait", true);
    const bridge = harness.bridges.open(turnScope({ tools: [wait.tool], signal: turn.signal }));
    assert.ok(bridge);

    const inFlight = harness.start(bridge.token, {
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: { name: "wait", arguments: { id: "turn-abort" } }
    });
    assert.equal(await waitFor(() => wait.started.includes("turn-abort")), true);
    turn.abort();
    const aborted = await inFlight.response;
    assert.deepEqual(wait.aborted, ["turn-abort"]);
    assert.deepEqual(aborted.messages[0], {
      jsonrpc: "2.0",
      id: 41,
      result: { content: [{ type: "text", text: "Execution aborted by user." }], isError: true }
    });
    const afterAbort = await harness.callTool(bridge.token, "wait", { id: "after-abort" });
    assert.equal(afterAbort.messages[0].result.isError, true);
    assert.equal(afterAbort.messages[0].result.content[0].text, "Execution aborted by user.");
    assert.equal(wait.started.includes("after-abort"), false, "nothing runs for a turn that was aborted");
    bridge.close();

    const second = gatedTool("wait", true);
    const closing = harness.bridges.open(turnScope({ tools: [second.tool] }));
    assert.ok(closing);
    const pending = harness.start(closing.token, {
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: { name: "wait", arguments: { id: "bridge-close" } }
    });
    assert.equal(await waitFor(() => second.started.includes("bridge-close")), true);
    closing.close();
    const closed = await pending.response;
    assert.deepEqual(second.aborted, ["bridge-close"]);
    assert.equal(closed.messages[0].result.isError, true);
    assert.equal((await harness.request(closing.token, "ping")).status, 401);
  } finally {
    await harness.close();
  }
});

test("calls over a turn bridge run through the tool execution seam", async () => {
  const write = gatedTool("write", false);
  const read = gatedTool("read", true);
  const diffing: Tool = {
    name: "patch",
    description: "Reports a file change",
    inputSchema: { type: "object", properties: {} },
    async execute() {
      return {
        ok: true,
        output: "patched",
        diff: { filePath: "a.txt", additions: 1, deletions: 0, unifiedDiff: "+line" }
      };
    }
  };
  const large: Tool = {
    name: "large",
    description: "Returns more text than a tool result may hold",
    inputSchema: { type: "object", properties: {} },
    readOnly: true,
    async execute() {
      return { ok: true, output: `HEAD${"x".repeat(100_000)}TAIL` };
    }
  };

  const events: JsonObject[] = [];
  const hookCalls: Array<{ hook: string; name: string; callId: string; hasSignal: boolean }> = [];
  const harness = await startHarness({ daemonTools: [write.tool] });
  try {
    const bridge = harness.bridges.open(
      turnScope({
        tools: [write.tool, read.tool, diffing, large, echoTool("blocked")],
        onEvent: (event) => events.push(event as JsonObject),
        toolHooks: {
          beforeToolExecute: (info) => {
            hookCalls.push({
              hook: "before",
              name: info.call.name,
              callId: info.call.callId,
              hasSignal: info.signal instanceof AbortSignal
            });
            return info.call.name === "blocked" ? { allow: false, reason: "Blocked by the test gate." } : undefined;
          },
          onBeforeFirstMutation: (info) => {
            hookCalls.push({ hook: "first-mutation", name: info.call.name, callId: info.call.callId, hasSignal: true });
          }
        }
      })
    );
    assert.ok(bridge);
    const call = (id: number, name: string, callName: string, meta?: Record<string, unknown>) =>
      harness.start(bridge.token, {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: { id: callName }, ...(meta ? { _meta: meta } : {}) }
      });

    // Mutating calls of one turn run one at a time, in the order they arrived.
    const firstWrite = call(51, "write", "w1", { "claudecode/toolUseId": "toolu_first" });
    assert.equal(await waitFor(() => write.started.includes("w1")), true);
    const secondWrite = call(52, "write", "w2");
    // Read-only calls are not held back by the mutation in flight, nor by each other.
    const firstRead = call(53, "read", "r1");
    const secondRead = call(54, "read", "r2");
    assert.equal(await waitFor(() => read.started.includes("r1") && read.started.includes("r2")), true);
    await sleep(40);
    assert.deepEqual(write.started, ["w1"], "the second mutation waits for the first");

    write.release("w1");
    assert.equal((await firstWrite.response).messages[0].result.content[0].text, "w1 released");
    assert.equal(await waitFor(() => write.started.includes("w2")), true);
    write.release("w2");
    read.release("r1");
    read.release("r2");
    assert.equal((await secondWrite.response).messages[0].result.content[0].text, "w2 released");
    assert.equal((await firstRead.response).messages[0].result.content[0].text, "r1 released");
    assert.equal((await secondRead.response).messages[0].result.content[0].text, "r2 released");

    // The hooks of the turn guard every call; the first mutation is prepared once per turn.
    assert.deepEqual(
      hookCalls.filter((entry) => entry.hook === "first-mutation").map((entry) => entry.name),
      ["write"],
      "separate requests of one turn share the first-mutation state"
    );
    const firstBefore = hookCalls.find((entry) => entry.hook === "before" && entry.name === "write");
    assert.equal(firstBefore?.callId, "toolu_first", "the call keeps the identifier the CLI reports it under");
    assert.equal(firstBefore?.hasSignal, true);
    const generated = hookCalls.filter((entry) => entry.hook === "before" && entry.callId !== "toolu_first");
    assert.ok(generated.length >= 3);
    assert.ok(generated.every((entry) => /^mcp_[0-9a-f]{16}$/.test(entry.callId)));

    const blocked = await harness.callTool(bridge.token, "blocked", { text: "x" });
    assert.deepEqual(blocked.messages[0].result, {
      content: [{ type: "text", text: "Blocked by the test gate." }],
      isError: true
    });

    // What a call reports beyond its start and end reaches the turn; start and end do not.
    const patched = await harness.callTool(bridge.token, "patch");
    assert.equal(patched.messages[0].result.content[0].text, "patched");
    assert.deepEqual(events, [
      { type: "diff.preview", filePath: "a.txt", additions: 1, deletions: 0, unifiedDiff: "+line" }
    ]);

    const bounded = await harness.callTool(bridge.token, "large");
    const text = bounded.messages[0].result.content[0].text as string;
    assert.ok(text.length < 73_000, `expected a bounded result, got ${text.length} chars`);
    assert.ok(text.startsWith("HEAD") && text.endsWith("TAIL"));
    assert.match(text, /\[\.\.\. \d+ chars omitted \.\.\.\]/);

    // External clients are independent of each other: their mutating calls are not queued.
    const startedBefore = write.started.length;
    const hookCallsBefore = hookCalls.length;
    const externalA = harness.start(DAEMON_TOKEN, { jsonrpc: "2.0", id: 61, method: "tools/call", params: { name: "write", arguments: { id: "e1" } } });
    const externalB = harness.start(DAEMON_TOKEN, { jsonrpc: "2.0", id: 62, method: "tools/call", params: { name: "write", arguments: { id: "e2" } } });
    assert.equal(await waitFor(() => write.started.length === startedBefore + 2), true);
    write.release("e1");
    write.release("e2");
    assert.equal((await externalA.response).messages[0].result.content[0].text, "e1 released");
    assert.equal((await externalB.response).messages[0].result.content[0].text, "e2 released");
    assert.equal(hookCalls.length, hookCallsBefore, "the hooks of a turn are not applied to external clients");
  } finally {
    await harness.close();
  }
});

test("a mutation cancelled while it waits its turn never starts", async () => {
  const write = gatedTool("write", false);
  const harness = await startHarness();
  try {
    const bridge = harness.bridges.open(turnScope({ tools: [write.tool] }));
    assert.ok(bridge);
    const body = (id: number, name: string) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "write", arguments: { id: name } }
    });
    const running = harness.start(bridge.token, body(71, "running"));
    assert.equal(await waitFor(() => write.started.includes("running")), true);
    const queued = harness.start(bridge.token, body(72, "queued"));
    const last = harness.start(bridge.token, body(73, "last"));
    await sleep(30);

    await harness.post(bridge.token, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 72 } });
    const cancelled = await queued.response;
    assert.equal(cancelled.messages[0].error.code, MCP_ERROR_CODES.requestCancelled);
    assert.deepEqual(write.started, ["running"], "the cancellation is answered while the first mutation still runs");

    write.release("running");
    assert.equal((await running.response).messages[0].result.content[0].text, "running released");
    assert.equal(await waitFor(() => write.started.includes("last")), true);
    write.release("last");
    assert.equal((await last.response).messages[0].result.content[0].text, "last released");
    assert.deepEqual(write.started, ["running", "last"], "the cancelled call was skipped, the one behind it ran");
    bridge.close();
  } finally {
    await harness.close();
  }
});

test("resolveLoopbackMcpUrl only returns an address the local machine can connect to", () => {
  const address = (host: string, family = "IPv4") => ({ address: host, family, port: 8780 });
  assert.equal(resolveLoopbackMcpUrl(address("127.0.0.1")), "http://127.0.0.1:8780/mcp");
  assert.equal(resolveLoopbackMcpUrl(address("127.0.0.53")), "http://127.0.0.53:8780/mcp");
  assert.equal(resolveLoopbackMcpUrl(address("0.0.0.0")), "http://127.0.0.1:8780/mcp", "a wildcard bind is reachable over loopback");
  assert.equal(resolveLoopbackMcpUrl(address("::1", "IPv6")), "http://[::1]:8780/mcp");
  assert.equal(resolveLoopbackMcpUrl(address("::", "IPv6")), "http://[::1]:8780/mcp");
  assert.equal(resolveLoopbackMcpUrl(address("::ffff:127.0.0.1", "IPv6")), "http://127.0.0.1:8780/mcp");
  assert.equal(resolveLoopbackMcpUrl(address("192.168.1.20")), null, "an address on the network is not a loopback endpoint");
  assert.equal(resolveLoopbackMcpUrl(address("fe80::1", "IPv6")), null);
  assert.equal(resolveLoopbackMcpUrl(null), null, "a server that is not listening has no endpoint");
  assert.equal(resolveLoopbackMcpUrl("\\\\.\\pipe\\babel"), null);
});

test("parseAcceptHeader reads which response bodies a client takes", () => {
  assert.deepEqual(parseAcceptHeader(undefined), { json: true, eventStream: false });
  assert.deepEqual(parseAcceptHeader("  "), { json: true, eventStream: false });
  assert.deepEqual(parseAcceptHeader("application/json"), { json: true, eventStream: false });
  assert.deepEqual(parseAcceptHeader("application/json, text/event-stream"), { json: true, eventStream: true });
  assert.deepEqual(parseAcceptHeader("Text/Event-Stream;q=0.9 , Application/JSON;charset=utf-8"), { json: true, eventStream: true });
  assert.deepEqual(parseAcceptHeader("text/event-stream"), { json: false, eventStream: true });
  assert.deepEqual(parseAcceptHeader("*/*"), { json: true, eventStream: false }, "a wildcard does not ask for a stream");
  assert.deepEqual(parseAcceptHeader("application/*"), { json: true, eventStream: false });
  assert.deepEqual(parseAcceptHeader("application/json, text/event-stream;q=0"), { json: true, eventStream: false });
  assert.deepEqual(parseAcceptHeader("application/json;q=0.0, text/event-stream"), { json: false, eventStream: true });
  assert.deepEqual(parseAcceptHeader("text/html, image/png"), { json: false, eventStream: false });
});
