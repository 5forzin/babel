import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  BootstrapManifest,
  EffortLevel,
  NormalizedAgentEvent,
  PermissionMode,
  ProviderConfig,
  ProviderUpsertInput,
  RemoteNodeRecord,
  WorkspaceGitInfo
} from "@babel-harness/contracts";
import { createBabelDaemon, type SessionRecord, type MessageRecord, type SwarmWorkerSpec } from "@babel-harness/daemon";

export interface DaemonDiscovery {
  pid: number;
  url: string;
  wsUrl: string;
  token: string;
  version?: string;
  startedAt?: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  rootDir: string;
  nodeId: string;
  defaultModelId: string | null;
  defaultPermissionMode: PermissionMode | null;
  instructions: string;
}

export interface BabelClient {
  mode: "paired" | "embedded";
  baseUrl: string;
  close: () => Promise<void>;
  bootstrap: () => Promise<{ manifest: BootstrapManifest; profile: Record<string, unknown> }>;
  resolveModel: (hint: string) => Promise<string | null>;
  listSessions: () => Promise<SessionRecord[]>;
  getActiveSessionIds: () => Promise<string[]>;
  getSessionMessages: (id: string) => Promise<{ session: SessionRecord | null; messages: MessageRecord[] }>;
  createSession: (input: {
    title?: string;
    workspaceDir: string;
    modelId?: string;
    nodeId?: string;
    effort?: EffortLevel;
    permissionMode?: PermissionMode;
    worktree?: boolean;
  }) => Promise<{ session: SessionRecord; worktree?: { created: boolean; worktreeDir: string; branch: string | null } | null }>;
  updateSession: (id: string, patch: Record<string, unknown>) => Promise<SessionRecord>;
  forkSession: (id: string) => Promise<SessionRecord>;
  abortSession: (id: string) => Promise<void>;
  streamTurn: (
    sessionId: string,
    payload: {
      prompt: string;
      modelId?: string;
      effort?: EffortLevel;
      permissionMode?: PermissionMode;
      nodeId?: string;
      enableTools?: boolean;
      allowWithFindings?: boolean;
    },
    onEvent: (ev: NormalizedAgentEvent | { type: "message.saved"; message: MessageRecord }) => void,
    signal?: AbortSignal
  ) => Promise<void>;
  streamSwarm: (
    payload: {
      goal: string;
      workspaceDir: string;
      coordinatorModel?: string;
      workers: SwarmWorkerSpec[];
      synthesize?: boolean;
      effort?: EffortLevel;
      permissionMode?: PermissionMode;
    },
    onEvent: (ev: Record<string, unknown>) => void,
    signal?: AbortSignal
  ) => Promise<void>;
  streamDualReview: (
    sessionId: string,
    reviewerModelId: string,
    onEvent: (ev: NormalizedAgentEvent) => void,
    signal?: AbortSignal
  ) => Promise<void>;
  getWorkspace: (dir: string) => Promise<{ dir: string; git: WorkspaceGitInfo }>;
  getDiff: (dir: string) => Promise<string>;
  listProjects: () => Promise<ProjectSummary[]>;
  listNodes: () => Promise<RemoteNodeRecord[]>;
  listProviders: () => Promise<ProviderConfig[]>;
  upsertProvider: (input: ProviderUpsertInput) => Promise<ProviderConfig>;
  testProvider: (id: string) => Promise<{ ok: boolean; detail: string; modelCount?: number }>;
}

function readDiscoveryFile(): DaemonDiscovery | null {
  const home = process.env.BABEL_HOME?.trim() || path.join(os.homedir(), ".babel");
  const filePath = path.join(home, "daemon.json");
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as DaemonDiscovery;
  } catch {
    return null;
  }
}

async function probeDaemon(baseUrl: string, token: string): Promise<boolean> {
  try {
    const h = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(900) });
    if (!h.ok) return false;
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    const b = await fetch(`${baseUrl}/api/profile`, { headers, signal: AbortSignal.timeout(1200) });
    return b.ok;
  } catch {
    return false;
  }
}

