import type { EffortLevel, NormalizedAgentEvent, PermissionMode, ProviderProtocol, RuntimeId } from "@babel-harness/contracts";

export interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
  /**
   * Set on context that stands in for conversation which is no longer replayed, such as the
   * request that opened the session or a compaction summary. An adapter that replays only part of
   * `history` keeps pinned entries.
   */
  pinned?: boolean;
}

/** One message of the conversation an HTTP adapter sends: plain text under a single role. */
export interface FoldedConversationMessage {
  role: "user" | "assistant";
  content: string;
}

/**
 * The conversation an HTTP adapter sends to its provider: the prior messages followed by the
 * prompt, each trimmed, empty ones dropped, and neighbours of the same role joined by a blank line
 * so that the roles strictly alternate.
 */
export function foldConversation(
  history: readonly ConversationMessage[] | undefined,
  prompt: string
): FoldedConversationMessage[] {
  const folded: FoldedConversationMessage[] = [];
  for (const message of [...(history ?? []), { role: "user" as const, content: prompt }]) {
    const content = wellFormedText(message.content).trim();
    if (!content) continue;
    const previous = folded[folded.length - 1];
    if (previous && previous.role === message.role) {
      previous.content = `${previous.content}\n\n${content}`;
    } else {
      folded.push({ role: message.role, content });
    }
  }
  return folded;
}

export interface AgentToolContext {
  /** Fires when the owning turn is cancelled or times out; long-running tools must stop promptly. */
  signal?: AbortSignal;
}

export interface AgentToolDiffPreview {
  filePath: string;
  additions: number;
  deletions: number;
  unifiedDiff: string;
}

export interface AgentToolResult {
  ok: boolean;
  output: string;
  /** Structured preview of a file mutation; adapters forward it to clients as a `diff.preview` event. */
  diff?: AgentToolDiffPreview;
}

export interface AgentToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /**
   * Declares that the tool only observes state. Read-only calls issued back to back in one model
   * response run concurrently; every other call runs strictly in sequence. Defaults to false, so a
   * tool that does not declare itself is always treated as mutating.
   */
  readOnly?: boolean;
  execute: (args: Record<string, unknown>, ctx?: AgentToolContext) => Promise<AgentToolResult>;
}

/** One tool invocation requested by the model, as handed to the shared tool execution seam. */
export interface ToolCallRequest {
  /** Provider-issued identifier that pairs `tool.start`, `tool.end` and the tool result. */
  callId: string;
  name: string;
  args: Record<string, unknown>;
  /** Set when the provider sent arguments that were not a JSON object; `args` then holds `{ raw }`. */
  argsParseError?: string;
  /**
   * Cancels this call alone. When set, hooks and the tool receive it in place of the signal of the
   * execution context, so it must also fire when the turn itself is aborted. Used by callers that
   * take calls one at a time from a remote client, such as the MCP endpoint.
   */
  signal?: AbortSignal;
}

export interface ToolHookInfo {
  call: ToolCallRequest;
  tool: AgentToolSpec;
  signal?: AbortSignal;
}

export type ToolGateDecision = { allow: true } | { allow: false; reason: string };

/**
 * Extension points of the shared tool execution seam. They apply wherever Babel executes a tool:
 * every tool of the HTTP runtimes, and the Babel tools a Claude CLI turn calls over its MCP
 * bridge. The built-in tools of the Claude CLI are executed by the CLI and never reach the seam.
 */
export interface ToolExecutionHooks {
  /**
   * Runs before every call that resolves to a registered tool. Returning `{ allow: false }` skips
   * execution and hands `reason` to the model as the failed tool result; returning nothing allows
   * the call. A hook that throws blocks the call. May run concurrently for read-only calls.
   */
  beforeToolExecute?: (info: ToolHookInfo) => ToolGateDecision | void | Promise<ToolGateDecision | void>;
  /**
   * Runs once per turn, immediately before the first call to a tool that is not read-only and
   * after `beforeToolExecute` allowed it. If it throws, that call is blocked and the hook runs
   * again before the next mutating call.
   */
  onBeforeFirstMutation?: (info: ToolHookInfo) => void | Promise<void>;
}

/** Default name under which the Claude CLI registers Babel's MCP endpoint. */
export const DEFAULT_MCP_BRIDGE_SERVER_NAME = "babel";

/**
 * Babel's MCP endpoint as offered to one Claude CLI turn. The token is valid for that turn only.
 */
