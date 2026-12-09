import type { EffortLevel, NormalizedAgentEvent, PermissionMode, ProviderProtocol, RuntimeId } from "@babel-harness/contracts";

export interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AgentToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<{ ok: boolean; output: string }>;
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
  signal?: AbortSignal;
  onEvent: (event: NormalizedAgentEvent) => void;
}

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
  costUsd?: number;
  ttftMs?: number;
  durationMs: number;
  contextWindow?: number;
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
