import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { EffortLevel, NodeTelemetry, NormalizedAgentEvent, ProviderProtocol, RuntimeId } from "@babel-harness/contracts";
import { createWorkspaceTools, runAgentTurn } from "@babel-harness/runtime-adapters";
import WebSocket, { WebSocketServer } from "ws";

export interface BabelNodeConfig {
  name: string;
  bindHost: string;
  port: number;
  authToken: string;
  allowedWorkspaces: string[];
  cloudUrl?: string;
  relayUrl?: string;
  nodeId?: string;
  relayToken?: string;
}

export function isWorkspaceAllowed(candidateDir: string, allowedWorkspaces: string[]): boolean {
  const resolved = path.resolve(candidateDir);
  return allowedWorkspaces.some((root) => {
    const cleanRoot = path.resolve(root);
    const rel = path.relative(cleanRoot, resolved);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
}

function resolveRemoteWorkspace(requestedDir: unknown, allowedWorkspaces: string[]): { ok: true; dir: string } | { ok: false; error: string } {
  const fallback = allowedWorkspaces[0];
  if (!fallback) return { ok: false, error: "No allowed workspace configured on this Babel Node." };

  const raw = typeof requestedDir === "string" ? requestedDir.trim() : "";
  if (!raw) {
    return { ok: true, dir: path.resolve(fallback) };
  }

  // If a Windows client passes a Windows drive path to a Linux node (or vice versa), fall back to node's primary workspace
  const isWinPath = /^[a-zA-Z]:[\\/]/.test(raw);
  if ((process.platform !== "win32" && isWinPath) || (process.platform === "win32" && raw.startsWith("/") && !raw.startsWith("//"))) {
    return { ok: true, dir: path.resolve(fallback) };
  }

  if (!isWorkspaceAllowed(raw, allowedWorkspaces)) {
    return { ok: false, error: `Workspace "${raw}" is outside this Babel Node's allowed workspace roots (${allowedWorkspaces.join(", ")}).` };
  }

  const resolved = path.resolve(raw);
  if (!fs.existsSync(resolved)) {
    return { ok: false, error: `Workspace directory does not exist on remote node: ${resolved}` };
  }
  return { ok: true, dir: resolved };
}

export function detectPreferredHost(): { host: string; transport: "ws" | "tailscale" } {
  const ifaces = os.networkInterfaces();
  let lanIp: string | null = null;
  for (const entries of Object.values(ifaces)) {
    for (const addr of entries ?? []) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      if (addr.address.startsWith("100.")) {
        return { host: addr.address, transport: "tailscale" };
      }
      if (!lanIp && (addr.address.startsWith("192.168.") || addr.address.startsWith("10.") || addr.address.startsWith("172."))) {
        lanIp = addr.address;
      }
    }
  }
  return { host: lanIp || "127.0.0.1", transport: "ws" };
}

function collectTelemetry(allowedWorkspaces: string[]): NodeTelemetry {
  const totalMem = Math.round(os.totalmem() / (1024 * 1024));
  const freeMem = Math.round(os.freemem() / (1024 * 1024));
  return {
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    cpuCores: os.cpus().length,
    memUsedMb: Math.max(0, totalMem - freeMem),
    memTotalMb: totalMem,
    uptimeSec: Math.round(os.uptime()),
    workspaces: allowedWorkspaces
  };
}

function runScopedCommand(
  command: string,
  cwd: string,
  onChunk: (chunk: string) => void
): Promise<{ ok: boolean; exitCode: number; output: string }> {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const shellCmd = isWin ? "powershell.exe" : "/bin/sh";
    const shellArgs = isWin ? ["-NoProfile", "-Command", command] : ["-c", command];
    const child = spawn(shellCmd, shellArgs, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let combined = "";
    const handleData = (buf: Buffer | string) => {
      const text = String(buf);
      combined = (combined + text).slice(-64_000);
      onChunk(text.slice(0, 240));
    };

    child.stdout?.on("data", handleData);
    child.stderr?.on("data", handleData);

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      resolve({ ok: false, exitCode: 124, output: `${combined}\n[command timed out after 90s]` });
    }, 90_000);

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: (code ?? 1) === 0, exitCode: code ?? 1, output: combined.trim() || "(no output)" });
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, exitCode: 1, output: err.message });
    });
  });
}

