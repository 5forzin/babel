import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import type {
  BootstrapManifest,
  EffortLevel,
  NormalizedAgentEvent,
  PendingPermissionRequest,
  PermissionDecision,
  PermissionMode,
  ProviderConfig,
  ProviderUpsertInput,
  RemoteNodeRecord,
  WorkspaceGitInfo
} from "@babel-harness/contracts";
import type {
  CheckpointStatus,
  MessageRecord,
  RedoResult,
  SessionCompaction,
  SessionRecord,
  SwarmWorkerSpec,
  UndoResult
} from "@babel-harness/daemon";

/** How long an undo or a redo may take before the request is given up. */
const RESTORE_TIMEOUT_MS = 180_000;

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

export interface WorktreeInfo {
  worktreeDir: string;
  branch: string | null;
  headSha: string | null;
  isBabelManaged: boolean;
  dirtyCount: number;
}

export interface WorktreeDiffResult {
  structured: {
    baseSha: string | null;
    headSha: string | null;
    changedFiles: Array<{ path: string; status: string; additions: number; deletions: number }>;
    summary: string;
  };
  diff: string;
}

export interface DoctorReport {
  nodeVersion: string;
  pid: number;
  embedded: boolean;
  authEnabled: boolean;
  runtimes: BootstrapManifest["runtimes"];
  providers: Array<{ id: string; name: string; kind: string; enabled: boolean; ok: boolean; detail: string; modelCount?: number }>;
  worktrees: WorktreeInfo[];
  activeSessionIds: string[];
}

export interface BabelClient {
  mode: "paired" | "embedded";
  baseUrl: string;
  close: () => Promise<void>;
  bootstrap: () => Promise<{ manifest: BootstrapManifest; profile: Record<string, unknown> }>;
  getProfile: () => Promise<Record<string, unknown>>;
  doctor: (dir: string) => Promise<DoctorReport>;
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
    worktreeOptional?: boolean;
  }) => Promise<{
    session: SessionRecord;
    worktree?: { created: boolean; worktreeDir: string; branch: string | null; baseSha: string | null } | null;
  }>;
  updateSession: (id: string, patch: Record<string, unknown>) => Promise<SessionRecord>;
  forkSession: (id: string) => Promise<SessionRecord>;
  /**
   * Replaces the conversation a session replays to its model by a summary. Rejects while a turn of
   * the session is running. `compactedMessages` is 0 when there was nothing to compact.
   */
  compactSession: (id: string) => Promise<SessionCompaction>;
  /**
   * What undo and redo can do for a session right now. `supported` is false, with the reason, for
   * a session whose workspace has no checkpoints: only local git repositories have them.
   */
  getCheckpoints: (id: string) => Promise<CheckpointStatus>;
  /**
   * Reverts the workspace files of a session to how they were before its latest turn that changed
   * any. Rejects while a turn of the session is running and when there is nothing to undo.
   */
  undoSession: (id: string) => Promise<UndoResult>;
  /** Reapplies the file changes of the turn that was undone last. Rejects like `undoSession`. */
  redoSession: (id: string) => Promise<RedoResult>;
  deleteSession: (id: string) => Promise<boolean>;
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
      maxToolRounds?: number;
      timeoutMs?: number;
      allowWithFindings?: boolean;
      outputSchema?: Record<string, unknown>;
      maxBudgetUsd?: number;
      maxBudgetTokens?: number;
      /**
       * True when this client answers the permission requests of the turn with `resolvePermission`.
       * Without it the daemon refuses at once whatever would have asked.
       */
      interactivePermissions?: boolean;
    },
    onEvent: (ev: NormalizedAgentEvent | { type: "message.saved"; message: MessageRecord }) => void,
    signal?: AbortSignal
  ) => Promise<void>;
  /**
   * Answers a permission request of a running turn. Resolves to false when the session has no such
   * pending request: it was answered already, or its turn has ended.
   */
  resolvePermission: (sessionId: string, requestId: string, decision: PermissionDecision, reason?: string) => Promise<boolean>;
  /** Permission requests of a session that still wait for an answer. */
  listPendingPermissions: (sessionId: string) => Promise<PendingPermissionRequest[]>;
  streamSwarm: (
    payload: {
      goal: string;
      workspaceDir: string;
      coordinatorModel?: string;
      workers: SwarmWorkerSpec[];
      synthesize?: boolean;
      staged?: boolean;
      effort?: EffortLevel;
      permissionMode?: PermissionMode;
      timeoutMs?: number;
      maxToolRounds?: number;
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
  listWorktrees: (dir: string) => Promise<WorktreeInfo[]>;
  getWorktreeDiff: (dir: string, baseSha?: string | null) => Promise<WorktreeDiffResult>;
  mergeWorktree: (dir: string, branch: string) => Promise<{ ok: boolean; detail: string }>;
  pruneWorktrees: (dir: string) => Promise<{ removed: string[] }>;
  removeWorktree: (dir: string, target: string, branch?: string | null) => Promise<void>;
  listProjects: () => Promise<ProjectSummary[]>;
  listNodes: () => Promise<RemoteNodeRecord[]>;
  listProviders: () => Promise<ProviderConfig[]>;
  upsertProvider: (input: ProviderUpsertInput) => Promise<ProviderConfig>;
  deleteProvider: (id: string) => Promise<boolean>;
  testProvider: (id: string) => Promise<{ ok: boolean; detail: string; modelCount?: number }>;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function readDiscoveryFile(): { info: DaemonDiscovery | null; stale: boolean; filePath: string } {
  const home = process.env.BABEL_HOME?.trim() || path.join(os.homedir(), ".babel");
  const filePath = path.join(home, "daemon.json");
  if (!fs.existsSync(filePath)) return { info: null, stale: false, filePath };
  try {
    const info = JSON.parse(fs.readFileSync(filePath, "utf8")) as DaemonDiscovery;
    if (info.pid && !isPidAlive(info.pid)) {
      return { info: null, stale: true, filePath };
    }
    return { info, stale: false, filePath };
  } catch {
    return { info: null, stale: true, filePath };
  }
}

async function probeDaemon(baseUrl: string, token: string): Promise<boolean> {
  try {
    const h = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1500) });
    if (!h.ok) return false;
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    const b = await fetch(`${baseUrl}/api/profile`, { headers, signal: AbortSignal.timeout(2000) });
    return b.ok;
  } catch {
    return false;
  }
}

