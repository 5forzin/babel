import { z } from "zod";

export const ProviderKindSchema = z.enum([
  "anthropic",
  "openai",
  "openrouter",
  "xai",
  "moonshot",
  "ollama",
  "custom-gateway",
  "claude-code",
  "codex",
  "opencode"
]);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const ProviderProtocolSchema = z.enum(["anthropic", "openai", "cli"]);
export type ProviderProtocol = z.infer<typeof ProviderProtocolSchema>;

export const RuntimeIdSchema = z.enum([
  "anthropic-api",
  "openai-api",
  "ollama-api",
  "custom-gateway",
  "claude-code",
  "codex",
  "opencode",
  "remote-node"
]);
export type RuntimeId = z.infer<typeof RuntimeIdSchema>;

export const TrustTierSchema = z.enum(["local", "trusted", "external-low-trust"]);
export type TrustTier = z.infer<typeof TrustTierSchema>;

export const EffortLevelSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type EffortLevel = z.infer<typeof EffortLevelSchema>;

export const PermissionModeSchema = z.enum(["review", "ask", "auto", "full"]);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const ProviderConfigSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  kind: ProviderKindSchema,
  protocol: ProviderProtocolSchema,
  baseUrl: z.string().max(1024).default(""),
  hasApiKey: z.boolean().default(false),
  apiKeyHint: z.string().max(32).nullable().optional(),
  enabled: z.boolean().default(true),
  trustTier: TrustTierSchema.default("trusted"),
  defaultModels: z.array(z.string().min(1)).default([]),
  customHeaders: z.record(z.string()).optional(),
  caCertPath: z.string().max(1024).nullable().optional(),
  allowInsecureTls: z.boolean().default(false),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export const ProviderUpsertSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  name: z.string().min(1).max(128),
  kind: ProviderKindSchema,
  protocol: ProviderProtocolSchema.optional(),
  baseUrl: z.string().max(1024).optional(),
  apiKey: z.string().max(4096).optional(),
  enabled: z.boolean().optional(),
  trustTier: TrustTierSchema.optional(),
  defaultModels: z.array(z.string().min(1)).optional(),
  customHeaders: z.record(z.string()).optional(),
  caCertPath: z.string().max(1024).nullable().optional(),
  allowInsecureTls: z.boolean().optional()
});
export type ProviderUpsertInput = z.infer<typeof ProviderUpsertSchema>;

export const CatalogModelSchema = z.object({
  id: z.string().min(1).max(256),
  label: z.string().min(1).max(256),
  providerId: z.string().min(1).max(128),
  provider: z.string().min(1),
  providerKind: ProviderKindSchema,
  kind: z.enum(["fixed", "auto"]),
  defaultRuntime: RuntimeIdSchema,
  allowedRuntimes: z.array(RuntimeIdSchema).optional(),
  trustTier: TrustTierSchema,
  description: z.string().max(2000).nullable().optional(),
  contextTokens: z.number().int().positive().nullable().optional(),
  maxContextTokens: z.number().int().positive().nullable().optional(),
  maxOutputTokens: z.number().int().positive().nullable().optional(),
  reasoningLevels: z.array(z.string()).optional(),
  supportsTools: z.boolean().optional(),
  supportsVision: z.boolean().optional()
});
export type CatalogModel = z.infer<typeof CatalogModelSchema>;

export const RuntimeSpecSchema = z.object({
  id: RuntimeIdSchema,
  version: z.string().min(1),
  protocol: z.enum(["stream-json", "http-sse", "remote-ws"]),
  available: z.boolean(),
  binaryPath: z.string().nullable().optional(),
  supportedProviders: z.array(z.string().min(1)).min(1)
});
export type RuntimeSpec = z.infer<typeof RuntimeSpecSchema>;

export const ModuleCapabilitySchema = z.enum([
  "provider",
  "tool",
  "knowledge-source",
  "library-pack",
  "automation-trigger",
  "automation-sink",
  "panel"
]);
export type ModuleCapability = z.infer<typeof ModuleCapabilitySchema>;

