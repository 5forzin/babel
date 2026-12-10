import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { EffortLevel, NormalizedAgentEvent, PermissionMode } from "@babel-harness/contracts";
import {
  DEFAULT_MCP_BRIDGE_SERVER_NAME,
  executeToolCalls,
  type AgentToolSpec,
  type ToolCallOutcome,
  type ToolCallRequest,
  type ToolExecutionContext,
  type ToolExecutionHooks
} from "@babel-harness/runtime-adapters";

/**
 * Model Context Protocol endpoint of the daemon: the Streamable HTTP transport, served statelessly
 * on a single path. Every POST carries one JSON-RPC message and is answered on its own; the server
 * never opens a stream of its own and never sends a request to the client.
 *
 * Two kinds of token are accepted, and each sees a different set of tools:
 * - the token of a turn bridge, which a Claude CLI turn spawned by Babel uses to reach Babel's own
 *   tools for as long as that turn runs;
 * - the daemon token, with which an external client runs and inspects Babel sessions.
 */

/** Protocol revisions the endpoint speaks, newest first. */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ["2025-11-25", "2025-06-18", "2025-03-26"];

export const MCP_ERROR_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  /** A request the transport refused before it was interpreted as JSON-RPC. */
  transportRefused: -32000,
  requestCancelled: -32800
} as const;

/** Key under which the Claude CLI passes the identifier of the tool use behind a `tools/call`. */
const CLAUDE_TOOL_USE_ID_META = "claudecode/toolUseId";

const DEFAULT_KEEPALIVE_INTERVAL_MS = 10_000;
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
const ABORTED_TEXT = "Execution aborted by user.";