/**
 * Native Node HTTP/HTTPS SSE streaming client with `timeout: 0` (no 300s undici body timeout!)
 * so long-running --effort max reasoning and multi-agent turns never terminate prematurely.
 */
async function postSseStream(
  fullUrl: string,
  headers: Record<string, string>,
  body: string,
  onEvent: (data: Record<string, unknown>) => void,
  signal?: AbortSignal
): Promise<void> {
  const parsed = new URL(fullUrl);
  const transport = parsed.protocol === "https:" ? https : http;

  return new Promise<void>((resolve, reject) => {
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "POST",
        headers: {
          ...headers,
          "content-length": Buffer.byteLength(body, "utf8")
        },
        timeout: 0
      },
      (res) => {
        const status = res.statusCode ?? 502;
        if (status < 200 || status >= 300) {
          let errBuf = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            errBuf += chunk;
          });
          res.on("end", () => {
            let msg = errBuf.slice(0, 320);
            try {
              const p = JSON.parse(errBuf) as { error?: string };
              if (p.error) msg = p.error;
            } catch {
              /* raw */
            }
            reject(new Error(`Daemon HTTP ${status}: ${msg || res.statusMessage || "Error"}`));
          });
          return;
        }

        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buf += chunk;
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).replace(/\r$/, "");
            buf = buf.slice(nl + 1);
            if (!line || line.startsWith(":")) continue; // ignore SSE comments / : ping heartbeats
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (!payload) continue;
            try {
              onEvent(JSON.parse(payload) as Record<string, unknown>);
            } catch {
              /* ignore malformed event */
            }
          }
        });

        res.on("end", () => {
          if (buf.startsWith("data:")) {
            const payload = buf.slice(5).trim();
            if (payload) {
              try {
                onEvent(JSON.parse(payload) as Record<string, unknown>);
              } catch {
                /* ignore */
              }
            }
          }
          resolve();
        });
        res.on("error", (err) => reject(err));
      }
    );

    const onAbort = () => {
      req.destroy(new Error("Request aborted."));
    };
    if (signal) {
      if (signal.aborted) {
        req.destroy(new Error("Request aborted."));
        reject(new Error("Request aborted."));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => signal.removeEventListener("abort", onAbort));
    }

    req.on("error", (err) => reject(err));
    req.write(body);
    req.end();
  });
}