export const ModulePermissionSchema = z.enum([
  "network",
  "fs:read",
  "fs:write",
  "exec",
  "browser",
  "remote-nodes"
]);
export type ModulePermission = z.infer<typeof ModulePermissionSchema>;

export const SettingFieldSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.enum(["string", "secret", "boolean", "number", "select"]),
  description: z.string().optional(),
  required: z.boolean().optional(),
  defaultValue: z.union([z.string(), z.boolean(), z.number()]).optional(),
  options: z.array(z.object({ label: z.string(), value: z.string() })).optional()
});
export type SettingFieldDefinition = z.infer<typeof SettingFieldSchema>;

export const ModuleSummarySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string(),
  author: z.string().optional(),
  homepage: z.string().optional(),
  source: z.enum(["builtin", "user", "workspace"]),
  installPath: z.string().optional(),
  enabled: z.boolean(),
  capabilities: z.array(ModuleCapabilitySchema),
  permissions: z.array(ModulePermissionSchema).default([]),
  settingsSchema: z.array(SettingFieldSchema).default([]),
  settingsValues: z.record(z.union([z.string(), z.boolean(), z.number()])).default({}),
  toolCount: z.number().int().nonnegative().default(0),
  sourceCount: z.number().int().nonnegative().default(0),
  packItemCount: z.number().int().nonnegative().default(0),
  error: z.string().nullable().optional()
});
export type ModuleSummary = z.infer<typeof ModuleSummarySchema>;

export const LibraryItemKindSchema = z.enum([
  "component",
  "snippet",
  "template",
  "prompt",
  "reference"
]);
export type LibraryItemKind = z.infer<typeof LibraryItemKindSchema>;

