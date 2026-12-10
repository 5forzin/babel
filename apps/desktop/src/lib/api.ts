import type {
  AutomationRun,
  AutomationSpec,
  BabelPlan,
  BootstrapManifest,
  CatalogModel,
  CloudAccount,
  CloudRegistryItem,
  EffortLevel,
  HandoffPacket,
  KnowledgeSearchResult,
  LibraryItem,
  ModuleSummary,
  NormalizedAgentEvent,
  PendingPermissionRequest,
  PermissionDecision,
  PermissionMode,
  PlaybookRule,
  ProviderConfig,
  ProviderUpsertInput,
  RemoteNodeRecord,
  RuntimeId,
  ToolLearningNote,
  WorkspaceGitInfo
} from "@babel-harness/contracts";

export interface CloudStatus {
  hubUrl: string;
  signedIn: boolean;
  account: CloudAccount | null;
  lastSyncedAt: string | null;
}

export interface UserProfile {
  name: string;
  workspaceName: string;
  defaultWorkspaceDir: string;
  defaultModelId: string;
  permissionMode: PermissionMode;
  theme: "dark" | "light";
  onboarded: boolean;
}

export interface StoredToolCall {
  callId: string;
  name: string;
  inputSummary: string;
  ok?: boolean;
  durationMs?: number;
  outputSummary?: string;
}