export interface McpBridgeConfig {
  /** Streamable HTTP endpoint on the loopback interface, for example `http://127.0.0.1:8780/mcp`. */
  url: string;
  /** Bearer token the endpoint accepts until the turn ends. */
  token: string;
  /**
   * Name the CLI registers the server under; its tools are then called `mcp__<serverName>__<tool>`.
   * Letters, digits, `_` and `-` only. Defaults to `DEFAULT_MCP_BRIDGE_SERVER_NAME`.
   */
  serverName?: string;
  /**
   * Name of the bridge tool that answers the turn's permission prompts, as registered on the
   * bridge (without the MCP prefix). When set, the Claude CLI asks this tool before it runs a call
   * that needs approval in the turn's permission mode. When absent, nobody can be asked and such a
   * call is denied at once.
   */
  permissionPromptTool?: string;
}

/** Name under which the Claude CLI exposes the tool `toolName` of the MCP server `serverName`. */
export function mcpToolName(serverName: string, toolName: string): string {
  return `mcp__${serverName}__${toolName}`;
}

export interface AdapterRunInput {
  sessionId: string;
  runtimeSessionId?: string;
  runtime: RuntimeId;
  protocol: ProviderProtocol;
  modelId: string;
  upstreamModelId?: string;
  prompt: string;
  history?: ConversationMessage[];
  systemContext?: string;
  workspaceDir: string;
  effort?: EffortLevel;
  permissionMode?: PermissionMode;
  maxOutputTokens?: number;
  contextTokens?: number;
  enableTools?: boolean;
  tools?: AgentToolSpec[];
  maxToolRounds?: number;
  baseUrl: string;
  apiKey: string;
  customHeaders?: Record<string, string>;
  caCertPath?: string;
  allowInsecureTls?: boolean;
  cliBinaryPath?: string;
  /**
   * JSON Schema (supported subset, object root) that the final answer must satisfy. The accepted
   * value is returned as `structuredOutput`.
   */
  outputSchema?: Record<string, unknown>;
  /** Spend cap in USD. Only runtimes that report USD cost (the Claude CLI) can enforce it. */
  maxBudgetUsd?: number;
  /**
   * Cap on the turn's total tokens (input + output + cache read + cache write), enforced by the
   * HTTP adapters between model requests.
   */
  maxBudgetTokens?: number;
  /**
   * Extension points of the shared tool execution seam, read by the HTTP adapters. The Claude CLI
   * adapter does not read them: the Babel tools of a CLI turn are executed by the daemon's MCP
   * bridge, which carries its own hooks.
   */
  toolHooks?: ToolExecutionHooks;
  /**
   * Babel's MCP endpoint for this turn. The Claude CLI runtime connects to it as its only MCP
   * server and reaches Babel's own tools through it. HTTP runtimes ignore it: Babel executes their
   * tools itself.
   */
  mcpBridge?: McpBridgeConfig;
  signal?: AbortSignal;
  onEvent: (event: NormalizedAgentEvent) => void;
}

/**
 * Token accounting shared by every adapter. All counters are summed over every model request
 * issued during the turn (one request per tool round):
 * - `inputTokens`: prompt tokens billed at the regular input rate (cache hits and cache writes excluded).
 * - `cacheReadTokens` / `cacheWriteTokens`: prompt tokens served from / written to the provider prompt cache.
 * - `lastPromptTokens`: full prompt size (input + cache read + cache write) of the final request only,
 *   i.e. how much of the context window the conversation occupied when the turn ended.
 */
export interface AdapterRunResult {
  runtime: RuntimeId;
  runtimeSessionId?: string;
  text: string;
  thinking: string;
  stopReason: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  lastPromptTokens?: number;
  costUsd?: number;
  ttftMs?: number;
  durationMs: number;
  contextWindow?: number;
  /** Value accepted against `outputSchema`; absent when no schema was set or nothing was accepted. */
  structuredOutput?: unknown;
}

export interface RequestUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export function emptyRequestUsage(): RequestUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

/**
 * Accumulates per-request usage snapshots into turn totals. Providers report usage cumulatively
 * within a single streamed response, so each request is tracked as a snapshot and committed once.
 */
export class TurnUsageAccumulator {
  inputTokens = 0;
  outputTokens = 0;
  cacheReadTokens = 0;
  cacheWriteTokens = 0;
  lastPromptTokens = 0;

