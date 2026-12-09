import { ArrowLeft, ChevronRight, Code2, Search, X } from "lucide-react";
import { useMemo, useState } from "react";
import { useBabelStore } from "../store/useBabelStore";
import {
  IconBrowser,
  IconFiles,
  IconModules,
  IconNodes,
  IconReview,
  IconTerminal
} from "./BabelIcons";
import { BrowserPane } from "./BrowserPane";
import { DiffDrawer } from "./DiffDrawer";
import { ReviewDrawer } from "./ReviewDrawer";
import { ThinkingOrbit } from "./ThinkingIndicator";

export function RightSidebar() {
  const rightSidebarOpen = useBabelStore((s) => s.rightSidebarOpen);
  const rightSidebarMode = useBabelStore((s) => s.rightSidebarMode);
  const terminalPaneOpen = useBabelStore((s) => s.terminalPaneOpen);
  const workspaceGit = useBabelStore((s) => s.workspaceGit);
  const libraryItems = useBabelStore((s) => s.libraryItems);
  const nodes = useBabelStore((s) => s.nodes);
  const sessions = useBabelStore((s) => s.sessions);
  const streaming = useBabelStore((s) => s.streaming);
  const automationRuns = useBabelStore((s) => s.automationRuns);

  const setRightSidebarMode = useBabelStore((s) => s.setRightSidebarMode);
  const closeRightSidebar = useBabelStore((s) => s.closeRightSidebar);
  const toggleBrowserPane = useBabelStore((s) => s.toggleBrowserPane);
  const toggleTerminalPane = useBabelStore((s) => s.toggleTerminalPane);
  const openDiffDrawer = useBabelStore((s) => s.openDiffDrawer);
  const runDualReview = useBabelStore((s) => s.runDualReview);
  const setActiveView = useBabelStore((s) => s.setActiveView);
  const createNewSession = useBabelStore((s) => s.createNewSession);
  const selectSession = useBabelStore((s) => s.selectSession);

  const [query, setQuery] = useState("");

  const changedCount = workspaceGit?.changedFiles.length ?? 0;
  const remoteNodes = useMemo(() => nodes.filter((n) => !n.isLocal), [nodes]);
  const q = query.trim().toLowerCase();

  const filteredLibrary = useMemo(() => {
    if (!q) return libraryItems.slice(0, 6);
    return libraryItems
      .filter((item) => item.title.toLowerCase().includes(q) || item.tags.some((t) => t.toLowerCase().includes(q)))
      .slice(0, 8);
  }, [libraryItems, q]);

  const filteredNodes = useMemo(() => {
    if (!q) return remoteNodes;
    return remoteNodes.filter((n) => n.name.toLowerCase().includes(q) || n.endpoint.toLowerCase().includes(q));
  }, [remoteNodes, q]);

  const isWide = rightSidebarMode !== "menu";

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = query.trim();
    if (!raw) return;
    const looksLikeUrl = /^https?:\/\//i.test(raw) || /^[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(raw) || /^localhost:\d+/i.test(raw) || /^127\.0\.0\.1:\d+/i.test(raw);
    if (looksLikeUrl) {
      const clean = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
      toggleBrowserPane(clean);
    } else {
      toggleBrowserPane(`https://www.google.com/search?q=${encodeURIComponent(raw)}`);
    }
  };

  const quickActions = [
    {
      id: "review",
      label: "Review",
      icon: IconReview,
      onClick: () => void runDualReview()
    },
    {
      id: "files",
      label: "Open Diff & Files",
      icon: IconFiles,
      badge: changedCount > 0 ? String(changedCount) : undefined,
      onClick: () => openDiffDrawer(null)
    },
    {
      id: "terminal",
      label: "Terminal",
      icon: IconTerminal,
      active: terminalPaneOpen,
      onClick: () => toggleTerminalPane()
    },
    {
      id: "browser",
      label: "Browser",
      icon: IconBrowser,
      onClick: () => setRightSidebarMode("browser")
    },
    {
      id: "nodes",
      label: "Nodes",
      icon: IconNodes,
      badge: remoteNodes.length > 0 ? String(remoteNodes.length) : undefined,
      onClick: () => setActiveView("nodes")
    },
    {
      id: "modules",
      label: "Modules",
      icon: IconModules,
      chevron: true,
      onClick: () => setActiveView("modules")
    }
  ].filter((a) => !q || a.label.toLowerCase().includes(q));

  const runningSession = streaming.active && streaming.sessionId
    ? sessions.find((s) => s.id === streaming.sessionId) ?? null
    : null;

  return (
    <div
      className="right-rail-slot"
      data-open={rightSidebarOpen ? "true" : "false"}
      data-wide={isWide ? "true" : "false"}
      aria-hidden={!rightSidebarOpen}
    >
      <div className="right-rail-slot__inner flex">
        {rightSidebarOpen && rightSidebarMode === "browser" ? (
          <BrowserPane embedded onBackToMenu={() => setRightSidebarMode("menu")} />
        ) : rightSidebarOpen && rightSidebarMode === "diff" ? (
          <DiffDrawer embedded onBackToMenu={() => setRightSidebarMode("menu")} />
        ) : rightSidebarOpen && rightSidebarMode === "review" ? (
          <ReviewDrawer embedded onBackToMenu={() => setRightSidebarMode("menu")} />
        ) : (
          <aside className="sheet flex h-full w-full flex-col select-none">
      {/* Top Search / URL Pill Bar */}
      <div className="flex items-center gap-1.5 px-3 pt-3 pb-2">
        <form
          onSubmit={handleSearchSubmit}
          className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-full border border-strong bg-canvas/90 px-3 transition-shadow focus-within:border-accent/70 focus-within:shadow-[0_0_0_2px_oklch(0.66_0.155_255/0.2)]"
        >
          <Search className="h-3.5 w-3.5 shrink-0 text-ink-3" strokeWidth={1.7} />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search or enter a URL"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-ink-1 placeholder:text-ink-3 focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="text-ink-3 hover:text-ink-1"
              aria-label="Clear search"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </form>
        <button
          type="button"
          onClick={closeRightSidebar}
          aria-label="Close right sidebar"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Scrollable Tool Menu & Live Sections */}
      <div className="flex-1 overflow-y-auto px-2 pb-4">
        <div className="space-y-0.5 py-1">
          {quickActions.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={item.onClick}
                className="flex h-9 w-full items-center justify-between rounded-ctl px-2.5 text-[13px] text-ink-1/90 transition-colors hover:bg-hover hover:text-ink-1"
              >
                <span className="flex items-center gap-3">
                  <Icon size={16} className="text-ink-2" />
                  <span>{item.label}</span>
                </span>
                <span className="flex items-center gap-1.5">
                  {item.active && <span className="h-1.5 w-1.5 rounded-full bg-success" />}
                  {item.badge && (
                    <span className="rounded-full bg-surface-3 px-1.5 py-0.5 text-[11px] leading-none text-ink-2 tabular-nums">
                      {item.badge}
                    </span>
                  )}
                  {item.chevron && <ChevronRight className="h-3.5 w-3.5 text-ink-3" />}
                </span>
              </button>
            );
          })}
        </div>

        {/* Library / Artifacts Section */}
        <div className="mt-4 px-2.5">
          <div className="mb-1.5 flex items-center gap-2 text-[12px] font-medium text-ink-3">
            <span>Library</span>
            <span className="rounded-full bg-surface-3 px-1.5 py-0.5 text-[10px] leading-none text-ink-2 tabular-nums">
              {libraryItems.length}
            </span>
          </div>
          {filteredLibrary.length === 0 ? (
            <div className="py-1 text-[12px] text-ink-3">No saved components yet.</div>
          ) : (
            <div className="space-y-0.5">
              {filteredLibrary.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveView("library")}
                  className="flex h-8 w-full items-center gap-2.5 rounded-ctl px-1.5 text-left text-[13px] text-ink-1/85 hover:bg-hover hover:text-ink-1"
                >
                  <Code2 className="h-3.5 w-3.5 shrink-0 text-ink-3" strokeWidth={1.6} />
                  <span className="truncate">{item.title}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Connected Nodes Section */}
        <div className="mt-5 px-2.5">
          <div className="mb-1.5 flex items-center justify-between text-[12px] font-medium text-ink-3">
            <div className="flex items-center gap-2">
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
              Manage
            </button>
          </div>
          {filteredNodes.length === 0 ? (
            <button
              type="button"
              onClick={() => setActiveView("nodes")}
              className="flex h-8 w-full items-center gap-2 rounded-ctl px-1.5 text-left text-[12px] text-ink-3 hover:bg-hover hover:text-ink-1"
            >
              <IconNodes size={14} />
              <span>Pair a Linux or Windows node...</span>
            </button>
          ) : (
            <div className="space-y-0.5">
              {filteredNodes.map((node) => (
                <button
                  key={node.id}
                  type="button"
                  onClick={() => void createNewSession({ nodeId: node.id, workspaceDir: node.defaultWorkspace ?? undefined })}
                  title="Start a session on this node"
                  className="flex h-8 w-full items-center justify-between gap-2 rounded-ctl px-1.5 text-left text-[13px] text-ink-1/85 hover:bg-hover hover:text-ink-1"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        node.status === "online" ? "bg-success" : node.status === "error" ? "bg-danger" : "bg-ink-3/50"
                      }`}
                    />
                    <span className="truncate">{node.name}</span>
                  </span>
                  <span className="shrink-0 text-[11px] text-ink-3">{node.status}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Live Agents & Runs Section */}
        <div className="mt-5 px-2.5">
          <div className="mb-1.5 flex items-center gap-2 text-[12px] font-medium text-ink-3">
            <span>Agents &amp; Runs</span>
            <span className="rounded-full bg-surface-3 px-1.5 py-0.5 text-[10px] leading-none text-ink-2 tabular-nums">
              {(runningSession ? 1 : 0) + streaming.subagents.length + automationRuns.length}
            </span>
          </div>
          <div className="space-y-0.5">
            {runningSession && (
              <button
                type="button"
                onClick={() => void selectSession(runningSession.id)}
                className="flex h-8 w-full items-center gap-2 rounded-ctl px-1.5 text-left text-[13px] text-ink-1 hover:bg-hover"
              >
                <ThinkingOrbit size={13} />
                <span className="truncate">{runningSession.title}</span>
              </button>
            )}
            {streaming.subagents.map((sa) => (
              <div
                key={sa.taskId}
                className="flex h-8 items-center justify-between gap-2 rounded-ctl px-1.5 text-[12px] text-ink-2"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      sa.status === "running" ? "bg-accent" : sa.status === "done" ? "bg-success" : "bg-danger"
                    }`}
                  />
                  <span className="truncate">{sa.nodeName}</span>
                </span>
                <span className="shrink-0 text-[11px] text-ink-3">{sa.status}</span>
              </div>
            ))}
            {automationRuns.slice(0, 4).map((run) => (
              <button
                key={run.id}
                type="button"
                onClick={() => setActiveView("automations")}
                className="flex h-8 w-full items-center justify-between gap-2 rounded-ctl px-1.5 text-left text-[12px] text-ink-2 hover:bg-hover hover:text-ink-1"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      run.status === "running" ? "bg-accent" : run.status === "succeeded" ? "bg-success" : "bg-danger"
                    }`}
                  />
                  <span className="truncate">{run.automationId}</span>
                </span>
                <span className="shrink-0 text-[11px] text-ink-3">{run.status}</span>
              </button>
            ))}
            {!runningSession && streaming.subagents.length === 0 && automationRuns.length === 0 && (
              <div className="py-1 text-[12px] text-ink-3">No active background runs.</div>
            )}
          </div>
        </div>
      </div>
    </aside>
        )}
      </div>
    </div>
  );
}

/** Shared back-to-launcher button for tool views embedded inside the Right Sidebar */
export function RightSidebarBackButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title="Back to Tools sidebar"
      aria-label="Back to Tools sidebar"
      className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
    >
      <ArrowLeft className="h-3.5 w-3.5" />
    </button>
  );
}
