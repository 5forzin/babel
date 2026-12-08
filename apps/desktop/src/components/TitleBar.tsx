import { ArrowRightLeft, GitCompare, Globe, MoreHorizontal, Pencil, Scale, Terminal, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useBabelStore } from "../store/useBabelStore";

const VIEW_TITLES: Record<string, string> = {
  library: "Living Library & Playbooks",
  automations: "Automations",
  nodes: "Babel Nodes (Remote Machines)",
  modules: "Modules & Plugins"
};

export function TitleBar() {
  const activeView = useBabelStore((s) => s.activeView);
  const sessions = useBabelStore((s) => s.sessions);
  const activeSessionId = useBabelStore((s) => s.activeSessionId);
  const workspaceGit = useBabelStore((s) => s.workspaceGit);
  const browserPaneOpen = useBabelStore((s) => s.browserPaneOpen);
  const terminalPaneOpen = useBabelStore((s) => s.terminalPaneOpen);
  const diffDrawerOpen = useBabelStore((s) => s.diffDrawerOpen);

  const toggleBrowserPane = useBabelStore((s) => s.toggleBrowserPane);
  const toggleTerminalPane = useBabelStore((s) => s.toggleTerminalPane);
  const openDiffDrawer = useBabelStore((s) => s.openDiffDrawer);
  const closeDiffDrawer = useBabelStore((s) => s.closeDiffDrawer);
  const renameSession = useBabelStore((s) => s.renameSession);
  const deleteSession = useBabelStore((s) => s.deleteSession);
  const setActiveModal = useBabelStore((s) => s.setActiveModal);
  const runDualReview = useBabelStore((s) => s.runDualReview);

  const [menuOpen, setMenuOpen] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const changedCount = workspaceGit?.changedFiles.length ?? 0;

  useEffect(() => {
    if (!menuOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [menuOpen]);

  const startRename = () => {
    if (!activeSession) return;
    setTitleDraft(activeSession.title);
    setEditingTitle(true);
    setMenuOpen(false);
  };

  const commitRename = async () => {
    setEditingTitle(false);
    if (activeSession && titleDraft.trim() && titleDraft.trim() !== activeSession.title) {
      await renameSession(activeSession.id, titleDraft.trim());
    }
  };

  return (
    <header className="titlebar titlebar-drag shrink-0 select-none">
      <div className="titlebar-no-drag flex min-w-0 items-center gap-2">
        {activeView !== "chat" ? (
          <span className="px-2 text-[13px] font-medium text-ink-1">{VIEW_TITLES[activeView]}</span>
        ) : activeSession ? (
          editingTitle ? (
            <input
              type="text"
              autoFocus
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => void commitRename()}
              onKeyDown={(e) => {
                if (e.key === "Enter") void commitRename();
                if (e.key === "Escape") setEditingTitle(false);
              }}
              className="babel-input h-7 w-[260px] rounded-ctl px-2 text-[13px]"
            />
          ) : (
            <button
              type="button"
              onClick={startRename}
              title="Click to rename conversation"
              className="flex h-7 max-w-[380px] items-center rounded-ctl px-2 text-[13px] font-medium text-ink-2 hover:bg-hover hover:text-ink-1"
            >
              <span className="truncate">{activeSession.title}</span>
            </button>
          )
        ) : (
          <span className="px-2 text-[13px] font-medium text-ink-2">Babel</span>
        )}
      </div>

      {/* Right: Workspace Split-Pane Controls (Browser, Terminal, Diff, Thread menu) */}
      <div className="titlebar-no-drag flex items-center gap-1">
        <button
          type="button"
          aria-label="Toggle Embedded Browser"
          aria-pressed={browserPaneOpen}
          title="Embedded Agentic Browser"
          onClick={() => toggleBrowserPane()}
          className={`flex h-7 items-center gap-1.5 rounded-ctl px-2 text-[12px] leading-none transition-colors ${
            browserPaneOpen ? "bg-surface-2 text-ink-1 shadow-capsule" : "text-ink-2 hover:bg-hover hover:text-ink-1"
          }`}
        >
          <Globe className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
          <span>Browser</span>
        </button>

        <button
          type="button"
          aria-label="Toggle Integrated Terminal"
          aria-pressed={terminalPaneOpen}
          title="Integrated Terminal"
          onClick={toggleTerminalPane}
          className={`flex h-7 items-center gap-1.5 rounded-ctl px-2 text-[12px] leading-none transition-colors ${
            terminalPaneOpen ? "bg-surface-2 text-ink-1 shadow-capsule" : "text-ink-2 hover:bg-hover hover:text-ink-1"
          }`}
        >
          <Terminal className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
          <span>Terminal</span>
        </button>

        {changedCount > 0 && (
          <button
            type="button"
            aria-label="Review Git Diff"
            onClick={() => (diffDrawerOpen ? closeDiffDrawer() : openDiffDrawer(null))}
            className={`flex h-7 items-center gap-1.5 rounded-ctl px-2 text-[12px] leading-none transition-colors ${
              diffDrawerOpen ? "bg-surface-2 text-ink-1 shadow-capsule" : "text-ink-2 hover:bg-hover hover:text-ink-1"
            }`}
          >
            <GitCompare className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
            <span className="text-[11px] tabular-nums">{changedCount}</span>
          </button>
        )}

        {activeView === "chat" && activeSession && (
          <div ref={menuRef} className="relative">
            <button
              type="button"
              aria-label="Thread actions"
              onClick={() => setMenuOpen((v) => !v)}
              className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
            {menuOpen && (
              <div className="anim-modal-in absolute right-0 top-9 z-40 w-48 rounded-card bg-surface-3 p-1 shadow-overlay">
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    void runDualReview();
                  }}
                  className="flex h-8 w-full items-center gap-2 rounded-ctl px-2 text-[13px] text-ink-1 hover:bg-hover"
                >
                  <Scale className="h-4 w-4 text-ink-2" />
                  <span>Dual Review</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setActiveModal("handoff");
                  }}
                  className="flex h-8 w-full items-center gap-2 rounded-ctl px-2 text-[13px] text-ink-1 hover:bg-hover"
                >
                  <ArrowRightLeft className="h-4 w-4 text-ink-2" />
                  <span>Model Handoff</span>
                </button>
                <button type="button" onClick={startRename} className="flex h-8 w-full items-center gap-2 rounded-ctl px-2 text-[13px] text-ink-1 hover:bg-hover">
                  <Pencil className="h-4 w-4 text-ink-2" />
                  <span>Rename</span>
                </button>
                <div className="my-1 h-px bg-hairline" />
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    void deleteSession(activeSession.id);
                  }}
                  className="flex h-8 w-full items-center gap-2 rounded-ctl px-2 text-[13px] text-danger hover:bg-hover"
                >
                  <Trash2 className="h-4 w-4" />
                  <span>Delete chat</span>
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </header>
  );
}