export async function connectBabelClient(options?: {
  url?: string;
  token?: string;
  standalone?: boolean;
  trustWorkspace?: boolean;
  workspaceDir?: string;
}): Promise<BabelClient> {
  let mode: "paired" | "embedded" = "paired";
  let baseUrl = "";
  let token = "";
  let embeddedClose: (() => Promise<void>) | null = null;

  const explicitUrl = options?.url?.trim() || process.env.BABEL_DAEMON_URL?.trim();
  const explicitToken = options?.token?.trim() || process.env.BABEL_TOKEN?.trim() || "";

  if (!options?.standalone) {
    if (explicitUrl) {
      const clean = explicitUrl.replace(/\/+$/, "");
      if (!(await probeDaemon(clean, explicitToken))) {
        throw new Error(`Could not connect to Babel daemon at "${clean}". Check --url / --token or omit --url to run standalone.`);
      }
      baseUrl = clean;
      token = explicitToken;
      mode = "paired";
    } else {
      const candidates: Array<{ url: string; token: string }> = [];
      const disc = readDiscoveryFile();
      if (disc.info?.url) {
        candidates.push({ url: disc.info.url.replace(/\/+$/, ""), token: disc.info.token || "" });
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
  }

  if (!baseUrl) {
    mode = "embedded";
    token = crypto.randomBytes(16).toString("hex");
    // Lazy-load daemon graph ONLY in embedded standalone mode (keeps paired CLI & --version instant)
    const { createBabelDaemon } = await import("@babel-harness/daemon");
    const daemon = await createBabelDaemon({
      port: 0,
      bindHost: "127.0.0.1",
      authToken: token,
      staticDir: null,
      embedded: true,
      trustWorkspaceModules: Boolean(options?.trustWorkspace),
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

  const apiJson = async <T>(route: string, init?: RequestInit, timeoutMs = 15_000): Promise<T> => {
    const res = await fetch(`${baseUrl}${route}`, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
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
    getProfile: async () => (await apiJson<{ profile: Record<string, unknown> }>("/api/profile")).profile,
    doctor: (dir) => apiJson(`/api/doctor?dir=${encodeURIComponent(dir)}`, undefined, 25_000),
    resolveModel: async (hint) =>
      (await apiJson<{ modelId: string | null }>("/api/models/resolve", { method: "POST", body: JSON.stringify({ hint }) })).modelId,
    listSessions: async () => (await apiJson<{ sessions: SessionRecord[] }>("/api/sessions")).sessions,
    getActiveSessionIds: async () => (await apiJson<{ activeSessionIds: string[] }>("/api/sessions/active")).activeSessionIds,
    getSessionMessages: (id) => apiJson(`/api/sessions/${encodeURIComponent(id)}/messages`),
    createSession: (input) => apiJson("/api/sessions", { method: "POST", body: JSON.stringify(input) }),
    updateSession: async (id, patch) =>
      (await apiJson<{ session: SessionRecord }>(`/api/sessions/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) })).session,
    forkSession: async (id) =>
      (await apiJson<{ session: SessionRecord }>(`/api/sessions/${encodeURIComponent(id)}/fork`, { method: "POST", body: "{}" })).session,
    compactSession: (id) =>
      apiJson<SessionCompaction>(`/api/sessions/${encodeURIComponent(id)}/compact`, { method: "POST", body: "{}" }, 30_000),
    getCheckpoints: (id) => apiJson<CheckpointStatus>(`/api/sessions/${encodeURIComponent(id)}/checkpoints`),
    // A restore snapshots the work tree first and then rewrites files, which takes a while in a large repository.
    undoSession: (id) =>
      apiJson<UndoResult>(`/api/sessions/${encodeURIComponent(id)}/undo`, { method: "POST", body: "{}" }, RESTORE_TIMEOUT_MS),
    redoSession: (id) =>
      apiJson<RedoResult>(`/api/sessions/${encodeURIComponent(id)}/redo`, { method: "POST", body: "{}" }, RESTORE_TIMEOUT_MS),
    deleteSession: async (id) =>
      (await apiJson<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" })).ok,
    abortSession: async (id) => {
      await apiJson(`/api/sessions/${encodeURIComponent(id)}/abort`, { method: "POST", body: "{}" }, 4000).catch(() => {});
    },
    async streamTurn(sessionId, payload, onEvent, signal) {
      await postSseStream(
        `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/turns`,
        headers(),
        JSON.stringify(payload),
        (ev) => onEvent(ev as unknown as NormalizedAgentEvent),
        signal
      );
    },
    async resolvePermission(sessionId, requestId, decision, reason) {
      const res = await fetch(
        `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`,
        {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(reason ? { decision, reason } : { decision }),
          signal: AbortSignal.timeout(15_000)
        }
      );
      if (res.status === 404) return false;
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error || `Request failed (${res.status})`);
      }
      return true;
    },
    listPendingPermissions: async (sessionId) =>
      (await apiJson<{ pending: PendingPermissionRequest[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/permissions`)).pending,
    async streamSwarm(payload, onEvent, signal) {
      await postSseStream(
        `${baseUrl}/api/agents/swarm`,
        headers(),
        JSON.stringify(payload),
        onEvent,
        signal
      );
    },
    async streamDualReview(sessionId, reviewerModelId, onEvent, signal) {
      await postSseStream(
        `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/review`,
        headers(),
        JSON.stringify({ reviewerModelId }),
        (ev) => onEvent(ev as unknown as NormalizedAgentEvent),
        signal
      );
    },
    getWorkspace: (dir) => apiJson(`/api/workspace?dir=${encodeURIComponent(dir)}`),
    getDiff: async (dir) => (await apiJson<{ diff: string }>(`/api/diff?dir=${encodeURIComponent(dir)}`)).diff,
    listWorktrees: async (dir) => (await apiJson<{ worktrees: WorktreeInfo[] }>(`/api/worktrees?dir=${encodeURIComponent(dir)}`)).worktrees,
    getWorktreeDiff: (dir, baseSha) =>
      apiJson(`/api/worktrees/diff?dir=${encodeURIComponent(dir)}${baseSha ? `&baseSha=${encodeURIComponent(baseSha)}` : ""}`),
    mergeWorktree: (dir, branch) =>
      apiJson("/api/worktrees/merge", { method: "POST", body: JSON.stringify({ dir, branch }) }, 30_000),
    pruneWorktrees: (dir) => apiJson("/api/worktrees/prune", { method: "POST", body: JSON.stringify({ dir }) }),
    removeWorktree: async (dir, target, branch) => {
      await apiJson(
        `/api/worktrees?dir=${encodeURIComponent(dir)}&target=${encodeURIComponent(target)}${branch ? `&branch=${encodeURIComponent(branch)}` : ""}`,
        { method: "DELETE" }
      );
    },
    listProjects: async () => (await apiJson<{ projects: ProjectSummary[] }>("/api/projects")).projects,
    listNodes: async () => (await apiJson<{ nodes: RemoteNodeRecord[] }>("/api/nodes")).nodes,
    listProviders: async () => (await apiJson<{ providers: ProviderConfig[] }>("/api/providers")).providers,
    upsertProvider: async (input) =>
      (await apiJson<{ provider: ProviderConfig }>("/api/providers", { method: "POST", body: JSON.stringify(input) })).provider,
    deleteProvider: async (id) =>
      (await apiJson<{ ok: boolean }>(`/api/providers/${encodeURIComponent(id)}`, { method: "DELETE" })).ok,
    testProvider: (id) => apiJson(`/api/providers/${encodeURIComponent(id)}/test`, { method: "POST", body: "{}" })
  };
}