export interface ProjectRecord {
  id: string;
  name: string;
  rootDir: string;
  nodeId: string;
  defaultModelId: string | null;
  defaultPermissionMode: PermissionMode | null;
  instructions: string;
  libraryPackIds: string[];
  color: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionRecord {
  id: string;
  title: string;
  workspaceDir: string;
  projectId: string | null;
  nodeId: string;
  modelId: string;
  runtime: RuntimeId;
  runtimeSessionId: string | null;
  effort: EffortLevel;
  permissionMode: PermissionMode;
  pinned: boolean;
  unread: boolean;
  archivedAt: string | null;
  gitRepo: string | null;
  gitBranch: string | null;
  /**
   * Message at which the history replayed to the model starts; null replays from the first one.
   * Absent on a daemon that predates history compaction.
   */
  historyFloorMessageId?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Outcome of compacting a session. `compactedMessages` is 0 when there was nothing to compact. */
export interface SessionCompaction {
  session: SessionRecord;
  compactedMessages: number;
  summaryPreview: string;
}

/**
 * What undo and redo can do for a session right now. Checkpoints of the workspace files exist for
 * local git repositories only; `supported` is false, with the reason, for any other session.
 */
export interface CheckpointStatus {
  supported: boolean;
  reason?: string;
  /** What checkpoints do not cover, in a sentence to show next to the actions. */
  limits: string;
  canUndo: boolean;
  canRedo: boolean;
  undoCount: number;
  redoCount: number;
  /** Prompt of the turn the next undo reverts. */
  latestUndoPrompt?: string;
}

/** Outcome of a redo: the files that were written or removed, and what can be done next. */
export interface RedoResult {
  ok: true;
  seq: number;
  changedFiles: string[];
  canUndo: boolean;
  canRedo: boolean;
}

/** Outcome of an undo, which also returns the prompt of the reverted turn. */
export interface UndoResult extends RedoResult {
  restoredPrompt: string;
}

export interface VoiceOption {
  id: string;
  label: string;
  description: string;
}

export interface VoiceModelOption {
  id: string;
  label: string;
  description: string;
}

export interface PublicVoiceConfig {
  hasApiKey: boolean;
  keySource: "vault" | "env" | "none";
  keyHint: string;
  dictationModel: string;
  liveModel: string;
  liveVoice: string;
  dictationClean: boolean;
  availableVoices: VoiceOption[];
  availableDictationModels: VoiceModelOption[];
  availableLiveModels: VoiceModelOption[];
}

export interface TranscribeAudioResult {
  ok: true;
  text: string;
  model: string;
  durationMs: number;
  usage: {
    promptTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
}

export interface MessageRecord {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  content: string;
  thinking: string;
  modelId: string | null;
  runtime: RuntimeId | null;
  toolCalls: StoredToolCall[];
  usage: {
    /** Prompt tokens billed at the regular rate; cache reads and cache writes are counted apart. */
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    durationMs?: number;
    costUsd?: number;
    stopReason?: string;
  } | null;
  handoff: HandoffPacket | null;
  createdAt: string;
}

export function getApiBase(): string {
  if (window.babelDesktop?.serverUrl) return window.babelDesktop.serverUrl;
  return "";
}

export function getWsBase(): string {
  if (window.babelDesktop?.serverUrl) {
    return window.babelDesktop.serverUrl.replace(/^http/, "ws");
  }
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}`;
}

export function getAuthHeaders(): Record<string, string> {
  const token = window.babelDesktop?.apiToken;
  return token ? { authorization: `Bearer ${token}` } : {};
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${getApiBase()}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...getAuthHeaders(),
      ...(init?.headers ?? {})
    }
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export const babelApi = {
  bootstrap: () =>
    apiJson<{
      manifest: BootstrapManifest;
      profile: UserProfile;
      cloud: CloudStatus;
      browserState: { connected: boolean; url: string; title: string };
      voice?: PublicVoiceConfig;
    }>("/api/bootstrap"),
  updateProfile: (patch: Partial<UserProfile>) =>
    apiJson<{ profile: UserProfile }>("/api/profile", { method: "PATCH", body: JSON.stringify(patch) }),

  getVoiceConfig: () => apiJson<{ voice: PublicVoiceConfig }>("/api/voice/config"),
  updateVoiceConfig: (patch: {
    apiKey?: string;
    clearApiKey?: boolean;
    dictationModel?: string;
    liveModel?: string;
    liveVoice?: string;
    dictationClean?: boolean;
  }) =>
    apiJson<{ voice: PublicVoiceConfig }>("/api/voice/config", {
      method: "PATCH",
      body: JSON.stringify(patch)
    }),
  transcribeAudio: (input: { audioBase64: string; mimeType?: string; model?: string; clean?: boolean }) =>
    apiJson<TranscribeAudioResult>("/api/audio/transcribe", {
      method: "POST",
      body: JSON.stringify(input)
    }),
  appendVoiceTranscript: (sessionId: string, input: { userText: string; assistantText: string; modelId?: string }) =>
    apiJson<{ ok: boolean; messages: MessageRecord[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/voice-transcript`, {
      method: "POST",
      body: JSON.stringify(input)
    }),

  cloudStatus: () => apiJson<{ cloud: CloudStatus }>("/api/cloud/status"),
  cloudSetHubUrl: (hubUrl: string) =>
    apiJson<{ cloud: CloudStatus }>("/api/cloud/hub-url", { method: "PATCH", body: JSON.stringify({ hubUrl }) }),
  cloudRegister: (email: string, password: string, name: string) =>
    apiJson<{ cloud: CloudStatus }>("/api/cloud/register", { method: "POST", body: JSON.stringify({ email, password, name }) }),
  cloudLogin: (email: string, password: string) =>
    apiJson<{ cloud: CloudStatus }>("/api/cloud/login", { method: "POST", body: JSON.stringify({ email, password }) }),
  cloudLogout: () => apiJson<{ cloud: CloudStatus }>("/api/cloud/logout", { method: "POST", body: "{}" }),
  cloudRedeem: (code: string) =>
    apiJson<{ cloud: CloudStatus }>("/api/cloud/redeem", { method: "POST", body: JSON.stringify({ code }) }),
  cloudCheckout: (plan: "plus" | "pro") =>
    apiJson<{ checkoutUrl: string | null; message?: string }>("/api/cloud/checkout", { method: "POST", body: JSON.stringify({ plan }) }),
  cloudRegistry: (q = "") =>
    apiJson<{ items: CloudRegistryItem[]; viewerPlan: BabelPlan }>(`/api/cloud/registry${q ? `?q=${encodeURIComponent(q)}` : ""}`),
  cloudInstall: (id: string) =>
    apiJson<{ item: LibraryItem }>("/api/cloud/registry/install", { method: "POST", body: JSON.stringify({ id }) }),
  cloudPublish: (libraryItemId: string, requiredPlan: BabelPlan = "free") =>
    apiJson<{ item: CloudRegistryItem }>("/api/cloud/registry/publish", { method: "POST", body: JSON.stringify({ libraryItemId, requiredPlan }) }),
  cloudSync: () =>
    apiJson<{ pushedLibrary: number; pushedPlaybooks: number; pulledLibrary: number; pulledPlaybooks: number; syncedAt: string; cloud: CloudStatus }>("/api/cloud/sync", { method: "POST", body: "{}" }),
  cloudCreateRelayNode: (name: string, defaultWorkspace?: string) =>
    apiJson<{
      nodeId: string;
      shortCode: string;
      expiresAt: string;
      installLinux: string;
      installWindows: string;
      pairingLink: string;
      nodeCommand: string;
      nodes: RemoteNodeRecord[];
    }>("/api/cloud/relay/create", {
      method: "POST",
      body: JSON.stringify({ name, defaultWorkspace })
    }),
  pairNodeFromCode: (pairingLink: string) =>
    apiJson<{ node: RemoteNodeRecord; nodes: RemoteNodeRecord[] }>("/api/nodes/pair-code", {
      method: "POST",
      body: JSON.stringify({ pairingLink })
    }),

  upsertProvider: (input: ProviderUpsertInput) =>
    apiJson<{ provider: ProviderConfig; manifest: BootstrapManifest }>("/api/providers", {
      method: "POST",
      body: JSON.stringify(input)
    }),
  deleteProvider: (id: string) =>
    apiJson<{ ok: boolean; manifest: BootstrapManifest }>(`/api/providers/${encodeURIComponent(id)}`, { method: "DELETE" }),
  testProvider: (id: string) =>
    apiJson<{ ok: boolean; detail: string; modelCount?: number }>(`/api/providers/${encodeURIComponent(id)}/test`, {
      method: "POST"
    }),

  listModules: () =>
    apiJson<{
      modules: ModuleSummary[];
      userModulesDir: string;
      knowledgeSources: Array<{ id: string; moduleId: string; name: string; description: string; domain: string }>;
      sinks: Array<{ id: string; moduleId: string; name: string; description: string }>;
    }>("/api/modules"),
  reloadModules: () => apiJson<{ modules: ModuleSummary[] }>("/api/modules/reload", { method: "POST" }),
  updateModule: (id: string, patch: { enabled?: boolean; settings?: Record<string, string | boolean | number> }) =>
    apiJson<{ module: ModuleSummary; modules: ModuleSummary[] }>(`/api/modules/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch)
    }),

  listLibrary: (q = "", packId?: string) => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (packId) params.set("packId", packId);
    const qs = params.toString();
    return apiJson<{ items: LibraryItem[] }>(`/api/library${qs ? `?${qs}` : ""}`);
  },
  saveLibraryItem: (input: Partial<LibraryItem> & { title: string; code: string }) =>
    apiJson<{ item: LibraryItem }>("/api/library", { method: "POST", body: JSON.stringify(input) }),
  updateLibraryItem: (id: string, patch: Partial<LibraryItem>) =>
    apiJson<{ item: LibraryItem }>(`/api/library/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteLibraryItem: (id: string) =>
    apiJson<{ ok: boolean }>(`/api/library/${encodeURIComponent(id)}`, { method: "DELETE" }),
  importLibraryFolder: (folderPath: string, packId?: string, tags?: string[]) =>
    apiJson<{ importedCount: number; items: LibraryItem[] }>("/api/library/import-folder", {
      method: "POST",
      body: JSON.stringify({ folderPath, packId, tags })
    }),

  listPlaybooks: () => apiJson<{ playbooks: PlaybookRule[]; toolNotes: ToolLearningNote[] }>("/api/playbooks"),
  savePlaybook: (input: { title: string; rule: string; scope?: "global" | "workspace" | "domain"; scopeTarget?: string | null; domain?: string | null }) =>
    apiJson<{ playbook: PlaybookRule }>("/api/playbooks", { method: "POST", body: JSON.stringify(input) }),
  updatePlaybook: (id: string, patch: Partial<PlaybookRule>) =>
    apiJson<{ playbook: PlaybookRule }>(`/api/playbooks/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deletePlaybook: (id: string) =>
    apiJson<{ ok: boolean }>(`/api/playbooks/${encodeURIComponent(id)}`, { method: "DELETE" }),
  saveToolNote: (input: { toolName: string; note: string; exampleInput?: string }) =>
    apiJson<{ toolNote: ToolLearningNote }>("/api/tool-notes", { method: "POST", body: JSON.stringify(input) }),
  deleteToolNote: (id: string) =>
    apiJson<{ ok: boolean }>(`/api/tool-notes/${encodeURIComponent(id)}`, { method: "DELETE" }),

  research: (query: string, sources?: string[]) =>
    apiJson<{ results: KnowledgeSearchResult[] }>("/api/research", {
      method: "POST",
      body: JSON.stringify({ query, sources })
    }),

  listNodes: () => apiJson<{ nodes: RemoteNodeRecord[] }>("/api/nodes"),
  registerNode: (input: {
    name: string;
    endpoint: string;
    transport?: "ws" | "wss" | "ssh-tunnel" | "tailscale" | "relay";
    sshTarget?: string;
    authToken: string;
    defaultWorkspace?: string;
  }) => apiJson<{ node: RemoteNodeRecord; nodes: RemoteNodeRecord[] }>("/api/nodes", { method: "POST", body: JSON.stringify(input) }),
  connectNode: (id: string) =>
    apiJson<{ node: RemoteNodeRecord; nodes: RemoteNodeRecord[] }>(`/api/nodes/${encodeURIComponent(id)}/connect`, {
      method: "POST"
    }),
  spawnNodeCommand: (id: string, command: string, workspaceDir?: string) =>
    apiJson<{ ok: boolean; output: string; exitCode?: number }>(`/api/nodes/${encodeURIComponent(id)}/spawn`, {
      method: "POST",
      body: JSON.stringify({ command, workspaceDir })
    }),
  deleteNode: (id: string) =>
    apiJson<{ ok: boolean; nodes: RemoteNodeRecord[] }>(`/api/nodes/${encodeURIComponent(id)}`, { method: "DELETE" }),

  listAutomations: () => apiJson<{ automations: AutomationSpec[]; runs: AutomationRun[] }>("/api/automations"),
  saveAutomation: (input: Partial<AutomationSpec> & { name: string; prompt: string; modelId: string }) =>
    apiJson<{ automation: AutomationSpec; automations: AutomationSpec[] }>("/api/automations", {
      method: "POST",
      body: JSON.stringify(input)
    }),
  updateAutomation: (id: string, patch: Partial<AutomationSpec>) =>
    apiJson<{ automation: AutomationSpec; automations: AutomationSpec[] }>(`/api/automations/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch)
    }),
  runAutomation: (id: string) =>
    apiJson<{ run: AutomationRun; automations: AutomationSpec[]; runs: AutomationRun[] }>(
      `/api/automations/${encodeURIComponent(id)}/run`,
      { method: "POST" }
    ),
  deleteAutomation: (id: string) =>
    apiJson<{ ok: boolean; automations: AutomationSpec[] }>(`/api/automations/${encodeURIComponent(id)}`, {
      method: "DELETE"
    }),