type JsonRpcId = string | number;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function digestToken(token: string): Buffer {
  return crypto.createHash("sha256").update(token, "utf8").digest();
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The URL under which a process on this machine reaches the endpoint of a server listening on
 * `address`, or null when the server is not reachable over a loopback interface.
 */
export function resolveLoopbackMcpUrl(address: AddressInfo | string | null): string | null {
  if (!address || typeof address === "string") return null;
  const host = address.address;
  let urlHost: string | null = null;
  if (host === "0.0.0.0") urlHost = "127.0.0.1";
  else if (/^127(\.\d{1,3}){3}$/.test(host)) urlHost = host;
  else if (/^::ffff:127(\.\d{1,3}){3}$/i.test(host)) urlHost = host.slice("::ffff:".length);
  else if (host === "::" || host === "::1") urlHost = "[::1]";
  return urlHost ? `http://${urlHost}:${address.port}/mcp` : null;
}

/**
 * Which response bodies a client accepts. A wildcard counts as JSON only: an event stream is used
 * solely for a client that names `text/event-stream`. A missing header accepts JSON.
 */
export function parseAcceptHeader(header: string | undefined): { json: boolean; eventStream: boolean } {
  if (header === undefined || !header.trim()) return { json: true, eventStream: false };
  let json = false;
  let eventStream = false;
  for (const entry of header.split(",")) {
    const [rawType, ...parameters] = entry.split(";");
    const mediaType = rawType.trim().toLowerCase();
    const refused = parameters.some((parameter) => /^\s*q\s*=\s*0(\.0{0,3})?\s*$/i.test(parameter));
    if (!mediaType || refused) continue;
    if (mediaType === "text/event-stream") eventStream = true;
    else if (mediaType === "application/json" || mediaType === "application/*" || mediaType === "*/*") json = true;
  }
  return { json, eventStream };
}

/** What a Claude CLI turn may reach over its bridge, and where its tool activity is reported. */
export interface TurnBridgeScope {
  sessionId: string;
  workspaceDir: string;
  nodeId: string;
  modelId: string;
  effort: EffortLevel;
  permissionMode: PermissionMode;
  subagentDepth: number;
  /** Tools the turn may call. Workspace tools are left out: the CLI works with its built-in ones. */
  tools: AgentToolSpec[];
  /** Receives what a call reports beyond its start and end, which the CLI stream already carries. */
  onEvent: (event: NormalizedAgentEvent) => void;
  /** Fires when the turn is aborted; every call in flight over the bridge is cancelled with it. */
  signal: AbortSignal;
  /** Hooks of the shared tool execution seam, applied to every call made over the bridge. */
  toolHooks?: ToolExecutionHooks;
}

export interface TurnBridgeHandle {
  /** Loopback URL of the endpoint. */
  url: string;
  /** Bearer token that selects this bridge. It stops working when the bridge is closed. */
  token: string;
  /** Name the CLI registers the endpoint under; its tools are called `mcp__<serverName>__<tool>`. */
  serverName: string;
  /**
   * Adds a tool to this bridge alone, replacing a tool of the same name. A tool that belongs to
   * the turn rather than to the session, such as a permission prompt, is registered this way
   * before the CLI is started.
   */
  registerTool: (tool: AgentToolSpec) => void;
  /** Revokes the token and cancels the calls still in flight. May be called more than once. */
  close: () => void;
}

/** Opens the bridge of a turn, or returns null when no endpoint is reachable for it. */
export interface TurnBridgeProvider {
  open: (scope: TurnBridgeScope) => TurnBridgeHandle | null;
}

interface ActiveTurnBridge {
  id: string;
  tokenDigest: Buffer;
  scope: TurnBridgeScope;
  tools: Map<string, AgentToolSpec>;
  /** One context for the whole turn: the seam keeps its per-turn state against this object. */
  context: ToolExecutionContext;
  /** Fires when the turn is aborted or the bridge is closed. */
  signal: AbortSignal;
  /** Settles when the last mutating call accepted so far has finished. */
  mutationTail: Promise<void>;
}

export interface TurnBridgeRegistryOptions {
  /** Returns the loopback URL of the endpoint, or null while there is none. */
  resolveEndpointUrl: () => string | null;
  serverName?: string;
}

/**
 * The bridges of the Claude CLI turns that are running right now. A bridge exists from just before
 * its turn starts the CLI until the turn ends, and its token is useless afterwards.
 */
export class TurnBridgeRegistry implements TurnBridgeProvider {
  private readonly bridges = new Set<ActiveTurnBridge>();
  private readonly serverName: string;

  constructor(private readonly options: TurnBridgeRegistryOptions) {
    this.serverName = options.serverName ?? DEFAULT_MCP_BRIDGE_SERVER_NAME;
  }

  get size(): number {
    return this.bridges.size;
  }

  open(scope: TurnBridgeScope): TurnBridgeHandle | null {
    const url = this.options.resolveEndpointUrl();
    if (!url) return null;

    const token = crypto.randomBytes(32).toString("base64url");
    const revocation = new AbortController();
    const signal = AbortSignal.any([scope.signal, revocation.signal]);
    const tools = new Map(scope.tools.map((tool) => [tool.name, tool]));
    const bridge: ActiveTurnBridge = {
      id: crypto.randomUUID(),
      tokenDigest: digestToken(token),
      scope,
      tools,
      context: {
        tools,
        onEvent: (event) => {
          // The CLI stream reports the start and the end of each call it makes over the bridge.
          if (event.type === "status" || event.type === "tool.start" || event.type === "tool.end") return;
          scope.onEvent(event);
        },
        signal,
        hooks: scope.toolHooks
      },
      signal,
      mutationTail: Promise.resolve()
    };
    this.bridges.add(bridge);

    return {
      url,
      token,
      serverName: this.serverName,
      registerTool: (tool) => {
        tools.set(tool.name, tool);
      },
      close: () => {
        if (!this.bridges.delete(bridge)) return;
        revocation.abort();
      }
    };
  }

  /**
   * Finds the bridge a token digest belongs to. Every active bridge is compared, each in constant
   * time, so the duration of a lookup does not depend on which bridge matched or whether one did.
   */
  resolve(tokenDigest: Buffer): ActiveTurnBridge | null {
    let match: ActiveTurnBridge | null = null;
    for (const bridge of this.bridges) {
      if (crypto.timingSafeEqual(bridge.tokenDigest, tokenDigest)) match = bridge;
    }
    return match;
  }
}

/**
 * Runs `task` after every mutating call the bridge accepted before it. The seam requires calls to
 * tools that are not read-only to run one at a time within a turn; over MCP each call arrives as a
 * request of its own, so the order is kept here.
 *
 * A call whose `signal` fires while it still waits is rejected at once and never starts; its place
 * in the order is kept, so the calls behind it are not reordered.
 */
function runInMutationOrder<T>(bridge: ActiveTurnBridge, signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let started = false;
    const onAbort = (): void => {
      if (!started) reject(new Error(ABORTED_TEXT));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });

    const turn = bridge.mutationTail.then(() => {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) throw new Error(ABORTED_TEXT);
      started = true;
      return task();
    });
    bridge.mutationTail = turn.then(
      () => undefined,
      () => undefined
    );
    turn.then(resolve, reject);
  });
}

