import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import os from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { decodePairingLink, type NodeTelemetry, type NodeTransport, type RemoteNodeRecord } from "@babel-harness/contracts";
import WebSocket from "ws";
import type { LocalSecretVault } from "./crypto-vault.js";

interface NodeRow {
  id: string;
  name: string;
  endpoint: string;
  transport: string;
  ssh_target: string | null;
  auth_token_enc: string;
  default_workspace: string | null;
  telemetry_json: string | null;
  last_seen_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

const REMOTE_TOOL_RPC_TIMEOUT_MS = 120_000;
// babel_shell_exec may run for up to 180s on the node; the RPC has to outlive it to deliver the result.
const REMOTE_SHELL_RPC_TIMEOUT_MS = 200_000;

interface ActiveConnection {
  ws: WebSocket;
  sshTunnel?: ChildProcess;
  pending: Map<string, { resolve: (data: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>;
  onProgress?: Map<string, (detail: string) => void>;
}

/**
 * Babel Nodes Mesh Controller.
 * Connects to remote `babel-node` daemons over ws/wss, Tailscale, or automatic SSH tunnels,
 * tracks live machine telemetry, and enables remote execution + subagent spawning.
 */
export class NodeHubService {
  private readonly connections = new Map<string, ActiveConnection>();
  private readonly liveStatus = new Map<string, RemoteNodeRecord["status"]>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly vault: LocalSecretVault,
    private readonly localWorkspaceDir: string
  ) {}

  private localNodeRecord(): RemoteNodeRecord {
    const now = new Date().toISOString();
    const totalMem = Math.round(os.totalmem() / (1024 * 1024));
    const freeMem = Math.round(os.freemem() / (1024 * 1024));
    return {
      id: "local",
      name: `${os.hostname()} (Local)`,
      endpoint: "local://host",
      transport: "ws",
      sshTarget: null,
      status: "online",
      isLocal: true,
      defaultWorkspace: this.localWorkspaceDir,
      telemetry: {
        hostname: os.hostname(),
        platform: process.platform,
        arch: process.arch,
        cpuCores: os.cpus().length,
        memUsedMb: Math.max(0, totalMem - freeMem),
        memTotalMb: totalMem,
        uptimeSec: Math.round(os.uptime()),
        workspaces: [this.localWorkspaceDir]
      },
      lastSeenAt: now,
      lastError: null,
      createdAt: now,
      updatedAt: now
    };
  }

  private rowToNode(row: NodeRow): RemoteNodeRecord {
    let telemetry: NodeTelemetry | null = null;
    if (row.telemetry_json) {
      try {
        telemetry = JSON.parse(row.telemetry_json) as NodeTelemetry;
      } catch {
        telemetry = null;
      }
    }
    return {
      id: row.id,
      name: row.name,
      endpoint: row.endpoint,
      transport: row.transport as NodeTransport,
      sshTarget: row.ssh_target,
      status: this.liveStatus.get(row.id) ?? "offline",
      isLocal: false,
      defaultWorkspace: row.default_workspace,
      telemetry,
      lastSeenAt: row.last_seen_at,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  listNodes(): RemoteNodeRecord[] {
    const rows = this.db.prepare("SELECT * FROM nodes ORDER BY created_at ASC").all() as unknown as NodeRow[];
    return [this.localNodeRecord(), ...rows.map((r) => this.rowToNode(r))];
  }

  getNode(id: string): RemoteNodeRecord | null {
    if (id === "local") return this.localNodeRecord();
    const row = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(id) as unknown as NodeRow | undefined;
    return row ? this.rowToNode(row) : null;
  }

  registerNode(input: {
    id?: string;
    name: string;
    endpoint: string;
    transport?: NodeTransport;
    sshTarget?: string | null;
    authToken: string;
    defaultWorkspace?: string | null;
  }): RemoteNodeRecord {
    const now = new Date().toISOString();
    const id = input.id?.trim() || `node_${crypto.randomBytes(5).toString("hex")}`;
    const existing = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(id) as unknown as NodeRow | undefined;
    const tokenEnc = input.authToken.trim()
      ? this.vault.encrypt(input.authToken.trim())
      : existing?.auth_token_enc ?? "";

    this.db
      .prepare(`
        INSERT INTO nodes (id, name, endpoint, transport, ssh_target, auth_token_enc, default_workspace, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          endpoint = excluded.endpoint,
          transport = excluded.transport,
          ssh_target = excluded.ssh_target,
          auth_token_enc = excluded.auth_token_enc,
          default_workspace = excluded.default_workspace,
          updated_at = excluded.updated_at
      `)
      .run(
        id,
        input.name.trim(),
        input.endpoint.trim(),
        input.transport ?? "ws",
        input.sshTarget ?? null,
        tokenEnc,
        input.defaultWorkspace ?? null,
        existing?.created_at ?? now,
        now
      );

    return this.getNode(id)!;
  }

  pairFromCode(pairingLink: string): RemoteNodeRecord {
    const payload = decodePairingLink(pairingLink);
    return this.registerNode({
      id: payload.nodeId,
      name: payload.name,
      endpoint: payload.endpoint,
      transport: payload.transport,
      sshTarget: payload.sshTarget ?? null,
      authToken: payload.authToken,
      defaultWorkspace: payload.defaultWorkspace ?? null
    });
  }

  deleteNode(id: string): boolean {
    if (id === "local") return false;
    this.disconnectNode(id);
    return this.db.prepare("DELETE FROM nodes WHERE id = ?").run(id).changes > 0;
  }

  disconnectNode(id: string): void {
    const active = this.connections.get(id);
    if (active) {
      for (const p of active.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error("Node disconnected."));
      }
      try {
        active.ws.close();
      } catch {
        /* ignore */
      }
      try {
        active.sshTunnel?.kill();
      } catch {
        /* ignore */
      }
      this.connections.delete(id);
    }
    this.liveStatus.set(id, "offline");
  }

  async connectNode(id: string): Promise<RemoteNodeRecord> {
    if (id === "local") return this.localNodeRecord();
    const row = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(id) as unknown as NodeRow | undefined;
    if (!row) throw new Error(`Node not found: ${id}`);

    this.disconnectNode(id);
    this.liveStatus.set(id, "connecting");
    const token = this.vault.decrypt(row.auth_token_enc);

    let wsUrl = row.endpoint;
    let sshTunnel: ChildProcess | undefined;

    if (row.transport === "relay") {
      const sep = row.endpoint.includes("?") ? "&" : "?";
      wsUrl = `${row.endpoint}${sep}role=client&nodeId=${encodeURIComponent(row.id)}&token=${encodeURIComponent(token)}`;
    } else if (row.transport === "ssh-tunnel" && row.ssh_target) {
      const localPort = 18790 + Math.floor(Math.random() * 800);
      const remotePort = Number(new URL(row.endpoint.replace(/^ws/, "http")).port || 8790);
      sshTunnel = spawn(
        "ssh",
        ["-N", "-o", "ExitOnForwardFailure=yes", "-o", "BatchMode=yes", "-L", `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`, row.ssh_target],
        { stdio: "ignore", windowsHide: true }
      );
      wsUrl = `ws://127.0.0.1:${localPort}`;
      await new Promise((r) => setTimeout(r, 900));
    }

    return new Promise<RemoteNodeRecord>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
        handshakeTimeout: 6000
      });

      const conn: ActiveConnection = { ws, sshTunnel, pending: new Map(), onProgress: new Map() };
      let settled = false;
      const settleTimer = setTimeout(() => {
        if (!settled && this.liveStatus.get(id) === "online") {
          settled = true;
          resolve(this.getNode(id)!);
        }
      }, 1500);
      settleTimer.unref?.();

      const finishResolve = (node: RemoteNodeRecord) => {
        if (settled) return;
        settled = true;
        clearTimeout(settleTimer);
        resolve(node);
      };
      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(settleTimer);
        reject(err);
      };