async function handleNodeSocketMessage(
  ws: WebSocket,
  raw: WebSocket.RawData,
  allowedWorkspaces: string[],
  onLog?: (msg: string) => void
): Promise<void> {
  let msg: { type?: string; requestId?: string; method?: string; params?: Record<string, unknown> };
  try {
    msg = JSON.parse(String(raw)) as typeof msg;
  } catch {
    return;
  }
  if (msg.type !== "rpc.request" || !msg.requestId || !msg.method) return;

  if (msg.method === "node.telemetry") {
    ws.send(
      JSON.stringify({
        type: "rpc.response",
        requestId: msg.requestId,
        method: msg.method,
        ok: true,
        result: collectTelemetry(allowedWorkspaces)
      })
    );
    return;
  }

  // Execute a scoped workspace tool (list_dir, read_file, write_file, edit_file, grep_search, run_command)
  if (msg.method === "node.tool_exec") {
    const toolName = typeof msg.params?.toolName === "string" ? msg.params.toolName : "";
    const toolArgs = (msg.params?.args && typeof msg.params.args === "object"
      ? msg.params.args
      : {}) as Record<string, unknown>;
    const allowWrite = msg.params?.allowWrite === true;
    const allowExec = msg.params?.allowExec === true;

    const wsRes = resolveRemoteWorkspace(msg.params?.workspaceDir, allowedWorkspaces);
    if (!wsRes.ok) {
      ws.send(JSON.stringify({ type: "rpc.response", requestId: msg.requestId, ok: false, error: wsRes.error }));
      return;
    }

    const tools = createWorkspaceTools(wsRes.dir, { allowWrite, allowExec });
    const tool = tools.find((t) => t.name === toolName);
    if (!tool) {
      ws.send(JSON.stringify({ type: "rpc.response", requestId: msg.requestId, ok: false, error: `Unknown remote tool: ${toolName}` }));
      return;
    }

    onLog?.(`[babel-node] tool ${toolName} (${wsRes.dir})`);
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({ type: "rpc.progress", requestId: msg.requestId, detail: `Running ${toolName} on ${os.hostname()}` }));
    }

    try {
      const result = await tool.execute(toolArgs);
      ws.send(
        JSON.stringify({
          type: "rpc.response",
          requestId: msg.requestId,
          ok: true,
          result: { ok: result.ok, output: result.output, workspaceDir: wsRes.dir }
        })
      );
    } catch (err) {
      ws.send(
        JSON.stringify({
          type: "rpc.response",
          requestId: msg.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        })
      );
    }
    return;
  }

  // Direct remote agent turn execution (for public/local providers reachable from the node itself)
  if (msg.method === "node.run_agent_turn") {
    const wsRes = resolveRemoteWorkspace(msg.params?.workspaceDir, allowedWorkspaces);
    if (!wsRes.ok) {
      ws.send(JSON.stringify({ type: "rpc.response", requestId: msg.requestId, ok: false, error: wsRes.error }));
      return;
    }

    // Mutating and shell tools are offered only when the caller grants them explicitly, as in node.tool_exec.
    const allowWrite = msg.params?.allowWrite === true;
    const allowExec = msg.params?.allowExec === true;
    const tools = createWorkspaceTools(wsRes.dir, { allowWrite, allowExec });
    const prompt = typeof msg.params?.prompt === "string" ? msg.params.prompt : "";
    if (!prompt.trim()) {
      ws.send(JSON.stringify({ type: "rpc.response", requestId: msg.requestId, ok: false, error: "Prompt is required." }));
      return;
    }

    onLog?.(`[babel-node] agent turn (${String(msg.params?.modelId || "default")}) in ${wsRes.dir}`);
    try {
      const result = await runAgentTurn({
        sessionId: String(msg.params?.sessionId || `rn_${crypto.randomBytes(4).toString("hex")}`),
        runtime: (String(msg.params?.runtime || "openai-api")) as RuntimeId,
        protocol: (String(msg.params?.protocol || "openai")) as ProviderProtocol,
        modelId: String(msg.params?.modelId || ""),
        upstreamModelId: String(msg.params?.upstreamModelId || msg.params?.modelId || ""),
        prompt,
        history: Array.isArray(msg.params?.history)
          ? (msg.params.history as Array<{ role: "user" | "assistant"; content: string }>)
          : [],
        systemContext: typeof msg.params?.systemContext === "string" ? msg.params.systemContext : undefined,
        workspaceDir: wsRes.dir,
        effort: (String(msg.params?.effort || "high")) as EffortLevel,
        enableTools: true,
        tools,
        baseUrl: typeof msg.params?.baseUrl === "string" ? msg.params.baseUrl : "",
        apiKey: typeof msg.params?.apiKey === "string" ? msg.params.apiKey : "",
        allowInsecureTls: Boolean(msg.params?.allowInsecureTls),
        onEvent: (event: NormalizedAgentEvent) => {
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: "rpc.event", requestId: msg.requestId, event }));
          }
        }
      });

      ws.send(JSON.stringify({ type: "rpc.response", requestId: msg.requestId, ok: true, result }));
    } catch (err) {
      ws.send(
        JSON.stringify({
          type: "rpc.response",
          requestId: msg.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        })
      );
    }
    return;
  }

  if (msg.method === "node.spawn_task") {
    const wsRes = resolveRemoteWorkspace(msg.params?.workspaceDir, allowedWorkspaces);
    if (!wsRes.ok) {
      ws.send(JSON.stringify({ type: "rpc.response", requestId: msg.requestId, ok: false, error: wsRes.error }));
      return;
    }

    const cmd = typeof msg.params?.command === "string" ? msg.params.command.trim() : "";

    if (!cmd) {
      ws.send(
        JSON.stringify({
          type: "rpc.response",
          requestId: msg.requestId,
          ok: false,
          error: "A concrete shell command is required for node.spawn_task (prompt interpolation into a shell is disabled for safety)."
        })
      );
      return;
    }

    onLog?.(`[babel-node] exec: ${cmd.slice(0, 100)}`);
    const res = await runScopedCommand(cmd, wsRes.dir, (chunk) => {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: "rpc.progress", requestId: msg.requestId, detail: chunk.trim() }));
      }
    });

    ws.send(JSON.stringify({ type: "rpc.response", requestId: msg.requestId, ok: res.ok, result: res }));
    return;
  }

  ws.send(JSON.stringify({ type: "rpc.response", requestId: msg.requestId, ok: false, error: `Unsupported RPC method: ${msg.method}` }));
}