export const LibraryItemSchema = z.object({
  id: z.string().min(1),
  packId: z.string().min(1).default("user-library"),
  title: z.string().min(1).max(200),
  description: z.string().max(2000).default(""),
  kind: LibraryItemKindSchema.default("component"),
  language: z.string().max(64).default("tsx"),
  framework: z.string().max(64).default("react"),
  tags: z.array(z.string().min(1).max(64)).default([]),
  code: z.string().min(1),
  usageNotes: z.string().max(4000).default(""),
  dependencies: z.array(z.string()).default([]),
  sourceRef: z.string().max(512).nullable().optional(),
  enabled: z.boolean().default(true),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type LibraryItem = z.infer<typeof LibraryItemSchema>;

export const PlaybookScopeSchema = z.enum(["global", "workspace", "domain"]);
export type PlaybookScope = z.infer<typeof PlaybookScopeSchema>;

export const PlaybookRuleSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(200),
  rule: z.string().min(1).max(4000),
  scope: PlaybookScopeSchema.default("global"),
  scopeTarget: z.string().max(512).nullable().optional(),
  domain: z.string().max(128).nullable().optional(),
  enabled: z.boolean().default(true),
  sourceMessageId: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type PlaybookRule = z.infer<typeof PlaybookRuleSchema>;

export const ToolLearningNoteSchema = z.object({
  id: z.string().min(1),
  toolName: z.string().min(1).max(160),
  note: z.string().min(1).max(2000),
  exampleInput: z.string().max(2000).nullable().optional(),
  successCount: z.number().int().nonnegative().default(1),
  enabled: z.boolean().default(true),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type ToolLearningNote = z.infer<typeof ToolLearningNoteSchema>;

export const KnowledgeSearchResultSchema = z.object({
  sourceId: z.string(),
  sourceName: z.string(),
  title: z.string(),
  snippet: z.string(),
  url: z.string().nullable().optional(),
  publishedAt: z.string().nullable().optional(),
  score: z.number().optional(),
  tags: z.array(z.string()).optional()
});
export type KnowledgeSearchResult = z.infer<typeof KnowledgeSearchResultSchema>;

export const NodeTransportSchema = z.enum(["ws", "wss", "ssh-tunnel", "tailscale", "relay"]);
export type NodeTransport = z.infer<typeof NodeTransportSchema>;

export const BabelPlanSchema = z.enum(["free", "plus", "pro"]);
export type BabelPlan = z.infer<typeof BabelPlanSchema>;

export const CloudAccountSchema = z.object({
  id: z.string(),
  email: z.string().email(),
  name: z.string(),
  role: z.enum(["user", "admin"]).default("user"),
  plan: BabelPlanSchema.default("free"),
  relayNodeLimit: z.number().int().nonnegative(),
  cloudSyncEnabled: z.boolean(),
  cloudAutomationsEnabled: z.boolean(),
  voiceEnabled: z.boolean().default(false),
  createdAt: z.string()
});
export type CloudAccount = z.infer<typeof CloudAccountSchema>;

export const CloudRegistryItemSchema = z.object({
  id: z.string(),
  slug: z.string(),
  packId: z.string(),
  title: z.string(),
  description: z.string(),
  kind: LibraryItemKindSchema.default("component"),
  language: z.string().default("tsx"),
  framework: z.string().default("react"),
  tags: z.array(z.string()).default([]),
  code: z.string().nullable().optional(),
  previewHtml: z.string().nullable().optional(),
  usageNotes: z.string().default(""),
  dependencies: z.array(z.string()).default([]),
  requiredPlan: BabelPlanSchema.default("free"),
  locked: z.boolean().default(false),
  authorName: z.string().default("Babel"),
  downloads: z.number().int().nonnegative().default(0),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type CloudRegistryItem = z.infer<typeof CloudRegistryItemSchema>;

export const PairingPayloadSchema = z.object({
  name: z.string().min(1),
  endpoint: z.string().min(1),
  transport: NodeTransportSchema.default("ws"),
  authToken: z.string().default(""),
  sshTarget: z.string().optional(),
  defaultWorkspace: z.string().optional(),
  nodeId: z.string().optional()
});
export type PairingPayload = z.infer<typeof PairingPayloadSchema>;

export function encodePairingLink(payload: PairingPayload): string {
  const json = JSON.stringify(payload);
  const b64 = Buffer.from(json, "utf8").toString("base64url");
  return `babel-pair://${b64}`;
}

export function decodePairingLink(raw: string): PairingPayload {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("babel-pair://")) {
    throw new Error("Invalid pairing code (must start with babel-pair://).");
  }
  const b64 = trimmed.slice("babel-pair://".length).trim();
  const parsed = JSON.parse(Buffer.from(b64, "base64url").toString("utf8")) as unknown;
  return PairingPayloadSchema.parse(parsed);
}

export const NodeStatusSchema = z.enum(["online", "offline", "connecting", "error"]);
export type NodeStatus = z.infer<typeof NodeStatusSchema>;

export const NodeTelemetrySchema = z.object({
  hostname: z.string().optional(),
  platform: z.string().optional(),
  arch: z.string().optional(),
  cpuCores: z.number().int().positive().optional(),
  cpuLoadPct: z.number().min(0).max(100).optional(),
  memUsedMb: z.number().nonnegative().optional(),
  memTotalMb: z.number().positive().optional(),
  uptimeSec: z.number().nonnegative().optional(),
  workspaces: z.array(z.string()).optional(),
  availableRuntimes: z.array(z.string()).optional()
});
export type NodeTelemetry = z.infer<typeof NodeTelemetrySchema>;

export const RemoteNodeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(128),
  endpoint: z.string().min(1).max(512),
  transport: NodeTransportSchema.default("ws"),
  sshTarget: z.string().max(256).nullable().optional(),
  status: NodeStatusSchema.default("offline"),
  isLocal: z.boolean().default(false),
  defaultWorkspace: z.string().max(1024).nullable().optional(),
  telemetry: NodeTelemetrySchema.nullable().optional(),
  lastSeenAt: z.string().nullable().optional(),
  lastError: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type RemoteNodeRecord = z.infer<typeof RemoteNodeSchema>;

export const AutomationTriggerKindSchema = z.enum([
  "manual",
  "interval",
  "cron",
  "file-watch",
  "git-event",
  "webhook"
]);
export type AutomationTriggerKind = z.infer<typeof AutomationTriggerKindSchema>;

export const AutomationSpecSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(160),
  description: z.string().max(1000).default(""),
  enabled: z.boolean().default(true),
  triggerKind: AutomationTriggerKindSchema,
  triggerConfig: z.record(z.unknown()).default({}),
  prompt: z.string().min(1).max(16000),
  workspaceDir: z.string().max(1024).default(""),
  nodeId: z.string().min(1).default("local"),
  modelId: z.string().min(1).max(256),
  effort: EffortLevelSchema.default("medium"),
  permissionMode: PermissionModeSchema.default("ask"),
  libraryPackIds: z.array(z.string()).default([]),
  knowledgeSourceIds: z.array(z.string()).default([]),
  sinkIds: z.array(z.string()).default([]),
  lastRunAt: z.string().nullable().optional(),
  lastRunStatus: z.enum(["idle", "running", "succeeded", "failed"]).default("idle"),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type AutomationSpec = z.infer<typeof AutomationSpecSchema>;

export const AutomationRunSchema = z.object({
  id: z.string().min(1),
  automationId: z.string().min(1),
  triggerReason: z.string(),
  status: z.enum(["running", "succeeded", "failed"]),
  nodeId: z.string(),
  modelId: z.string(),
  outputText: z.string().default(""),
  errorText: z.string().nullable().optional(),
  startedAt: z.string(),
  finishedAt: z.string().nullable().optional(),
  durationMs: z.number().int().nonnegative().nullable().optional()
});
export type AutomationRun = z.infer<typeof AutomationRunSchema>;

export const BootstrapManifestSchema = z.object({
  schemaVersion: z.literal(2),
  appName: z.literal("Babel"),
  generatedAt: z.string(),
  minAppVersion: z.string(),
  endpoints: z.object({
    apiUrl: z.string(),
    wsUrl: z.string(),
    mcpUrl: z.string()
  }),
  providers: z.array(ProviderConfigSchema),
  providerSummary: z.object({
    configuredCount: z.number().int().nonnegative(),
    enabledCount: z.number().int().nonnegative(),
    modelCount: z.number().int().nonnegative()
  }),
  runtimes: z.record(RuntimeSpecSchema),
  models: z.array(CatalogModelSchema),
  modules: z.array(ModuleSummarySchema),
  nodes: z.array(RemoteNodeSchema),
  features: z.record(z.boolean())
});
export type BootstrapManifest = z.infer<typeof BootstrapManifestSchema>;

export const HandoffPacketSchema = z.object({
  parentSessionId: z.string(),
  sourceRuntime: RuntimeIdSchema,
  sourceModel: z.string(),
  targetRuntime: RuntimeIdSchema,
  targetModel: z.string(),
  createdAt: z.string(),
  summary: z.string(),
  decisions: z.array(z.string()),
  touchedFiles: z.array(z.string()),
  openQuestions: z.array(z.string()),
  gitBranch: z.string().nullable().optional(),
  gitDiffStat: z.string().optional()
});
export type HandoffPacket = z.infer<typeof HandoffPacketSchema>;

/**
 * Answer to a permission request: allow this call once, allow it and remember the approval for the
 * rest of the session, or refuse it.
 */
export const PermissionDecisionSchema = z.enum(["allow", "always", "deny"]);
export type PermissionDecision = z.infer<typeof PermissionDecisionSchema>;

/** Body of `POST /api/sessions/:id/permissions/:requestId`. */
export const PermissionResolutionSchema = z.object({
  decision: PermissionDecisionSchema,
  /** Shown to the model when the call is refused. */
  reason: z.string().max(2000).optional()
});
export type PermissionResolution = z.infer<typeof PermissionResolutionSchema>;

/**
 * A tool call that waits for a person to approve it. Announced by a `permission.request` event and
 * listed by `GET /api/sessions/:id/permissions` until it is answered or its turn ends.
 */
export interface PendingPermissionRequest {
  requestId: string;
  sessionId: string;
  /** Name of the tool as the runtime knows it, for example `babel_shell_exec` or `Bash`. */
  toolName: string;
  /** One line that identifies the call: the command, or the path of the file. */
  inputSummary: string;
  /** Longer preview of the call, when there is more to show than the summary. */
  detail?: string;
  /** False when the call must be approved every time, as for a compound shell command. */
  canAlwaysAllow: boolean;
  createdAt: string;
}

/**
 * Options of a turn request (`POST /api/sessions/:id/turns`) that concern permission prompts.
 */
export interface TurnPermissionOptions {
  /**
   * True when the client shows permission requests to a person and answers them. Defaults to
   * false: a call that needs approval is then refused at once, so a turn nobody watches (a headless
   * run, an automation, an external MCP client) never waits for an answer.
   */
  interactivePermissions?: boolean;
}

export type NormalizedAgentEvent =
  | { type: "session.init"; sessionId: string; runtimeSessionId?: string; runtime: RuntimeId; model: string; nodeId?: string; tools?: string[] }
  | { type: "status"; status: "connecting" | "thinking" | "streaming" | "running_tool" | "idle"; detail?: string }
  | { type: "thinking.delta"; text: string }
  | { type: "text.delta"; text: string }
  | { type: "tool.start"; callId: string; name: string; inputSummary: string; nodeId?: string }
  | { type: "tool.end"; callId: string; name: string; ok: boolean; durationMs?: number; outputSummary?: string; nodeId?: string }
  | { type: "subagent.progress"; taskId: string; nodeId: string; nodeName: string; status: "running" | "done" | "error"; detail: string }
  | { type: "diff.preview"; filePath: string; additions: number; deletions: number; unifiedDiff: string }
  | { type: "usage.update"; inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; costUsd?: number; ttftMs?: number; durationMs?: number; contextWindow?: number }
  | { type: "turn.complete"; stopReason: string; resultText?: string; runtimeSessionId?: string; structuredOutput?: unknown }
  | { type: "permission.request"; requestId: string; sessionId: string; toolName: string; inputSummary: string; detail?: string; canAlwaysAllow: boolean }
  | { type: "permission.resolved"; requestId: string; sessionId: string; decision: PermissionDecision }
  | { type: "error"; code: string; message: string; recoverable: boolean };

/**
 * Stop reasons assigned by Babel itself. Any other `stopReason` is passed through unchanged from
 * the model provider.
 */
export const BABEL_STOP_REASONS = {
  /** The tool-round limit was reached before the model finished. */
  maxToolRounds: "max_tool_rounds",
  /** A token or USD budget was reached and the turn was stopped. */
  budgetExceeded: "budget_exceeded",
  /** A result satisfying the requested output schema was accepted. */
  structuredOutput: "structured_output",
  /** An output schema was requested but the turn ended without an accepted result. */
  structuredOutputMissing: "structured_output_missing"
} as const;

export interface WorkspaceGitInfo {
  path: string;
  isGitRepo: boolean;
  org: string | null;
  repo: string | null;
  branch: string | null;
  isWorktree: boolean;
  changedFiles: Array<{
    status: string;
    path: string;
    additions: number;
    deletions: number;
  }>;
  diffStat: string;
}

export interface SecretFinding {
  ruleId: string;
  label: string;
  severity: "high" | "medium";
  matchPreview: string;
  index: number;
}

export interface BrowserActionRequest {
  action: "navigate" | "back" | "forward" | "reload" | "click" | "type" | "scroll" | "snapshot" | "console" | "screenshot";
  url?: string;
  selector?: string;
  text?: string;
  deltaY?: number;
}

export interface BrowserActionResult {
  ok: boolean;
  url?: string;
  title?: string;
  snapshot?: string;
  consoleLogs?: Array<{ level: string; text: string; timestamp: string }>;
  screenshotBase64?: string;
  error?: string;
}