      ws.on("open", () => {
        this.connections.set(id, conn);
        this.liveStatus.set(id, "online");
        const now = new Date().toISOString();
        this.db.prepare("UPDATE nodes SET last_seen_at = ?, last_error = NULL, updated_at = ? WHERE id = ?").run(now, now, id);

        // Request initial telemetry handshake
        const reqId = `hs_${crypto.randomBytes(4).toString("hex")}`;
        ws.send(JSON.stringify({ type: "rpc.request", requestId: reqId, method: "node.telemetry", params: {} }));
      });

      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(String(raw)) as Record<string, unknown>;
          if (msg.type === "relay.status") {
            const isOnline = msg.online === true;
            this.liveStatus.set(id, isOnline ? "online" : "offline");
            if (isOnline) {
              const reqId = `hs_${crypto.randomBytes(4).toString("hex")}`;
              ws.send(JSON.stringify({ type: "rpc.request", requestId: reqId, method: "node.telemetry", params: {} }));
            }
            return;
          }

          if (msg.type === "telemetry" || (msg.type === "rpc.response" && msg.method === "node.telemetry")) {
            const telemetry = (msg.telemetry ?? msg.result) as NodeTelemetry | undefined;
            const now = new Date().toISOString();
            this.liveStatus.set(id, "online");
            if (telemetry) {
              this.db
                .prepare("UPDATE nodes SET telemetry_json = ?, last_seen_at = ?, last_error = NULL, updated_at = ? WHERE id = ?")
                .run(JSON.stringify(telemetry), now, now, id);
            }
            finishResolve(this.getNode(id)!);
            return;
          }

