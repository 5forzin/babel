import { ChevronRight, Code2, MoreVertical } from "lucide-react";
import { useBabelStore } from "../store/useBabelStore";
import { IconBrowser, IconFiles, IconModules, IconNodes, IconReview, IconTerminal } from "./BabelIcons";
import { ThinkingOrbit } from "./ThinkingIndicator";

/**
 * Docked Workspace Overview card — shares space inline inside the main workspace sheet
 * (mutually exclusive with the Right Sidebar) with clean inset breathing margins.
 */
export function OverviewPopover() {
  const overviewOpen = useBabelStore((s) => s.overviewOpen);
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

  const changedCount = workspaceGit?.changedFiles.length ?? 0;
  const remoteNodes = nodes.filter((n) => !n.isLocal);
  const runningSession =
    streaming.active && streaming.sessionId ? sessions.find((s) => s.id === streaming.sessionId) ?? null : null;
  const activeTaskCount = (runningSession ? 1 : 0) + streaming.subagents.length + automationRuns.length;

  return (
    <div className="overview-slot" data-open={overviewOpen ? "true" : "false"} aria-hidden={!overviewOpen}>
      <aside
        aria-label="Workspace Overview"
        className="overview-slot__inner flex flex-col overflow-y-auto pt-4 pr-3.5 pb-4 pl-2 select-none"
      >
      <div className="overflow-hidden rounded-[14px] border border-hairline bg-surface-2/45">
        {/* Header + Primary Actions */}
        <div className="border-b border-hairline px-2 pt-2.5 pb-2">
          <div className="flex items-center justify-between px-2 pb-1.5">
            <span className="text-[12px] font-medium text-ink-3">Overview</span>
            <button
              type="button"
              onClick={() => setRightSidebarMode("menu")}
              title="Switch to Right Sidebar"
              aria-label="Switch to Right Sidebar"
              className="flex h-6 w-6 items-center justify-center rounded-tiny text-ink-3 hover:bg-hover hover:text-ink-1"
            >
              <MoreVertical className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="space-y-0.5">
            <button
              type="button"
              onClick={() => void runDualReview()}
              className="flex h-9 w-full items-center gap-3 rounded-ctl px-2 text-[13px] text-ink-1/90 transition-colors hover:bg-hover hover:text-ink-1"
            >
              <IconReview size={16} className="text-ink-2" />
              <span>Review</span>
            </button>
            <button
              type="button"
              onClick={() => openDiffDrawer(null)}
              className="flex h-9 w-full items-center justify-between rounded-ctl px-2 text-[13px] text-ink-1/90 transition-colors hover:bg-hover hover:text-ink-1"
            >
              <span className="flex items-center gap-3">
                <IconFiles size={16} className="text-ink-2" />
                <span>Files</span>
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
              className="flex h-9 w-full items-center justify-between rounded-ctl px-2 text-[13px] text-ink-1/90 transition-colors hover:bg-hover hover:text-ink-1"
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
              className="flex h-9 w-full items-center gap-3 rounded-ctl px-2 text-[13px] text-ink-1/90 transition-colors hover:bg-hover hover:text-ink-1"
            >
              <IconBrowser size={16} className="text-ink-2" />
              <span>Browser</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveView("modules")}
              className="flex h-9 w-full items-center justify-between rounded-ctl px-2 text-[13px] text-ink-1/90 transition-colors hover:bg-hover hover:text-ink-1"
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
        <div className="border-b border-hairline px-2 py-2.5">
          <div className="mb-1 flex items-center justify-between px-2">
            <div className="flex items-center gap-2 text-[12px] font-medium text-ink-3">
              <span>Remote Nodes</span>
              <span className="rounded-full bg-surface-3 px-1.5 py-0.5 text-[10px] leading-none text-ink-2 tabular-nums">
                {remoteNodes.length}
              </span>
            </div>
          </div>
          {remoteNodes.length === 0 ? (
            <button
              type="button"
              onClick={() => setActiveView("nodes")}
              className="flex h-8 w-full items-center px-2 text-left text-[12px] text-ink-3 hover:text-ink-1"
            >
              Pair a remote machine...
            </button>
          ) : (
            <div className="space-y-0.5">
              {remoteNodes.slice(0, 4).map((node) => (
                <button
                  key={node.id}
                  type="button"
                  onClick={() =>
                    void createNewSession({ nodeId: node.id, workspaceDir: node.defaultWorkspace ?? undefined })
                  }
                  className="flex h-8 w-full items-center justify-between rounded-ctl px-2 text-left text-[13px] text-ink-1/90 hover:bg-hover"
                >
                  <span className="flex min-w-0 items-center gap-2.5">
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

        {/* Background Tasks & Active Agents */}
        <div className="border-b border-hairline px-2 py-2.5">
          <div className="mb-1 flex items-center gap-2 px-2 text-[12px] font-medium text-ink-3">
            <span>Background Tasks</span>
            <span className="rounded-full bg-surface-3 px-1.5 py-0.5 text-[10px] leading-none text-ink-2 tabular-nums">
              {activeTaskCount}
            </span>
          </div>
          <div className="space-y-0.5">
            {runningSession && (
              <button
                type="button"
                onClick={() => void selectSession(runningSession.id)}
                className="flex h-8 w-full items-center gap-2 rounded-ctl px-2 text-left text-[13px] text-ink-1 hover:bg-hover"
              >
                <ThinkingOrbit size={13} />
                <span className="truncate">{runningSession.title}</span>
              </button>
            )}
            {automationRuns.slice(0, 2).map((run) => (
              <button
                key={run.id}
                type="button"
                onClick={() => setActiveView("automations")}
                className="flex h-8 w-full items-center justify-between gap-2 rounded-ctl px-2 text-left text-[12.5px] text-ink-1/85 hover:bg-hover hover:text-ink-1"
              >
                <span className="truncate">&gt;_ {run.automationId}</span>
                <span className="shrink-0 text-[11px] text-ink-3">{run.status}</span>
              </button>
            ))}
            {activeTaskCount === 0 ? (
              <div className="px-2 py-1 text-[12px] text-ink-3">No active background tasks</div>
            ) : (
              <button
                type="button"
                onClick={() => setActiveView("automations")}
                className="flex h-7 items-center px-2 text-[12px] text-ink-3 hover:text-ink-1"
              >
                See all
              </button>
            )}
          </div>
        </div>

        {/* Library / Artifacts */}
        <div className="px-2 py-2.5">
          <div className="mb-1 flex items-center gap-2 px-2 text-[12px] font-medium text-ink-3">
            <span>Library</span>
            <span className="rounded-full bg-surface-3 px-1.5 py-0.5 text-[10px] leading-none text-ink-2 tabular-nums">
              {libraryItems.length}
            </span>
          </div>
          <div className="space-y-0.5">
            {libraryItems.slice(0, 4).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveView("library")}
                className="flex h-8 w-full items-center gap-2.5 rounded-ctl px-2 text-left text-[13px] text-ink-1/85 hover:bg-hover hover:text-ink-1"
              >
                <Code2 className="h-3.5 w-3.5 shrink-0 text-ink-3" strokeWidth={1.6} />
                <span className="truncate">{item.title}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </aside>
    </div>
  );
}