export function createBabelNodeServer(config: BabelNodeConfig) {
  const server = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, name: config.name, role: "babel-node" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    const header = req.headers.authorization?.replace(/^Bearer\s+/i, "").trim() || "";
    const tokenBuf = Buffer.from(config.authToken);
    const providedBuf = Buffer.from(header);
    const valid =
      tokenBuf.length > 0 &&
      tokenBuf.length === providedBuf.length &&
      crypto.timingSafeEqual(tokenBuf, providedBuf);

    if (!valid) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(JSON.stringify({ type: "telemetry", telemetry: collectTelemetry(config.allowedWorkspaces) }));
      ws.on("message", (raw) => {
        void handleNodeSocketMessage(ws, raw, config.allowedWorkspaces);
      });
    });
  });

  return {
    server,
    listen(): Promise<number> {
      return new Promise((resolve) => {
        server.listen(config.port, config.bindHost, () => {
          const addr = server.address();
          resolve(typeof addr === "object" && addr ? addr.port : config.port);
        });
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close();
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  };
}

/**
 * Connects this remote machine outbound to Babel Cloud Relay (wss://babel.sforzin.dev/ws/relay)
 * so Linux & Windows machines behind NAT/CGNAT connect seamlessly with zero open inbound ports.
 */
export function connectBabelNodeToRelay(options: {
  relayUrl: string;
  nodeId: string;
  token: string;
  allowedWorkspaces: string[];
  onLog?: (msg: string) => void;
}): { close: () => void } {
  let stopped = false;
  let activeWs: WebSocket | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let pingTimer: NodeJS.Timeout | null = null;

  const connect = () => {
    if (stopped) return;
    const sep = options.relayUrl.includes("?") ? "&" : "?";
    const fullUrl = `${options.relayUrl}${sep}role=node&nodeId=${encodeURIComponent(options.nodeId)}&token=${encodeURIComponent(options.token)}`;
    const ws = new WebSocket(fullUrl);
    activeWs = ws;

    ws.on("open", () => {
      options.onLog?.(`[babel-node] connected outbound to Babel Relay (${options.nodeId})`);
      ws.send(JSON.stringify({ type: "telemetry", telemetry: collectTelemetry(options.allowedWorkspaces) }));

      if (pingTimer) clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (ws.readyState === 1) {
          try {
            ws.ping();
          } catch {
            /* ignore */
          }
        }
      }, 25_000);
      pingTimer.unref?.();
    });

    ws.on("message", (raw) => {
      void handleNodeSocketMessage(ws, raw, options.allowedWorkspaces, options.onLog);
    });

    ws.on("close", () => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (!stopped) {
        options.onLog?.("[babel-node] relay disconnected, retrying in 4s...");
        reconnectTimer = setTimeout(connect, 4000);
      }
    });

    ws.on("error", (err) => {
      options.onLog?.(`[babel-node] relay error: ${err.message}`);
    });
  };

  connect();

  return {
    close() {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pingTimer) clearInterval(pingTimer);
      try {
        activeWs?.close();
      } catch {
        /* ignore */
      }
    }
  };
}