          if (msg.type === "rpc.progress" && typeof msg.requestId === "string") {
            const cb = conn.onProgress?.get(msg.requestId);
            if (cb && typeof msg.detail === "string") cb(msg.detail);
            return;
          }

          if (msg.type === "rpc.response" && typeof msg.requestId === "string") {
            const pending = conn.pending.get(msg.requestId);
            if (pending) {
              clearTimeout(pending.timer);
              conn.pending.delete(msg.requestId);
              conn.onProgress?.delete(msg.requestId);
              if (msg.ok === false) {
                pending.reject(new Error(typeof msg.error === "string" ? msg.error : "Remote node RPC error."));
              } else {
                pending.resolve((msg.result as Record<string, unknown>) ?? {});
              }
            }
          }
        } catch {
          // ignore malformed frames
        }
      });

      ws.on("error", (err) => {
        this.liveStatus.set(id, "error");
        const now = new Date().toISOString();
        this.db.prepare("UPDATE nodes SET last_error = ?, updated_at = ? WHERE id = ?").run(err.message, now, id);
        this.disconnectNode(id);
        finishReject(err);
      });

      ws.on("close", () => {
        if (this.connections.get(id) === conn) {
          this.connections.delete(id);
        }
        if (this.liveStatus.get(id) !== "error") {
          this.liveStatus.set(id, "offline");
        }
        finishReject(new Error("Remote node closed connection during handshake."));
      });
    });
  }

  async callNodeRpc(
    nodeId: string,
    method: string,
    params: Record<string, unknown>,
    options?: { timeoutMs?: number; onProgress?: (detail: string) => void }
  ): Promise<Record<string, unknown>> {
    let conn = this.connections.get(nodeId);
    if (!conn || conn.ws.readyState !== 1) {
      await this.connectNode(nodeId);
      conn = this.connections.get(nodeId);
    }
    if (!conn || conn.ws.readyState !== 1) {
      throw new Error(`Babel Node "${nodeId}" is offline.`);
    }

    const requestId = `rpc_${crypto.randomBytes(6).toString("hex")}`;
    const timeoutMs = options?.timeoutMs ?? 60_000;
    if (options?.onProgress) {
      conn.onProgress?.set(requestId, options.onProgress);
    }

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        conn!.pending.delete(requestId);
        conn!.onProgress?.delete(requestId);
        reject(new Error(`Remote node RPC "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      conn!.pending.set(requestId, { resolve, reject, timer });
      conn!.ws.send(JSON.stringify({ type: "rpc.request", requestId, method, params }));
    });
  }

  async executeRemoteTool(input: {
    nodeId: string;
    toolName: string;
    args: Record<string, unknown>;
    workspaceDir?: string;
    allowWrite: boolean;
    allowExec: boolean;
    onProgress?: (detail: string) => void;
  }): Promise<{ ok: boolean; output: string }> {
    const res = await this.callNodeRpc(
      input.nodeId,
      "node.tool_exec",
      {
        toolName: input.toolName,
        args: input.args,
        workspaceDir: input.workspaceDir,
        allowWrite: input.allowWrite,
        allowExec: input.allowExec
      },
      {
        timeoutMs: input.toolName === "babel_shell_exec" ? REMOTE_SHELL_RPC_TIMEOUT_MS : REMOTE_TOOL_RPC_TIMEOUT_MS,
        onProgress: input.onProgress
      }
    );
    return {
      ok: res.ok !== false,
      output: typeof res.output === "string" ? res.output : JSON.stringify(res)
    };
  }

  async spawnRemoteTask(input: {
    nodeId: string;
    command?: string;
    prompt?: string;
    workspaceDir?: string;
    onProgress?: (detail: string) => void;
  }): Promise<{ ok: boolean; output: string; exitCode?: number }> {
    const res = await this.callNodeRpc(
      input.nodeId,
      "node.spawn_task",
      {
        command: input.command,
        prompt: input.prompt,
        workspaceDir: input.workspaceDir
      },
      { timeoutMs: 120_000, onProgress: input.onProgress }
    );
    return {
      ok: res.ok !== false,
      output: typeof res.output === "string" ? res.output : JSON.stringify(res),
      exitCode: typeof res.exitCode === "number" ? res.exitCode : undefined
    };
  }

  closeAll(): void {
    for (const id of Array.from(this.connections.keys())) {
      this.disconnectNode(id);
    }
  }
}
