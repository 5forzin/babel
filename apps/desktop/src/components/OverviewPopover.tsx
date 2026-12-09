import { ChevronRight, Code2, MoreVertical } from "lucide-react";
import { useEffect, useRef } from "react";
import { useBabelStore } from "../store/useBabelStore";
import { IconBrowser, IconFiles, IconModules, IconNodes, IconReview, IconTerminal } from "./BabelIcons";
import { ThinkingOrbit } from "./ThinkingIndicator";

export function OverviewPopover() {
  const overviewOpen = useBabelStore((s) => s.overviewOpen);
  const setOverviewOpen = useBabelStore((s) => s.setOverviewOpen);
  const terminalPaneOpen = useBabelStore((s) => s.terminalPaneOpen);
  const workspaceGit = useBabelStore((s) => s.workspaceGit);
  const nodes = useBabelStore((s) => s.nodes);
  const sessions = useBabelStore((s) => s.sessions);
  const streaming = useBabelStore((s) => s.streaming);
  const libraryItems = useBabelStore((s) => s.libraryItems);
  const automationRuns = useBabelStore((s) => s.automationRuns);

  const runDualReview = useBabelStore((s) => s.runDualReview);
  const openDiffDrawer = useBabelStore((s) => s.openDiffDrawer);
  const toggleTerminalPane = useBabelStore((s) => s.toggleTerminalPane);
  const setRightSidebarMode = useBabelStore((s) => s.setRightSidebarMode);
  const setActiveView = useBabelStore((s) => s.setActiveView);
  const selectSession = useBabelStore((s) => s.selectSession);
  const createNewSession = useBabelStore((s) => s.createNewSession);

  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!overviewOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        const target = e.target as HTMLElement | null;
        if (target?.closest("[data-overview-trigger]")) return;
        setOverviewOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOverviewOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [overviewOpen, setOverviewOpen]);

  if (!overviewOpen) return null;

  const changedCount = workspaceGit?.changedFiles.length ?? 0;
  const remoteNodes = nodes.filter((n) => !n.isLocal);
  const runningSession =
    streaming.active && streaming.sessionId ? sessions.find((s) => s.id === streaming.sessionId) ?? null : null;

  return (
    <div
      ref={ref}
      className="anim-modal-in fixed right-3 top-12 z-50 w-[332px] max-h-[calc(100vh-64px)] overflow-y-auto rounded-[14px] border border-strong bg-surface-2/95 shadow-overlay backdrop-blur-md select-none"
    >
      {/* Header + Quick Actions */}
      <div className="border-b border-hairline p-2">
        <div className="flex items-center justify-between px-2 py-1.5">
          <span className="text-[12px] font-medium text-ink-3">Overview</span>
          <button
            type="button"
            onClick={() => setRightSidebarMode("menu")}
            title="Open docked right sidebar"
            className="flex h-6 w-6 items-center justify-center rounded-tiny text-ink-3 hover:bg-hover hover:text-ink-1"
          >
            <MoreVertical className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="space-y-0.5">
          <button
            type="button"
            onClick={() => void runDualReview()}
            className="flex h-9 w-full items-center gap-3 rounded-ctl px-2 text-[13px] text-ink-1/90 hover:bg-hover hover:text-ink-1"
          >
            <IconReview size={16} className="text-ink-2" />
            <span>Review</span>
          </button>
          <button
            type="button"
            onClick={() => openDiffDrawer(null)}
            className="flex h-9 w-full items-center justify-between rounded-ctl px-2 text-[13px] text-ink-1/90 hover:bg-hover hover:text-ink-1"
          >
            <span className="flex items-center gap-3">
              <IconFiles size={16} className="text-ink-2" />
              <span>Files &amp; Diff</span>
            </span>
            {changedCount > 0 && (
              <span className="rounded-full bg-surface-3 px-1.5 py-0.5 text-[11px] leading-none text-ink-2 tabular-nums">
                {changedCount}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => toggleTerminalPane()}
            className="flex h-9 w-full items-center justify-between rounded-ctl px-2 text-[13px] text-ink-1/90 hover:bg-hover hover:text-ink-1"
          >
            <span className="flex items-center gap-3">
              <IconTerminal size={16} className="text-ink-2" />
              <span>Terminal</span>
            </span>
            {terminalPaneOpen && <span className="h-1.5 w-1.5 rounded-full bg-success" />}
          </button>
          <button
            type="button"
            onClick={() => setRightSidebarMode("browser")}
            className="flex h-9 w-full items-center gap-3 rounded-ctl px-2 text-[13px] text-ink-1/90 hover:bg-hover hover:text-ink-1"
          >
            <IconBrowser size={16} className="text-ink-2" />
            <span>Browser</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveView("modules")}
            className="flex h-9 w-full items-center justify-between rounded-ctl px-2 text-[13px] text-ink-1/90 hover:bg-hover hover:text-ink-1"
          >
            <span className="flex items-center gap-3">
              <IconModules size={16} className="text-ink-2" />
              <span>Modules</span>
            </span>
            <ChevronRight className="h-3.5 w-3.5 text-ink-3" />
          </button>
        </div>
      </div>

      {/* Remote Nodes Section */}
      <div className="border-b border-hairline p-2.5">
        <div className="mb-1.5 flex items-center justify-between px-1.5">
          <div className="flex items-center gap-2 text-[12px] font-medium text-ink-3">
            <span>Remote Nodes</span>
            <span className="rounded-full bg-surface-3 px-1.5 py-0.5 text-[10px] leading-none text-ink-2 tabular-nums">
              {remoteNodes.length}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setActiveView("nodes")}
            className="text-[11px] text-ink-3 hover:text-ink-1"
          >
            See all
          </button>
        </div>
        {remoteNodes.length === 0 ? (
          <div className="px-1.5 py-1 text-[12px] text-ink-3">No remote nodes paired yet.</div>
        ) : (
          <div className="space-y-0.5">
            {remoteNodes.slice(0, 4).map((node) => (
              <button
                key={node.id}
                type="button"
                onClick={() => {
                  setOverviewOpen(false);
                  void createNewSession({ nodeId: node.id, workspaceDir: node.defaultWorkspace ?? undefined });
                }}
                className="flex h-8 w-full items-center justify-between rounded-ctl px-1.5 text-left text-[13px] text-ink-1/90 hover:bg-hover"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <IconNodes size={14} className="text-ink-3" />
                  <span className="truncate">{node.name}</span>
                </span>
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    node.status === "online" ? "bg-success" : "bg-ink-3/40"
                  }`}
                />
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Background Tasks & Live Agents */}
      <div className="border-b border-hairline p-2.5">
        <div className="mb-1.5 flex items-center gap-2 px-1.5 text-[12px] font-medium text-ink-3">
          <span>Active Tasks</span>
          <span className="rounded-full bg-surface-3 px-1.5 py-0.5 text-[10px] leading-none text-ink-2 tabular-nums">
            {(runningSession ? 1 : 0) + streaming.subagents.length + automationRuns.length}
          </span>
        </div>
        <div className="space-y-0.5">
          {runningSession && (
            <button
              type="button"
              onClick={() => {
                setOverviewOpen(false);
                void selectSession(runningSession.id);
              }}
              className="flex h-8 w-full items-center gap-2 rounded-ctl px-1.5 text-left text-[13px] text-ink-1 hover:bg-hover"
            >
              <ThinkingOrbit size={13} />
              <span className="truncate">{runningSession.title}</span>
            </button>
          )}
          {automationRuns.slice(0, 3).map((run) => (
            <button
              key={run.id}
              type="button"
              onClick={() => setActiveView("automations")}
              className="flex h-8 w-full items-center justify-between rounded-ctl px-1.5 text-left text-[12px] text-ink-2 hover:bg-hover hover:text-ink-1"
            >
              <span className="truncate">&gt;_ {run.automationId}</span>
              <span className="text-[11px] text-ink-3">{run.status}</span>
            </button>
          ))}
          {!runningSession && automationRuns.length === 0 && (
            <div className="px-1.5 py-1 text-[12px] text-ink-3">Idle — no active background tasks.</div>
          )}
        </div>
      </div>

      {/* Library / Artifacts */}
      <div className="p-2.5">
        <div className="mb-1.5 flex items-center justify-between px-1.5">
          <div className="flex items-center gap-2 text-[12px] font-medium text-ink-3">
            <span>Library</span>
            <span className="rounded-full bg-surface-3 px-1.5 py-0.5 text-[10px] leading-none text-ink-2 tabular-nums">
              {libraryItems.length}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setActiveView("library")}
            className="text-[11px] text-ink-3 hover:text-ink-1"
          >
            See all
          </button>
        </div>
        <div className="space-y-0.5">
          {libraryItems.slice(0, 4).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveView("library")}
              className="flex h-8 w-full items-center gap-2.5 rounded-ctl px-1.5 text-left text-[13px] text-ink-1/85 hover:bg-hover hover:text-ink-1"
            >
              <Code2 className="h-3.5 w-3.5 shrink-0 text-ink-3" />
              <span className="truncate">{item.title}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