export interface McpServerOptions {
  serverInfo: { name: string; title?: string; version: string };
  /** Token with which an external client reaches the daemon tools. */
  daemonToken: string;
  /** Tools offered to a client that presents the daemon token. */
  daemonTools: AgentToolSpec[];
  bridges: TurnBridgeRegistry;
  /** Same origin policy as the rest of the daemon API. */
  isAllowedOrigin: (origin: string | undefined) => boolean;
  /** Pause between two signs of life sent while a tool call runs. */
  keepaliveIntervalMs?: number;
  maxBodyBytes?: number;
}

type ResolvedScope = { kind: "daemon" } | { kind: "turn"; bridge: ActiveTurnBridge };

interface RequestContext {
  res: ServerResponse;
  scope: ResolvedScope;
  accept: { json: boolean; eventStream: boolean };
  /** Separates the request ids of one client from those of every other client. */
  clientKey: string;
}

interface InFlightCall {
  controller: AbortController;
  cancelledByClient: boolean;
  disconnected: boolean;
}

function rpcResult(id: JsonRpcId, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: JsonRpcId | null, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function writeJson(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers
  });
  res.end(JSON.stringify(body));
}

/** Accepts a message that is owed no response. */
function acknowledge(res: ServerResponse): void {
  res.writeHead(202);
  res.end();
}

function openEventStream(res: ServerResponse, headers?: Record<string, string>): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    ...headers
  });
  res.flushHeaders();
}

function writeEvent(res: ServerResponse, message: unknown): void {
  if (!res.writableEnded && !res.destroyed) res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
}

function writeComment(res: ServerResponse, text: string): void {
  if (!res.writableEnded && !res.destroyed) res.write(`: ${text}\n\n`);
}

/**
 * Reads the request body as text, or resolves with null as soon as it exceeds `maxBytes`. The rest
 * of an oversized body is still taken off the wire and dropped, so the refusal can be delivered on
 * the same connection.
 */