  /** Every token the turn has consumed so far: input, output, cache reads and cache writes. */
  get totalTokens(): number {
    return this.inputTokens + this.outputTokens + this.cacheReadTokens + this.cacheWriteTokens;
  }

  commitRequest(usage: RequestUsage): void {
    this.inputTokens += usage.inputTokens;
    this.outputTokens += usage.outputTokens;
    this.cacheReadTokens += usage.cacheReadTokens;
    this.cacheWriteTokens += usage.cacheWriteTokens;
    const promptTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
    if (promptTokens > 0) this.lastPromptTokens = promptTokens;
  }
}

export function readTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

const EFFORT_TARGET_MAX_TOKENS: Record<EffortLevel, number> = {
  low: 8192,
  medium: 16384,
  high: 32768,
  xhigh: 49152,
  max: 65536
};

const FALLBACK_MAX_TOKEN_STEPS = [32768, 16384, 8192, 4096];

export function resolveMaxOutputTokens(
  effort: EffortLevel = "high",
  maxOutputTokens?: number | null,
  contextTokens?: number | null
): number {
  let target = EFFORT_TARGET_MAX_TOKENS[effort] ?? 32768;
  if (typeof maxOutputTokens === "number" && maxOutputTokens > 0) {
    target = Math.min(target, maxOutputTokens);
  }
  if (typeof contextTokens === "number" && contextTokens > 0) {
    target = Math.min(target, Math.floor(contextTokens * 0.5));
  }
  return Math.max(2048, Math.floor(target));
}

export function extractLowerMaxTokensCeiling(errDetail: string, attempted: number): number | null {
  if (!/max[_ ]?tokens|max_completion_tokens|output[_ ]?tokens|too large|exceed|range|maximum/i.test(errDetail)) {
    return null;
  }
  const matches = errDetail.match(/\b(\d{4,6})\b/g);
  if (matches) {
    const parsed = matches
      .map((n) => Number.parseInt(n, 10))
      .filter((n) => Number.isFinite(n) && n >= 1024 && n < attempted);
    if (parsed.length > 0) return Math.max(...parsed);
  }
  for (const step of FALLBACK_MAX_TOKEN_STEPS) {
    if (step < attempted) return step;
  }
  return null;
}

export function summarizeToolArgs(args: Record<string, unknown>): string {
  for (const key of ["query", "path", "file_path", "url", "command", "nodeId", "title", "selector"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim().slice(0, 140);
    }
  }
  return JSON.stringify(args).slice(0, 120);
}

/**
 * Upper bound for a single tool result forwarded to the model. Sized above the largest
 * self-limited workspace tool output (`babel_fs_read` at maxChars 64000 plus its truncation
 * marker) so the per-tool markers are never cut off by this safety net.
 */
export const MAX_TOOL_RESULT_CHARS = 72_000;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * `text` with every half of a surrogate pair that lost its other half replaced by U+FFFD. Text cut
 * at a fixed length can end in one, and a provider rejects a request body that contains one.
 */
export function wellFormedText(text: string): string {
  LONE_SURROGATE.lastIndex = 0;
  return LONE_SURROGATE.test(text) ? text.replace(LONE_SURROGATE, "\uFFFD") : text;
}

/** The first `maxChars` characters of `text`, never ending inside a surrogate pair. */
export function leadingChars(text: string, maxChars: number): string {
  const limit = Math.max(0, Math.floor(maxChars));
  if (text.length <= limit) return text;
  return text.slice(0, isHighSurrogate(text.charCodeAt(limit - 1)) ? limit - 1 : limit);
}

/**
 * Bounds text to `maxChars` by keeping the head and the tail and stating exactly how much was
 * removed in between. Never truncates silently, and never cuts inside a surrogate pair.
 */
export function clampHeadTail(text: string, maxChars: number, tailShare = 0.5): string {
  if (text.length <= maxChars) return text;
  const budget = Math.max(0, maxChars);
  const tailChars = Math.min(budget, Math.max(0, Math.floor(budget * tailShare)));
  const headChars = budget - tailChars;
  const headEnd = isHighSurrogate(text.charCodeAt(headChars - 1)) ? headChars - 1 : headChars;
  const tailStart = text.length - tailChars + (isLowSurrogate(text.charCodeAt(text.length - tailChars)) ? 1 : 0);
  const tail = tailChars > 0 ? text.slice(tailStart) : "";
  return `${text.slice(0, headEnd)}\n[... ${tailStart - headEnd} chars omitted ...]\n${tail}`;
}
