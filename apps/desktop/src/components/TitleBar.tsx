import { ArrowRightLeft, FoldVertical, MoreVertical, Pencil, Redo2, Scale, Trash2, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { checkpointActionEnabled, checkpointActionTitle } from "../lib/checkpoints";
import { useBabelStore } from "../store/useBabelStore";
import { IconArchive, IconArchiveRestore, IconOverview, IconPlus, IconSidebarLeft, IconSidebarRight } from "./BabelIcons";
import { BabelLogo } from "./BabelLogo";

const VIEW_TITLES: Record<string, string> = {
  library: "Living Library & Playbooks",
  automations: "Automations",
  nodes: "Babel Nodes",
  modules: "Modules & Plugins"
};

export function TitleBar() {
  const activeView = useBabelStore((s) => s.activeView);
  const sidebarOpen = useBabelStore((s) => s.sidebarOpen);
  const sessions = useBabelStore((s) => s.sessions);
  const activeSessionId = useBabelStore((s) => s.activeSessionId);
  const rightSidebarOpen = useBabelStore((s) => s.rightSidebarOpen);
  const overviewOpen = useBabelStore((s) => s.overviewOpen);
  const streaming = useBabelStore((s) => s.streaming);
  const remoteRunningSessionIds = useBabelStore((s) => s.remoteRunningSessionIds);
  const checkpoints = useBabelStore((s) => s.checkpoints);

  const toggleSidebar = useBabelStore((s) => s.toggleSidebar);
  const createNewSession = useBabelStore((s) => s.createNewSession);
  const toggleRightSidebar = useBabelStore((s) => s.toggleRightSidebar);
  const toggleOverview = useBabelStore((s) => s.toggleOverview);
  const renameSession = useBabelStore((s) => s.renameSession);
  const archiveSession = useBabelStore((s) => s.archiveSession);
  const unarchiveSession = useBabelStore((s) => s.unarchiveSession);
  const deleteSession = useBabelStore((s) => s.deleteSession);
  const setActiveModal = useBabelStore((s) => s.setActiveModal);
  const runDualReview = useBabelStore((s) => s.runDualReview);
  const compactActiveSession = useBabelStore((s) => s.compactActiveSession);
  const refreshCheckpoints = useBabelStore((s) => s.refreshCheckpoints);
  const undoActiveSession = useBabelStore((s) => s.undoActiveSession);
  const redoActiveSession = useBabelStore((s) => s.redoActiveSession);

  const [menuOpen, setMenuOpen] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  // A turn of the conversation may have been started by this window or by another client.
  const turnRunning =
    activeSession !== null &&
    ((streaming.active && streaming.sessionId === activeSession.id) || remoteRunningSessionIds.includes(activeSession.id));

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
      <div className="titlebar-no-drag flex min-w-0 items-center gap-1.5">
        {!sidebarOpen && (
          <div className="flex shrink-0 items-center gap-1 pr-1">
            <button
              type="button"
              title="New Conversation"
              aria-label="Babel Home"
              onClick={() => void createNewSession()}
              className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-1 hover:bg-hover"
            >
              <BabelLogo size={18} />
            </button>
            <button
              type="button"
              aria-label="Open sidebar"
              title="Open sidebar (Ctrl+B)"
              onClick={toggleSidebar}
              className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-2 transition-colors hover:bg-hover hover:text-ink-1"
            >
              <IconSidebarLeft size={16} />
            </button>
            <button
              type="button"
              aria-label="New Conversation"
              title="New Conversation (Ctrl+N)"
              onClick={() => void createNewSession()}
              className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-2 transition-colors hover:bg-hover hover:text-ink-1"
            >
              <IconPlus size={15} />
            </button>
            <span className="mx-1 h-4 w-px bg-hairline" aria-hidden="true" />
          </div>
        )}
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
          <span className="px-2 text-[13px] font-medium text-ink-2" />
        )}
      </div>

      {/* Right: Thread menu · Overview card button · Right Sidebar toggle */}
      <div className="titlebar-no-drag flex items-center gap-1">
        {activeView === "chat" && activeSession && (
          <div ref={menuRef} className="relative">
            <button
              type="button"
              aria-label="Conversation actions"
              onClick={() => {
                // The folder may have become a git repository, or stopped being one, since the daemon was asked.
                if (!menuOpen) void refreshCheckpoints();
                setMenuOpen((v) => !v);
              }}
              className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-2 hover:bg-hover hover:text-ink-1"
            >
              <MoreVertical className="h-4 w-4" strokeWidth={1.6} />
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
                <button
                  type="button"
                  disabled={streaming.active && streaming.sessionId === activeSession.id}
                  title="Replace the conversation sent to the model by a summary"
                  onClick={() => {
                    setMenuOpen(false);
                    void compactActiveSession();
                  }}
                  className="flex h-8 w-full items-center gap-2 rounded-ctl px-2 text-[13px] text-ink-1 hover:bg-hover disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent"
                >
                  <FoldVertical className="h-4 w-4 text-ink-2" />
                  <span>Compact Context</span>
                </button>
                <button
                  type="button"
                  disabled={!checkpointActionEnabled("undo", checkpoints, activeSession.id, turnRunning)}
                  title={checkpointActionTitle("undo", checkpoints, activeSession.id, turnRunning)}
                  onClick={() => {
                    setMenuOpen(false);
                    void undoActiveSession();
                  }}
                  className="flex h-8 w-full items-center gap-2 rounded-ctl px-2 text-[13px] text-ink-1 hover:bg-hover disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent"
                >
                  <Undo2 className="h-4 w-4 text-ink-2" />
                  <span>Undo Changes</span>
                </button>
                <button
                  type="button"
                  disabled={!checkpointActionEnabled("redo", checkpoints, activeSession.id, turnRunning)}
                  title={checkpointActionTitle("redo", checkpoints, activeSession.id, turnRunning)}
                  onClick={() => {
                    setMenuOpen(false);
                    void redoActiveSession();
                  }}
                  className="flex h-8 w-full items-center gap-2 rounded-ctl px-2 text-[13px] text-ink-1 hover:bg-hover disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent"
                >
                  <Redo2 className="h-4 w-4 text-ink-2" />
                  <span>Redo Changes</span>
                </button>
                <button
                  type="button"
                  onClick={startRename}
                  className="flex h-8 w-full items-center gap-2 rounded-ctl px-2 text-[13px] text-ink-1 hover:bg-hover"
                >
                  <Pencil className="h-4 w-4 text-ink-2" />
                  <span>Rename</span>
                </button>
                <div className="my-1 h-px bg-hairline" />
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    if (activeSession.archivedAt) void unarchiveSession(activeSession.id);
                    else void archiveSession(activeSession.id);
                  }}
                  className="flex h-8 w-full items-center gap-2 rounded-ctl px-2 text-[13px] text-ink-1 hover:bg-hover"
                >
                  {activeSession.archivedAt ? (
                    <IconArchiveRestore size={15} className="text-ink-2" />
                  ) : (
                    <IconArchive size={15} className="text-ink-2" />
                  )}
                  <span>{activeSession.archivedAt ? "Unarchive" : "Archive"}</span>
                </button>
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

        <button
          type="button"
          data-overview-trigger="true"
          aria-label="Toggle Overview"
          aria-pressed={overviewOpen}
          title="Workspace Overview"
          onClick={toggleOverview}
          className={`relative flex h-7 w-7 items-center justify-center rounded-full transition-colors ${
            overviewOpen ? "bg-surface-2 text-ink-1 shadow-capsule" : "text-ink-2 hover:bg-hover hover:text-ink-1"
          }`}
        >
          <IconOverview size={16} />
          {streaming.active && (
            <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-accent" />
          )}
        </button>

        <button
          type="button"
          aria-label="Toggle Right Sidebar"
          aria-pressed={rightSidebarOpen}
          title="Toggle Right Sidebar (Browser, Terminal, Review, Tools)"
          onClick={() => toggleRightSidebar()}
          className={`flex h-7 w-7 items-center justify-center rounded-ctl transition-colors ${
            rightSidebarOpen ? "bg-surface-2 text-ink-1 shadow-capsule" : "text-ink-2 hover:bg-hover hover:text-ink-1"
          }`}
        >
          <IconSidebarRight size={16} />
        </button>
      </div>
    </header>
  );
}