  listProjects: () => apiJson<{ projects: ProjectRecord[] }>("/api/projects"),
  saveProject: (input: {
    id?: string;
    name?: string;
    rootDir: string;
    nodeId?: string;
    defaultModelId?: string | null;
    defaultPermissionMode?: PermissionMode | null;
    instructions?: string;
    libraryPackIds?: string[];
  }) => apiJson<{ project: ProjectRecord; projects: ProjectRecord[] }>("/api/projects", { method: "POST", body: JSON.stringify(input) }),
  updateProject: (id: string, patch: Partial<ProjectRecord>) =>
    apiJson<{ project: ProjectRecord; projects: ProjectRecord[] }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch)
    }),
  deleteProject: (id: string) =>
    apiJson<{ ok: boolean; projects: ProjectRecord[] }>(`/api/projects/${encodeURIComponent(id)}`, { method: "DELETE" }),

  listSessions: () => apiJson<{ sessions: SessionRecord[] }>("/api/sessions"),
  createSession: (input: { workspaceDir: string; projectId?: string | null; modelId: string; nodeId?: string; effort?: EffortLevel; permissionMode?: PermissionMode }) =>
    apiJson<{ session: SessionRecord }>("/api/sessions", { method: "POST", body: JSON.stringify(input) }),
  getSessionMessages: (id: string) =>
    apiJson<{ session: SessionRecord | null; messages: MessageRecord[] }>(`/api/sessions/${encodeURIComponent(id)}/messages`),
  updateSession: (id: string, patch: Partial<SessionRecord> & { archived?: boolean }) =>
    apiJson<{ session: SessionRecord }>(`/api/sessions/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  forkSession: (id: string) =>
    apiJson<{ session: SessionRecord; sessions: SessionRecord[] }>(`/api/sessions/${encodeURIComponent(id)}/fork`, { method: "POST", body: "{}" }),
  deleteSession: (id: string) => apiJson<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  abortSession: (id: string) => apiJson<{ aborted: boolean }>(`/api/sessions/${encodeURIComponent(id)}/abort`, { method: "POST" }),

  /** The tool calls of a session that wait for approval. A daemon without the route has none. */
  async listPendingPermissions(sessionId: string): Promise<PendingPermissionRequest[]> {
    const data = await apiJson<{ pending?: PendingPermissionRequest[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/permissions`);
    return Array.isArray(data.pending) ? data.pending : [];
  },
  /**
   * Answers a permission request. Resolves to false when the daemon no longer has the request:
   * it was answered by another client, or its turn has ended.
   */
  async resolvePermission(sessionId: string, requestId: string, decision: PermissionDecision, reason?: string): Promise<boolean> {
    const res = await fetch(
      `${getApiBase()}/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify(reason ? { decision, reason } : { decision })
      }
    );
    if (res.status === 404) return false;
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return true;
  },

  handoffSession: (id: string, targetModelId: string) =>
    apiJson<{ session: SessionRecord; packet: HandoffPacket }>(`/api/sessions/${encodeURIComponent(id)}/handoff`, {
      method: "POST",
      body: JSON.stringify({ targetModelId })
    }),
  /**
   * Replaces the conversation a session replays to its model by a summary. The daemon answers 409
   * while a turn of the session is running.
   */
  compactSession: (id: string) =>
    apiJson<SessionCompaction>(`/api/sessions/${encodeURIComponent(id)}/compact`, { method: "POST", body: "{}" }),
  getCheckpoints: (id: string) => apiJson<CheckpointStatus>(`/api/sessions/${encodeURIComponent(id)}/checkpoints`),
  /** Rejects while a turn of the session is running and when there is nothing to undo. */
  undoSession: (id: string) =>
    apiJson<UndoResult>(`/api/sessions/${encodeURIComponent(id)}/undo`, { method: "POST", body: "{}" }),
  /** Rejects while a turn of the session is running and when there is nothing to redo. */
  redoSession: (id: string) =>
    apiJson<RedoResult>(`/api/sessions/${encodeURIComponent(id)}/redo`, { method: "POST", body: "{}" }),

  getWorkspace: (dir: string) => apiJson<{ git: WorkspaceGitInfo }>(`/api/workspace?dir=${encodeURIComponent(dir)}`),
  getDiff: (dir: string, file?: string | null) =>
    apiJson<{ diff: string }>(`/api/diff?dir=${encodeURIComponent(dir)}${file ? `&file=${encodeURIComponent(file)}` : ""}`),

  async streamSse(
    path: string,
    body: Record<string, unknown>,
    onEvent: (ev: NormalizedAgentEvent | { type: "message.saved"; message: MessageRecord }) => void
  ): Promise<void> {
    const res = await fetch(`${getApiBase()}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...getAuthHeaders() },
      body: JSON.stringify(body)
    });
    if (!res.ok || !res.body) {
      throw new Error(`Stream request failed (${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (line.startsWith("data:")) {
          const raw = line.slice(5).trim();
          if (!raw) continue;
          try {
            onEvent(JSON.parse(raw) as NormalizedAgentEvent);
          } catch {
            /* ignore */
          }
        }
      }
    }
  }
};

export function prettifyModelLabel(raw: string): string {
  const afterColon = raw.includes("::") ? raw.split("::").slice(1).join("::") : raw;
  const segment = afterColon.includes("/") ? afterColon.split("/").pop() || afterColon : afterColon;
  const cleaned = segment.replace(/^~/, "").trim();
  if (!cleaned) return raw;
  if (/^auto$/i.test(cleaned)) return "Auto (Fusion)";
  if (/^ccr-free$/i.test(cleaned)) return "CCR Free";

  // Turn slugged IDs like claude-sonnet-5-5, gpt-6.2-sol, grok-4.7-build-fast into clean titles
  if (/^[a-z0-9._-]+$/i.test(cleaned) && cleaned.includes("-")) {
    const tokens = cleaned
      .replace(/(\d+)-(\d+)(?!\d)/g, "$1.$2")
      .split("-")
      .filter(Boolean)
      .map((tok) => {
        const lower = tok.toLowerCase();
        if (lower === "gpt") return "GPT";
        if (lower === "ccr") return "CCR";
        if (lower === "cli") return "CLI";
        if (lower === "api") return "API";
        if (lower === "for" || lower === "of") return lower;
        if (lower === "deepseek") return "DeepSeek";
        if (lower === "latest") return "";
        if (/^[a-z]/.test(tok)) return tok[0].toUpperCase() + tok.slice(1);
        return tok;
      })
      .filter(Boolean);
    return tokens.join(" ").replace(/^GPT (\d)/, "GPT-$1");
  }
  return cleaned;
}

export function formatModelShortName(modelId: string, models?: CatalogModel[]): string {
  if (!modelId) return "Select model";
  const found = models?.find((m) => m.id === modelId);
  if (found) return prettifyModelLabel(found.label);
  return prettifyModelLabel(modelId);
}

export function formatTokens(n?: number | null): string {
  if (!n) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

export function formatDuration(ms?: number | null): string {
  if (!ms) return "";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatRelativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return "now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}
