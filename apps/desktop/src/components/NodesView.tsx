import type { NodeTransport } from "@babel-harness/contracts";
import { Cloud, Copy, Cpu, Link2, MessageSquarePlus, Play, Plus, RefreshCw, Server, Terminal, Trash2 } from "lucide-react";
import { useState } from "react";
import { babelApi } from "../lib/api";
import { useBabelStore } from "../store/useBabelStore";

export function NodesView() {
  const nodes = useBabelStore((s) => s.nodes);
  const cloud = useBabelStore((s) => s.cloud);
  const refreshNodes = useBabelStore((s) => s.refreshNodes);
  const createNewSession = useBabelStore((s) => s.createNewSession);
  const openSettings = useBabelStore((s) => s.openSettings);
  const showToast = useBabelStore((s) => s.showToast);

  const [adding, setAdding] = useState(false);
  const [pairCode, setPairCode] = useState("");
  const [relayName, setRelayName] = useState("");
  const [relayResult, setRelayResult] = useState<{
    shortCode: string;
    installLinux: string;
    installWindows: string;
    nodeCommand: string;
    pairingLink: string;
  } | null>(null);
  const [installOs, setInstallOs] = useState<"linux" | "windows">("linux");
  const [name, setName] = useState("");
  const [endpoint, setEndpoint] = useState("ws://127.0.0.1:8790");
  const [transport, setTransport] = useState<NodeTransport>("ws");
  const [sshTarget, setSshTarget] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [defaultWorkspace, setDefaultWorkspace] = useState("");

  const [busyId, setBusyId] = useState<string | null>(null);
  const [quickCmd, setQuickCmd] = useState<Record<string, string>>({});
  const [cmdOutput, setCmdOutput] = useState<Record<string, string>>({});

  const handlePair = async () => {
    if (!name.trim() || !endpoint.trim()) return;
    await babelApi.registerNode({
      name: name.trim(),
      endpoint: endpoint.trim(),
      transport,
      sshTarget: transport === "ssh-tunnel" ? sshTarget.trim() : undefined,
      authToken: authToken.trim(),
      defaultWorkspace: defaultWorkspace.trim() || undefined
    });
    await refreshNodes();
    setAdding(false);
    setName("");
    setAuthToken("");
    showToast(`Paired Babel Node "${name.trim()}"`);
  };

  const handleConnect = async (id: string) => {
    setBusyId(id);
    try {
      await babelApi.connectNode(id);
      await refreshNodes();
      showToast("Connected to Babel Node");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
      await refreshNodes();
    } finally {
      setBusyId(null);
    }
  };

  const handleQuickRun = async (id: string) => {
    const command = (quickCmd[id] || "").trim();
    if (!command) return;
    setBusyId(id);
    try {
      const res = await babelApi.spawnNodeCommand(id, command);
      setCmdOutput((prev) => ({ ...prev, [id]: res.output }));
    } catch (err) {
      setCmdOutput((prev) => ({ ...prev, [id]: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-5xl space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-ink-1">Babel Nodes</h2>
            <p className="mt-0.5 text-[13px] text-ink-3">
              Connect secondary PCs, VPS instances, homelabs, or containers via `babel-node` and spawn agents remotely.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setAdding((v) => !v)}
            className="flex h-9 items-center gap-1.5 rounded-ctl bg-cta-bg px-3.5 text-[13px] font-medium text-cta-fg"
          >
            <Plus className="h-4 w-4" />
            <span>Pair Remote Machine</span>
          </button>
        </div>

        {/* 1-Click Pairing Code Bar + Managed Babel Cloud Relay */}
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          <div className="space-y-2 rounded-card border border-hairline bg-surface-2/50 p-4">
            <div className="flex items-center gap-1.5 text-[13px] font-medium text-ink-1">
              <Link2 className="h-4 w-4 text-ink-2" />
              <span>1-Click Pair Link (`babel-pair://`)</span>
            </div>
            <p className="text-[12px] text-ink-3">
              Run <code className="text-ink-1">node apps/node/dist/cli.js up</code> on the remote PC and paste its pairing link below.
            </p>
            <div className="flex items-center gap-2">
              <input
                value={pairCode}
                onChange={(e) => setPairCode(e.target.value)}
                placeholder="babel-pair://..."
                className="babel-input h-8 flex-1 px-2.5 text-[12px]"
              />
              <button
                type="button"
                disabled={!pairCode.trim()}
                onClick={async () => {
                  try {
                    const { node } = await babelApi.pairNodeFromCode(pairCode.trim());
                    setPairCode("");
                    await refreshNodes();
                    showToast(`Paired "${node.name}"`);
                    void handleConnect(node.id);
                  } catch (err) {
                    showToast(err instanceof Error ? err.message : String(err));
                  }
                }}
                className="h-8 rounded-ctl bg-cta-bg px-3 text-[12px] font-medium text-cta-fg disabled:opacity-40"
              >
                Pair &amp; Connect
              </button>
            </div>
          </div>

          <div className="space-y-2 rounded-card border border-hairline bg-surface-2/50 p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[13px] font-medium text-ink-1">
                <Cloud className="h-4 w-4 text-accent" />
                <span>Babel Cloud Relay (Zero Open Ports)</span>
              </div>
              <span className="rounded-full bg-surface-3 px-2 py-0.5 text-[10px] font-semibold uppercase text-ink-2">
                Plus / Pro
              </span>
            </div>
            <p className="text-[12px] text-ink-3">
              Connect remote PCs behind any router or CGNAT through Babel Cloud without VPN or SSH setup.
            </p>
            {cloud?.signedIn && (cloud.account?.relayNodeLimit ?? 0) > 0 ? (
              <div className="flex items-center gap-2">
                <input
                  value={relayName}
                  onChange={(e) => setRelayName(e.target.value)}
                  placeholder="New machine name (e.g. Home PC)"
                  className="babel-input h-8 flex-1 px-2.5 text-[12px]"
                />
                <button
                  type="button"
                  disabled={!relayName.trim()}
                  onClick={async () => {
                    try {
                      const res = await babelApi.cloudCreateRelayNode(relayName.trim());
                      setRelayResult({
                        shortCode: res.shortCode,
                        installLinux: res.installLinux,
                        installWindows: res.installWindows,
                        nodeCommand: res.nodeCommand,
                        pairingLink: res.pairingLink
                      });
                      setRelayName("");
                      await refreshNodes();
                      showToast(`Pairing code ${res.shortCode} ready`);
                    } catch (err) {
                      showToast(err instanceof Error ? err.message : String(err));
                    }
                  }}
                  className="h-8 rounded-ctl bg-cta-bg px-3 text-[12px] font-medium text-cta-fg disabled:opacity-40"
                >
                  Generate
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => openSettings("account")}
                className="h-8 rounded-ctl border border-strong px-3 text-[12px] font-medium text-ink-1 hover:bg-hover"
              >
                {cloud?.signedIn ? "Upgrade to Plus/Pro for Managed Relay" : "Sign in to Babel Cloud"}
              </button>
            )}
          </div>
        </div>

        {relayResult && (
          <div className="space-y-3 rounded-card border border-strong bg-surface-2 p-4 text-[12px]">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-[11px] uppercase tracking-wider text-ink-3">Instant Pairing Code (valid 30m)</div>
                <div className="mt-1 flex items-center gap-2">
                  <span className="rounded-ctl border border-strong bg-canvas px-3 py-1.5 text-[18px] font-semibold tracking-[0.12em] text-ink-1 tabular-nums">
                    {relayResult.shortCode}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard?.writeText(relayResult.shortCode);
                      showToast(`Copied code ${relayResult.shortCode}`);
                    }}
                    className="flex h-8 items-center gap-1.5 rounded-ctl border border-hairline px-2.5 text-ink-2 hover:bg-hover hover:text-ink-1"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    <span>Copy code</span>
                  </button>
                </div>
              </div>

              <div className="inline-flex rounded-ctl border border-hairline bg-canvas p-0.5">
                <button
                  type="button"
                  onClick={() => setInstallOs("linux")}
                  className={`rounded-tiny px-2.5 py-1 text-[11px] font-medium ${
                    installOs === "linux" ? "bg-surface-2 text-ink-1" : "text-ink-3 hover:text-ink-1"
                  }`}
                >
                  Linux / macOS
                </button>
                <button
                  type="button"
                  onClick={() => setInstallOs("windows")}
                  className={`rounded-tiny px-2.5 py-1 text-[11px] font-medium ${
                    installOs === "windows" ? "bg-surface-2 text-ink-1" : "text-ink-3 hover:text-ink-1"
                  }`}
                >
                  Windows
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-ink-3">
                <span>
                  {installOs === "linux"
                    ? "1-line install & connect (Linux / macOS):"
                    : "1-line install on Windows PowerShell, then enter the code above:"}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const cmd = installOs === "linux" ? relayResult.installLinux : relayResult.installWindows;
                    void navigator.clipboard?.writeText(cmd);
                    showToast("Copied installer command");
                  }}
                  className="flex h-6 items-center gap-1 rounded-tiny px-2 text-ink-2 hover:bg-hover hover:text-ink-1"
                >
                  <Copy className="h-3 w-3" />
                  <span>Copy</span>
                </button>
              </div>
              <pre className="overflow-x-auto rounded-ctl bg-canvas p-2.5 text-[11px] text-ink-1">
                {installOs === "linux" ? relayResult.installLinux : relayResult.installWindows}
              </pre>
              <div className="text-[11px] text-ink-3">
                Already installed <code className="text-ink-2">babel-node</code>? Run{" "}
                <code className="text-ink-1">{relayResult.nodeCommand}</code>
              </div>
            </div>
          </div>
        )}

        {adding && (
          <div className="space-y-3 rounded-card border border-strong bg-surface-2 p-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-[12px] text-ink-2">
                <span>Machine Name</span>
                <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Homelab VPS / Kali Box" className="babel-input h-9 w-full px-3 text-[13px]" />
              </label>
              <label className="space-y-1 text-[12px] text-ink-2">
                <span>Transport</span>
                <select value={transport} onChange={(e) => setTransport(e.target.value as NodeTransport)} className="babel-input h-9 w-full px-2.5 text-[13px]">
                  <option value="ws" className="bg-surface-3">LAN / Direct WebSocket (ws://)</option>
                  <option value="tailscale" className="bg-surface-3">Tailscale / WireGuard Mesh</option>
                  <option value="wss" className="bg-surface-3">TLS WebSocket (wss://)</option>
                  <option value="ssh-tunnel" className="bg-surface-3">Auto SSH Tunnel (Zero Open Ports)</option>
                </select>
              </label>
              <label className="space-y-1 text-[12px] text-ink-2">
                <span>Endpoint URL</span>
                <input value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="ws://100.64.0.10:8790" className="babel-input h-9 w-full px-3 text-[13px]" />
              </label>
              <label className="space-y-1 text-[12px] text-ink-2">
                <span>Pairing Auth Token</span>
                <input type="password" value={authToken} onChange={(e) => setAuthToken(e.target.value)} placeholder="bn_..." className="babel-input h-9 w-full px-3 text-[13px]" />
              </label>
              {transport === "ssh-tunnel" && (
                <label className="space-y-1 text-[12px] text-ink-2">
                  <span>SSH Target (from ~/.ssh/config)</span>
                  <input value={sshTarget} onChange={(e) => setSshTarget(e.target.value)} placeholder="user@192.168.1.50" className="babel-input h-9 w-full px-3 text-[13px]" />
                </label>
              )}
              <label className="space-y-1 text-[12px] text-ink-2">
                <span>Default Remote Workspace (optional)</span>
                <input value={defaultWorkspace} onChange={(e) => setDefaultWorkspace(e.target.value)} placeholder="/home/user/projects" className="babel-input h-9 w-full px-3 text-[13px]" />
              </label>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setAdding(false)} className="h-8 rounded-ctl px-3 text-[12px] text-ink-2 hover:bg-hover">
                Cancel
              </button>
              <button type="button" onClick={() => void handlePair()} className="h-8 rounded-ctl bg-cta-bg px-3.5 text-[12px] font-medium text-cta-fg">
                Save Node
              </button>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {nodes.map((node) => (
            <div key={node.id} className="space-y-3 rounded-card border border-hairline bg-surface-2/60 p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <div className="flex h-9 w-9 items-center justify-center rounded-ctl bg-surface-3">
                    {node.isLocal ? <Cpu className="h-4 w-4 text-ink-1" /> : <Server className="h-4 w-4 text-ink-1" />}
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-[14px] font-medium text-ink-1">{node.name}</span>
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          node.status === "online"
                            ? "bg-success/15 text-success"
                            : node.status === "error"
                              ? "bg-danger/15 text-danger"
                              : "bg-surface-3 text-ink-3"
                        }`}
                      >
                        {node.status}
                      </span>
                    </div>
                    <div className="text-[12px] text-ink-3">{node.isLocal ? "Host machine" : `${node.transport} · ${node.endpoint}`}</div>
                  </div>
                </div>
                {!node.isLocal && (
                  <button
                    type="button"
                    onClick={async () => {
                      await babelApi.deleteNode(node.id);
                      await refreshNodes();
                    }}
                    className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:text-danger"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              {node.telemetry && (
                <div className="grid grid-cols-3 gap-2 rounded-ctl bg-canvas/70 px-3 py-2 text-[11px] text-ink-3 tabular-nums">
                  <div>OS: {node.telemetry.platform}/{node.telemetry.arch}</div>
                  <div>CPU: {node.telemetry.cpuCores ?? "-"} cores</div>
                  <div>
                    RAM: {node.telemetry.memUsedMb ? `${Math.round(node.telemetry.memUsedMb / 1024)}/${Math.round((node.telemetry.memTotalMb ?? 0) / 1024)}GB` : "-"}
                  </div>
                </div>
              )}

              {node.lastError && <div className="text-[12px] text-danger">{node.lastError}</div>}

              {!node.isLocal && (
                <div className="flex items-center gap-2">
                  <div className="babel-input flex h-8 flex-1 items-center gap-1.5 px-2.5">
                    <Terminal className="h-3.5 w-3.5 text-ink-3" />
                    <input
                      value={quickCmd[node.id] || ""}
                      onChange={(e) => setQuickCmd((p) => ({ ...p, [node.id]: e.target.value }))}
                      onKeyDown={(e) => e.key === "Enter" && void handleQuickRun(node.id)}
                      placeholder="Quick remote command (e.g. uname -a)..."
                      className="w-full bg-transparent text-[12px] text-ink-1 placeholder:text-ink-3 focus:outline-none"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={busyId === node.id}
                    onClick={() => void handleQuickRun(node.id)}
                    className="flex h-8 items-center gap-1 rounded-ctl border border-hairline px-2.5 text-[12px] text-ink-1 hover:bg-hover"
                  >
                    <Play className="h-3 w-3" />
                    <span>Run</span>
                  </button>
                </div>
              )}

              {cmdOutput[node.id] && (
                <pre className="max-h-32 overflow-auto rounded-ctl bg-canvas p-2.5 text-[11px] text-ink-2 whitespace-pre-wrap">
                  {cmdOutput[node.id]}
                </pre>
              )}

              <div className="flex items-center justify-between pt-2 border-t border-hairline">
                <button
                  type="button"
                  onClick={() => void createNewSession({ nodeId: node.id, workspaceDir: node.defaultWorkspace ?? undefined })}
                  className="flex h-7 items-center gap-1.5 rounded-ctl px-2 text-[12px] font-medium text-ink-1 hover:bg-hover"
                >
                  <MessageSquarePlus className="h-3.5 w-3.5" />
                  <span>New Session on Node</span>
                </button>
                {!node.isLocal && (
                  <button
                    type="button"
                    disabled={busyId === node.id}
                    onClick={() => void handleConnect(node.id)}
                    className="flex h-7 items-center gap-1 rounded-ctl px-2.5 text-[12px] text-ink-2 hover:bg-hover hover:text-ink-1"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${busyId === node.id ? "animate-spin" : ""}`} />
                    <span>{node.status === "online" ? "Reconnect" : "Connect"}</span>
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
