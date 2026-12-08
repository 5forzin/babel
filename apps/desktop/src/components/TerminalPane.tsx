import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import { RefreshCw, Terminal as TerminalIcon, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { getWsBase } from "../lib/api";
import { useBabelStore } from "../store/useBabelStore";

export function TerminalPane() {
  const terminalPaneOpen = useBabelStore((s) => s.terminalPaneOpen);
  const toggleTerminalPane = useBabelStore((s) => s.toggleTerminalPane);
  const workspaceDir = useBabelStore((s) => s.workspaceDir);
  const selectedNodeId = useBabelStore((s) => s.selectedNodeId);
  const theme = useBabelStore((s) => s.theme);

  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const [status, setStatus] = useState<"connecting" | "connected" | "closed">("connecting");
  const [sessionNonce, setSessionNonce] = useState(0);

  useEffect(() => {
    if (!terminalPaneOpen || !containerRef.current) return;

    const term = new XTerm({
      cursorBlink: true,
      fontSize: 13,
      lineHeight: 1.35,
      theme:
        theme === "dark"
          ? { background: "#0D0E11", foreground: "#EBEDEF", cursor: "#EBEDEF" }
          : { background: "#FFFFFF", foreground: "#0D0E11", cursor: "#0D0E11" }
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(containerRef.current);
    fit.fit();
    termRef.current = term;

    const token = window.babelDesktop?.apiToken;
    const params = new URLSearchParams();
    if (workspaceDir) params.set("cwd", workspaceDir);
    if (selectedNodeId) params.set("nodeId", selectedNodeId);
    if (token) params.set("token", token);

    setStatus("connecting");
    const ws = new WebSocket(`${getWsBase()}/ws/terminal?${params.toString()}`);
    wsRef.current = ws;

    ws.onopen = () => setStatus("connected");
    ws.onclose = () => setStatus("closed");
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as { type?: string; data?: string; history?: string };
        if (msg.type === "ready" && msg.history) term.write(msg.history);
        if (msg.type === "output" && msg.data) term.write(msg.data);
      } catch {
        /* ignore */
      }
    };

    let lineBuffer = "";
    const dataDisp = term.onData((chunk) => {
      if (ws.readyState !== 1) return;
      if (chunk === "\r") {
        term.write("\r\n");
        ws.send(JSON.stringify({ type: "input", data: `${lineBuffer}\n` }));
        lineBuffer = "";
      } else if (chunk === "\u007f") {
        if (lineBuffer.length > 0) {
          lineBuffer = lineBuffer.slice(0, -1);
          term.write("\b \b");
        }
      } else if (chunk === "\u0003") {
        term.write("^C\r\n");
        lineBuffer = "";
        ws.send(JSON.stringify({ type: "input", data: "\u0003" }));
      } else {
        lineBuffer += chunk;
        term.write(chunk);
      }
    });

    const ro = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        /* ignore */
      }
    });
    ro.observe(containerRef.current);

    return () => {
      dataDisp.dispose();
      ro.disconnect();
      ws.close();
      term.dispose();
      termRef.current = null;
      wsRef.current = null;
    };
  }, [terminalPaneOpen, workspaceDir, selectedNodeId, theme, sessionNonce]);

  if (!terminalPaneOpen) return null;

  return (
    <section className="sheet anim-drawer-in flex h-[250px] shrink-0 flex-col">
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-hairline px-3">
        <div className="flex items-center gap-2 text-[12px]">
          <TerminalIcon className="h-3.5 w-3.5 text-ink-2" strokeWidth={1.6} />
          <span className="font-medium text-ink-1">Terminal</span>
          <span className="text-ink-3">· {selectedNodeId === "local" ? "Local" : selectedNodeId}</span>
          <span className={`h-1.5 w-1.5 rounded-full ${status === "connected" ? "bg-success" : "bg-warning"}`} />
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title="Clear terminal"
            onClick={() => termRef.current?.clear()}
            className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Restart shell"
            onClick={() => setSessionNonce((n) => n + 1)}
            className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            aria-label="Close terminal"
            onClick={toggleTerminalPane}
            className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div ref={containerRef} className="min-h-0 flex-1 bg-canvas px-2 py-1" />
    </section>
  );
}