function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let oversized = false;
    req.on("data", (chunk: Buffer | string) => {
      if (oversized) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > maxBytes) {
        oversized = true;
        chunks.length = 0;
        resolve(null);
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => {
      if (!oversized) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

function describeTool(tool: AgentToolSpec): Record<string, unknown> {
  const inputSchema =
    isRecord(tool.inputSchema) && tool.inputSchema.type === "object"
      ? tool.inputSchema
      : { ...(isRecord(tool.inputSchema) ? tool.inputSchema : {}), type: "object" };
  return {
    name: tool.name,
    description: tool.description,
    inputSchema,
    ...(tool.readOnly === true ? { annotations: { readOnlyHint: true } } : {})
  };
}

const TURN_SCOPE_INSTRUCTIONS =
  "Babel's own tools for the session this turn belongs to: the user's Living Library, research across the enabled knowledge sources, the embedded browser and terminal, paired Babel Nodes and Babel subagents. Files and commands of the workspace stay with your built-in tools.";

const DAEMON_SCOPE_INSTRUCTIONS =
  "Babel is a local agent harness. Hand a task to a Babel session with babel_run (set background to true for a long task and poll babel_session_get), run several workers on one goal with babel_swarm, and read what Babel knows through the session, library, research and node tools.";

export class McpServer {
  private readonly daemonTokenDigest: Buffer;
  private readonly daemonTools: ReadonlyMap<string, AgentToolSpec>;
  private readonly keepaliveIntervalMs: number;
  private readonly maxBodyBytes: number;
  private readonly inFlight = new Map<string, Set<InFlightCall>>();
  private readonly shutdown = new AbortController();

  constructor(private readonly options: McpServerOptions) {
    this.daemonTokenDigest = digestToken(options.daemonToken);
    this.daemonTools = new Map(options.daemonTools.map((tool) => [tool.name, tool]));
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  }

  /** Answers one request to the endpoint. Never rejects. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await this.route(req, res);
    } catch (err) {
      if (!res.headersSent) {
        writeJson(res, 500, rpcError(null, MCP_ERROR_CODES.internalError, describeError(err)));
      } else if (!res.writableEnded) {
        res.destroy();
      }
    }
  }

  /** Cancels every call in flight for an external client. Bridges are closed by their turns. */
  close(): void {
    this.shutdown.abort();
  }

  private authenticate(authorization: string | undefined): ResolvedScope | null {
    const candidate = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? "")?.[1];
    if (!candidate) return null;
    const digest = digestToken(candidate);
    // Both comparisons always run, so a response time does not tell the two scopes apart.
    const isDaemonToken =
      this.options.daemonToken.length > 0 && crypto.timingSafeEqual(digest, this.daemonTokenDigest);
    const bridge = this.options.bridges.resolve(digest);
    if (isDaemonToken) return { kind: "daemon" };
    return bridge ? { kind: "turn", bridge } : null;
  }

  private toolsFor(scope: ResolvedScope): ReadonlyMap<string, AgentToolSpec> {
    return scope.kind === "turn" ? scope.bridge.tools : this.daemonTools;
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const refuse = (status: number, message: string, headers?: Record<string, string>): void =>
      writeJson(res, status, rpcError(null, MCP_ERROR_CODES.transportRefused, message), headers);

    if (!this.options.isAllowedOrigin(req.headers.origin)) {
      return refuse(403, "Forbidden cross-origin request.");
    }
    const scope = this.authenticate(req.headers.authorization);
    if (!scope) {
      return refuse(401, "Unauthorized: a valid Babel token is required.", {
        "www-authenticate": 'Bearer realm="babel"'
      });
    }
    if (req.method !== "POST") {
      // The endpoint offers no server-initiated stream and keeps no session a client could end.
      return refuse(405, `Method ${req.method ?? "unknown"} is not allowed: this endpoint accepts POST only.`, {
        allow: "POST"
      });
    }
    const protocolVersion = firstHeader(req.headers["mcp-protocol-version"]);
    if (protocolVersion !== undefined && !MCP_PROTOCOL_VERSIONS.includes(protocolVersion)) {
      // A client that also speaks a newer revision probes with it first and falls back to
      // `initialize` on a refusal it does not recognize, so the plain "invalid request" code is
      // used here and no revision-specific one.
      return writeJson(
        res,
        400,
        rpcError(
          null,
          MCP_ERROR_CODES.invalidRequest,
          `Unsupported MCP-Protocol-Version "${protocolVersion}". Supported versions: ${MCP_PROTOCOL_VERSIONS.join(", ")}.`
        )
      );
    }
    const accept = parseAcceptHeader(firstHeader(req.headers.accept));
    if (!accept.json && !accept.eventStream) {
      return refuse(406, "Not acceptable: the client must accept application/json or text/event-stream.");
    }

    const body = await readRequestBody(req, this.maxBodyBytes);
    if (body === null) {
      return refuse(413, `Request body exceeds ${this.maxBodyBytes} bytes.`, { connection: "close" });
    }

    let message: unknown;
    try {
      message = JSON.parse(body);
    } catch (err) {
      return writeJson(res, 400, rpcError(null, MCP_ERROR_CODES.parseError, `Parse error: ${describeError(err)}`));
    }
    const invalid = (detail: string): void =>
      writeJson(res, 400, rpcError(null, MCP_ERROR_CODES.invalidRequest, `Invalid request: ${detail}`));
    if (Array.isArray(message)) return invalid("JSON-RPC batches are not supported; send one message per request.");
    if (!isRecord(message) || message.jsonrpc !== "2.0") return invalid("expected a JSON-RPC 2.0 message.");

    const clientSession = firstHeader(req.headers["mcp-session-id"])?.slice(0, 128) ?? "";
    const context: RequestContext = {
      res,
      scope,
      accept,
      clientKey: `${scope.kind === "turn" ? `turn:${scope.bridge.id}` : "daemon"}\n${clientSession}`
    };

    if (typeof message.method !== "string") {
      // A response to a request: this server never sends one, so there is nothing to match it with.
      if ("result" in message || "error" in message) return acknowledge(res);
      return invalid('a message needs a "method".');
    }
    const params = message.params;
    if (!("id" in message)) {
      this.acceptNotification(context, message.method, params);
      return acknowledge(res);
    }
    const id = message.id;
    if (typeof id !== "string" && !(typeof id === "number" && Number.isFinite(id))) {
      return invalid('"id" must be a string or a number.');
    }
    if (params !== undefined && !isRecord(params)) {
      return this.reply(context, rpcError(id, MCP_ERROR_CODES.invalidParams, '"params" must be an object.'));
    }
    await this.dispatch(context, id, message.method, params);
  }

  private acceptNotification(context: RequestContext, method: string, params: unknown): void {
    if (method !== "notifications/cancelled" || !isRecord(params)) return;
    const requestId = params.requestId;
    if (typeof requestId !== "string" && typeof requestId !== "number") return;
    for (const call of this.inFlight.get(inFlightKey(context.clientKey, requestId)) ?? []) {
      call.cancelledByClient = true;
      call.controller.abort();
    }
  }

  private async dispatch(
    context: RequestContext,
    id: JsonRpcId,
    method: string,
    params: Record<string, unknown> | undefined
  ): Promise<void> {
    switch (method) {
      case "initialize": {
        const requested = params?.protocolVersion;
        if (typeof requested !== "string") {
          return this.reply(
            context,
            rpcError(id, MCP_ERROR_CODES.invalidParams, 'initialize requires a string "protocolVersion".')
          );
        }
        const result = {
          protocolVersion: MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: this.options.serverInfo,
          instructions: context.scope.kind === "turn" ? TURN_SCOPE_INSTRUCTIONS : DAEMON_SCOPE_INSTRUCTIONS
        };
        // No session is kept. The identifier only keeps the request ids of this client apart from
        // those of other clients that share its token, so a cancellation reaches the right call.
        return this.reply(context, rpcResult(id, result), { "mcp-session-id": crypto.randomUUID() });
      }
      case "ping":
        return this.reply(context, rpcResult(id, {}));
      case "tools/list": {
        if (typeof params?.cursor === "string" && params.cursor) {
          return this.reply(context, rpcError(id, MCP_ERROR_CODES.invalidParams, "Invalid cursor: the tool list is not paginated."));
        }
        const tools = Array.from(this.toolsFor(context.scope).values(), describeTool);
        return this.reply(context, rpcResult(id, { tools }));
      }
      case "tools/call":
        return this.callTool(context, id, params);
      default:
        return this.reply(context, rpcError(id, MCP_ERROR_CODES.methodNotFound, `Method not found: ${method}`));
    }
  }

  /** Sends the only message of a response, as JSON when the client accepts it. */
  private reply(context: RequestContext, message: unknown, headers?: Record<string, string>): void {
    if (context.accept.json) return writeJson(context.res, 200, message, headers);
    openEventStream(context.res, headers);
    writeEvent(context.res, message);
    context.res.end();
  }

  private async callTool(
    context: RequestContext,
    id: JsonRpcId,
    params: Record<string, unknown> | undefined
  ): Promise<void> {
    const name = params?.name;
    if (typeof name !== "string" || !name) {
      return this.reply(context, rpcError(id, MCP_ERROR_CODES.invalidParams, 'tools/call requires a string "name".'));
    }
    const args = params?.arguments;
    if (args !== undefined && !isRecord(args)) {
      return this.reply(context, rpcError(id, MCP_ERROR_CODES.invalidParams, '"arguments" must be an object.'));
    }
    const tool = this.toolsFor(context.scope).get(name);
    if (!tool) {
      return this.reply(context, rpcError(id, MCP_ERROR_CODES.invalidParams, `Unknown tool: ${name}`));
    }
    const meta = isRecord(params?._meta) ? params._meta : {};
    const progressToken =
      typeof meta.progressToken === "string" || typeof meta.progressToken === "number" ? meta.progressToken : undefined;
    const toolUseId = meta[CLAUDE_TOOL_USE_ID_META];
    const callId =
      typeof toolUseId === "string" && toolUseId && toolUseId.length <= 128
        ? toolUseId
        : `mcp_${crypto.randomBytes(8).toString("hex")}`;

    const { res } = context;
    const call: InFlightCall = { controller: new AbortController(), cancelledByClient: false, disconnected: false };
    const scopeSignal = context.scope.kind === "turn" ? context.scope.bridge.signal : this.shutdown.signal;
    const signal = AbortSignal.any([scopeSignal, call.controller.signal]);
    const release = this.trackInFlight(inFlightKey(context.clientKey, id), call);

    let settled = false;
    const onConnectionClosed = () => {
      if (settled) return;
      call.disconnected = true;
      call.controller.abort();
    };
    res.on("close", onConnectionClosed);

    // A stream lets the call report that it is alive for as long as it runs; a client that takes
    // JSON only waits in silence for the result.
    const streaming = context.accept.eventStream;
    let keepalive: NodeJS.Timeout | undefined;
    if (streaming) {
      openEventStream(res);
      const startedAt = Date.now();
      let tick = 0;
      keepalive = setInterval(() => {
        tick += 1;
        if (progressToken === undefined) return writeComment(res, "keepalive");
        writeEvent(res, {
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: {
            progressToken,
            progress: tick,
            message: `${name} running (${Math.round((Date.now() - startedAt) / 1000)}s)`
          }
        });
      }, this.keepaliveIntervalMs);
      keepalive.unref();
    }

    let outcome: ToolCallOutcome | undefined;
    let failure: unknown;
    try {
      outcome = await this.executeTool(context.scope, tool, { callId, name, args: args ?? {}, signal });
    } catch (err) {
      failure = err;
    } finally {
      settled = true;
      if (keepalive) clearInterval(keepalive);
      release();
      res.removeListener("close", onConnectionClosed);
    }

    if (call.disconnected || res.destroyed) return;
    let message: Record<string, unknown> | null;
    if (call.cancelledByClient) {
      // A cancelled request is owed no response; a JSON reply still has to end the HTTP exchange.
      message = streaming ? null : rpcError(id, MCP_ERROR_CODES.requestCancelled, "Request cancelled.");
    } else if (outcome) {
      message = rpcResult(id, { content: [{ type: "text", text: outcome.output }], isError: !outcome.ok });
    } else if (signal.aborted) {
      message = rpcResult(id, { content: [{ type: "text", text: ABORTED_TEXT }], isError: true });
    } else {
      message = rpcError(id, MCP_ERROR_CODES.internalError, describeError(failure));
    }

    if (!streaming) return writeJson(res, 200, message);
    if (message) writeEvent(res, message);
    res.end();
  }

  /**
   * Registers a running call under the id its client gave it, so a cancellation can find it, and
   * returns the function that removes it again. Clients that share a token and send no session
   * identifier can pick the same id; such calls are kept side by side and never refused.
   */
  private trackInFlight(key: string, call: InFlightCall): () => void {
    const calls = this.inFlight.get(key) ?? new Set<InFlightCall>();
    calls.add(call);
    this.inFlight.set(key, calls);
    return () => {
      calls.delete(call);
      if (calls.size === 0 && this.inFlight.get(key) === calls) this.inFlight.delete(key);
    };
  }

  /** Runs one call through the shared tool execution seam and returns its outcome. */
  private async executeTool(
    scope: ResolvedScope,
    tool: AgentToolSpec,
    call: ToolCallRequest & { signal: AbortSignal }
  ): Promise<ToolCallOutcome> {
    const run = async (executionContext: ToolExecutionContext): Promise<ToolCallOutcome> => {
      // A call cancelled before it started never reaches a hook or the tool.
      if (call.signal.aborted) throw new Error(ABORTED_TEXT);
      const outcome = (await executeToolCalls([call], executionContext)).outcomes[0];
      if (!outcome) throw new Error(ABORTED_TEXT);
      return outcome;
    };

    if (scope.kind === "daemon") {
      // External clients are independent of each other: each call is a turn of its own.
      return run({ tools: this.daemonTools, onEvent: () => {}, signal: this.shutdown.signal });
    }
    const bridge = scope.bridge;
    return tool.readOnly === true
      ? run(bridge.context)
      : runInMutationOrder(bridge, call.signal, () => run(bridge.context));
  }
}

function inFlightKey(clientKey: string, requestId: JsonRpcId): string {
  return `${clientKey}\n${typeof requestId}:${requestId}`;
}