async function readSse(
  res: Response,
  onEvent: (data: Record<string, unknown>) => void
): Promise<void> {
  if (!res.ok || !res.body) {
    const errText = await res.text().catch(() => `HTTP ${res.status}`);
    throw new Error(`Daemon HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        try {
          onEvent(JSON.parse(payload) as Record<string, unknown>);
        } catch {
          /* ignore malformed event */
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function connectBabelClient(options?: {
  url?: string;
  token?: string;
  standalone?: boolean;
  workspaceDir?: string;
}): Promise<BabelClient> {
  let mode: "paired" | "embedded" = "paired";
  let baseUrl = "";
  let token = "";
  let embeddedClose: (() => Promise<void>) | null = null;

  if (!options?.standalone) {
    const candidates: Array<{ url: string; token: string }> = [];
    const explicitUrl = options?.url?.trim() || process.env.BABEL_DAEMON_URL?.trim();
    const explicitToken = options?.token?.trim() || process.env.BABEL_TOKEN?.trim() || "";
    if (explicitUrl) {
      candidates.push({ url: explicitUrl.replace(/\/+$/, ""), token: explicitToken });
    }
    const disc = readDiscoveryFile();
    if (disc?.url) {
      candidates.push({ url: disc.url.replace(/\/+$/, ""), token: disc.token || "" });
    }
    candidates.push({ url: "http://127.0.0.1:8780", token: explicitToken });

    for (const cand of candidates) {
      if (await probeDaemon(cand.url, cand.token)) {
        baseUrl = cand.url;
        token = cand.token;
        mode = "paired";
        break;
      }
    }
  }

  if (!baseUrl) {
    mode = "embedded";
    token = crypto.randomBytes(16).toString("hex");
    const daemon = await createBabelDaemon({
      port: 0,
      bindHost: "127.0.0.1",
      authToken: token,
      staticDir: null,
      defaultWorkspaceDir: options?.workspaceDir || process.cwd()
    });
    const boundPort = await daemon.listen();
    baseUrl = `http://127.0.0.1:${boundPort}`;
    embeddedClose = () => daemon.close();
  }

  const headers = (extra?: Record<string, string>): Record<string, string> => ({
    "content-type": "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(extra ?? {})
  });

  const apiJson = async <T>(route: string, init?: RequestInit): Promise<T> => {
    const res = await fetch(`${baseUrl}${route}`, {
      ...init,
      headers: headers(init?.headers as Record<string, string> | undefined)
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  };

  return {
    mode,
    baseUrl,
    async close() {
      if (embeddedClose) {
        await embeddedClose();
        embeddedClose = null;
      }
    },
    bootstrap: () => apiJson("/api/bootstrap"),
    resolveModel: async (hint) => (await apiJson<{ modelId: string | null }>("/api/models/resolve", { method: "POST", body: JSON.stringify({ hint }) })).modelId,
    listSessions: async () => (await apiJson<{ sessions: SessionRecord[] }>("/api/sessions")).sessions,
    getActiveSessionIds: async () => (await apiJson<{ activeSessionIds: string[] }>("/api/sessions/active")).activeSessionIds,
    getSessionMessages: (id) => apiJson(`/api/sessions/${encodeURIComponent(id)}/messages`),
    createSession: (input) => apiJson("/api/sessions", { method: "POST", body: JSON.stringify(input) }),
    updateSession: async (id, patch) =>
      (await apiJson<{ session: SessionRecord }>(`/api/sessions/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) })).session,
    forkSession: async (id) =>
      (await apiJson<{ session: SessionRecord }>(`/api/sessions/${encodeURIComponent(id)}/fork`, { method: "POST", body: "{}" })).session,
    abortSession: async (id) => {
      await apiJson(`/api/sessions/${encodeURIComponent(id)}/abort`, { method: "POST", body: "{}" }).catch(() => {});
    },
    async streamTurn(sessionId, payload, onEvent, signal) {
      const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/turns`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(payload),
        signal
      });
      await readSse(res, (ev) => onEvent(ev as unknown as NormalizedAgentEvent));
    },
    async streamSwarm(payload, onEvent, signal) {
      const res = await fetch(`${baseUrl}/api/agents/swarm`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(payload),
        signal
      });
      await readSse(res, onEvent);
    },
    async streamDualReview(sessionId, reviewerModelId, onEvent, signal) {
      const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/review`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ reviewerModelId }),
        signal
      });
      await readSse(res, (ev) => onEvent(ev as unknown as NormalizedAgentEvent));
    },
    getWorkspace: (dir) => apiJson(`/api/workspace?dir=${encodeURIComponent(dir)}`),
    getDiff: async (dir) => (await apiJson<{ diff: string }>(`/api/workspace/diff?dir=${encodeURIComponent(dir)}`)).diff,
    listProjects: async () => (await apiJson<{ projects: ProjectSummary[] }>("/api/projects")).projects,
    listNodes: async () => (await apiJson<{ nodes: RemoteNodeRecord[] }>("/api/nodes")).nodes,
    listProviders: async () => (await apiJson<{ providers: ProviderConfig[] }>("/api/providers")).providers,
    upsertProvider: async (input) =>
      (await apiJson<{ provider: ProviderConfig }>("/api/providers", { method: "POST", body: JSON.stringify(input) })).provider,
    testProvider: (id) => apiJson(`/api/providers/${encodeURIComponent(id)}/test`, { method: "POST", body: "{}" })
  };
}
