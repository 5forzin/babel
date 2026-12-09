import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronRight,
  Copy,
  FolderPlus,
  GitFork,
  MessageSquareDot,
  MoreVertical,
  Pencil,
  Pin,
  PinOff,
  Search,
  Settings2,
  Trash2,
  X
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatRelativeTime, type ProjectRecord, type SessionRecord } from "../lib/api";
import { useBabelStore, type PrimaryView } from "../store/useBabelStore";
import {
  IconAutomations,
  IconFilter,
  IconFolder,
  IconLibrary,
  IconModules,
  IconNodes,
  IconPlus,
  IconSettings,
  IconSidebarLeft
} from "./BabelIcons";
import { BabelLogo } from "./BabelLogo";
import { ThinkingOrbit } from "./ThinkingIndicator";

interface ContextMenuState {
  sessionId: string;
  anchorX: number;
  anchorY: number;
}

export function Sidebar() {
  const profile = useBabelStore((s) => s.profile);
  const cloud = useBabelStore((s) => s.cloud);
  const activeView = useBabelStore((s) => s.activeView);
  const sessions = useBabelStore((s) => s.sessions);
  const projects = useBabelStore((s) => s.projects);
  const selectedProjectFilter = useBabelStore((s) => s.selectedProjectFilter);
  const showArchivedSessions = useBabelStore((s) => s.showArchivedSessions);
  const nodes = useBabelStore((s) => s.nodes);
  const modules = useBabelStore((s) => s.modules);
  const activeSessionId = useBabelStore((s) => s.activeSessionId);
  const streamingSessionId = useBabelStore((s) => (s.streaming.active ? s.streaming.sessionId : null));
  const workspaceDir = useBabelStore((s) => s.workspaceDir);
  const navHistory = useBabelStore((s) => s.navHistory);
  const navIndex = useBabelStore((s) => s.navIndex);

  const setActiveView = useBabelStore((s) => s.setActiveView);
  const toggleSidebar = useBabelStore((s) => s.toggleSidebar);
  const createNewSession = useBabelStore((s) => s.createNewSession);
  const selectSession = useBabelStore((s) => s.selectSession);
  const renameSession = useBabelStore((s) => s.renameSession);
  const archiveSession = useBabelStore((s) => s.archiveSession);
  const unarchiveSession = useBabelStore((s) => s.unarchiveSession);
  const togglePinSession = useBabelStore((s) => s.togglePinSession);
  const toggleUnreadSession = useBabelStore((s) => s.toggleUnreadSession);
  const forkSession = useBabelStore((s) => s.forkSession);
  const moveSessionToProject = useBabelStore((s) => s.moveSessionToProject);
  const copySessionTranscript = useBabelStore((s) => s.copySessionTranscript);
  const deleteSession = useBabelStore((s) => s.deleteSession);
  const setSelectedProjectFilter = useBabelStore((s) => s.setSelectedProjectFilter);
  const setShowArchivedSessions = useBabelStore((s) => s.setShowArchivedSessions);
  const saveProject = useBabelStore((s) => s.saveProject);
  const openProjectSettings = useBabelStore((s) => s.openProjectSettings);
  const goBack = useBabelStore((s) => s.goBack);
  const goForward = useBabelStore((s) => s.goForward);
  const openSettings = useBabelStore((s) => s.openSettings);
  const showToast = useBabelStore((s) => s.showToast);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [addingProjectForSession, setAddingProjectForSession] = useState<string | null | undefined>(undefined);
  const [projectPathDraft, setProjectPathDraft] = useState("");

  // Inline rename state
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  // Floating 3-dots context menu state
  const [menuState, setMenuState] = useState<ContextMenuState | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const [subMenu, setSubMenu] = useState<null | { kind: "project" | "copy"; top: number }>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const subMenuRef = useRef<HTMLDivElement>(null);

  // Filter & Projects popover state
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterPos, setFilterPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const filterBtnRef = useRef<HTMLButtonElement>(null);
  const filterPopRef = useRef<HTMLDivElement>(null);

  const searchRef = useRef<HTMLInputElement>(null);

  const projectMap = useMemo(() => {
    const m = new Map<string, ProjectRecord>();
    for (const p of projects) m.set(p.id, p);
    return m;
  }, [projects]);

  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
  }, [searchOpen]);

  const closeMenu = useCallback(() => {
    setMenuState(null);
    setSubMenu(null);
  }, []);

  // Clamp floating context menu within viewport bounds once rendered
  useLayoutEffect(() => {
    if (!menuState || !menuRef.current) return;
    const el = menuRef.current;
    const width = el.offsetWidth || 228;
    const height = el.offsetHeight || 290;
    const pad = 10;
    const left = Math.max(pad, Math.min(menuState.anchorX, window.innerWidth - width - pad));
    let top = menuState.anchorY;
    if (top + height > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - height - pad);
    }
    setMenuPos({ left, top });
  }, [menuState]);

  // Dismiss context menu on outside click or Escape
  useEffect(() => {
    if (!menuState) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target) || subMenuRef.current?.contains(target)) return;
      closeMenu();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeMenu();
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", closeMenu);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", closeMenu);
    };
  }, [menuState, closeMenu]);

  // Position & dismiss Filter popover
  useLayoutEffect(() => {
    if (!filterOpen || !filterBtnRef.current) return;
    const rect = filterBtnRef.current.getBoundingClientRect();
    const popWidth = 248;
    const pad = 10;
    const left = Math.max(pad, Math.min(rect.left - popWidth + rect.width + 20, window.innerWidth - popWidth - pad));
    const top = Math.min(rect.bottom + 6, window.innerHeight - 320);
    setFilterPos({ left, top });
  }, [filterOpen]);

  useEffect(() => {
    if (!filterOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (filterPopRef.current?.contains(target) || filterBtnRef.current?.contains(target)) return;
      setFilterOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFilterOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [filterOpen]);

  const activeCount = useMemo(() => sessions.filter((s) => !s.archivedAt).length, [sessions]);
  const archivedCount = useMemo(() => sessions.filter((s) => Boolean(s.archivedAt)).length, [sessions]);

  const scopedSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sessions.filter((s) => {
      const isArchived = Boolean(s.archivedAt);
      if (showArchivedSessions ? !isArchived : isArchived) return false;
      if (selectedProjectFilter === "none" && s.projectId !== null) return false;
      if (selectedProjectFilter && selectedProjectFilter !== "none" && s.projectId !== selectedProjectFilter) {
        return false;
      }
      if (!q) return true;
      const projName = s.projectId ? (projectMap.get(s.projectId)?.name ?? "") : "";
      return s.title.toLowerCase().includes(q) || projName.toLowerCase().includes(q);
    });
  }, [sessions, showArchivedSessions, selectedProjectFilter, searchQuery, projectMap]);

  const runningSessions = useMemo(
    () => (showArchivedSessions ? [] : scopedSessions.filter((s) => s.id === streamingSessionId)),
    [scopedSessions, streamingSessionId, showArchivedSessions]
  );
  const pinnedSessions = useMemo(
    () => (showArchivedSessions ? [] : scopedSessions.filter((s) => s.pinned && s.id !== streamingSessionId)),
    [scopedSessions, streamingSessionId, showArchivedSessions]
  );
  const idleSessions = useMemo(
    () =>
      showArchivedSessions
        ? scopedSessions
        : scopedSessions.filter((s) => !s.pinned && s.id !== streamingSessionId),
    [scopedSessions, streamingSessionId, showArchivedSessions]
  );

  const onlineRemoteNodes = nodes.filter((n) => !n.isLocal && n.status === "online").length;
  const enabledModulesCount = modules.filter((m) => m.enabled).length;

  const navItems: Array<{ id: PrimaryView; label: string; icon: typeof IconLibrary; badge?: string }> = [
    { id: "automations", label: "Automations", icon: IconAutomations },
    { id: "library", label: "Library", icon: IconLibrary },
    { id: "nodes", label: "Nodes", icon: IconNodes, badge: onlineRemoteNodes > 0 ? String(onlineRemoteNodes) : undefined },
    { id: "modules", label: "Modules", icon: IconModules, badge: enabledModulesCount > 0 ? String(enabledModulesCount) : undefined }
  ];

  const handleAddProject = async (assignSessionId: string | null = null) => {
    setFilterOpen(false);
    closeMenu();
    if (window.babelDesktop?.pickFolder) {
      const picked = await window.babelDesktop.pickFolder();
      if (!picked) return;
      const proj = await saveProject({ rootDir: picked });
      if (assignSessionId) await moveSessionToProject(assignSessionId, proj.id);
      else setSelectedProjectFilter(proj.id);
      return;
    }
    setProjectPathDraft(workspaceDir || "");
    setAddingProjectForSession(assignSessionId);
  };

  const commitAddProjectDraft = async () => {
    const dir = projectPathDraft.trim();
    const targetSession = addingProjectForSession;
    setAddingProjectForSession(undefined);
    if (!dir) return;
    const proj = await saveProject({ rootDir: dir });
    if (targetSession) await moveSessionToProject(targetSession, proj.id);
    else setSelectedProjectFilter(proj.id);
  };

  const openMenuForSession = (sessionId: string, anchorX: number, anchorY: number) => {
    setSubMenu(null);
    setMenuPos({ left: anchorX, top: anchorY });
    setMenuState({ sessionId, anchorX, anchorY });
  };

  const startRename = (session: SessionRecord) => {
    closeMenu();
    setRenamingId(session.id);
    setRenameDraft(session.title);
  };

  const commitRename = async () => {
    const id = renamingId;
    const nextTitle = renameDraft.trim();
    setRenamingId(null);
    if (!id || !nextTitle) return;
    const current = sessions.find((s) => s.id === id);
    if (current && current.title !== nextTitle) {
      await renameSession(id, nextTitle);
    }
  };

  const copyText = async (text: string, message: string) => {
    closeMenu();
    try {
      await navigator.clipboard?.writeText(text);
      showToast(message);
    } catch {
      showToast("Clipboard unavailable");
    }
  };

  const renderSessionRow = (session: SessionRecord, isRunning: boolean) => {
    const active = activeView === "chat" && session.id === activeSessionId;
    const menuOpenForRow = menuState?.sessionId === session.id;
    const matchedProject = session.projectId ? projectMap.get(session.projectId) ?? null : null;
    const remoteNode =
      session.nodeId && session.nodeId !== "local" ? nodes.find((n) => n.id === session.nodeId) : null;
    const isRenaming = renamingId === session.id;
    const isArchived = Boolean(session.archivedAt);

    return (
      <div
        key={session.id}
        data-active={active ? "true" : "false"}
        data-menu-open={menuOpenForRow ? "true" : "false"}
        onContextMenu={(e) => {
          e.preventDefault();
          openMenuForSession(session.id, e.clientX + 4, e.clientY + 4);
        }}
        className={`session-card group ${isRunning ? "session-card--running" : ""} ${
          menuOpenForRow ? "bg-hover text-ink-1" : ""
        }`}
      >
        {isRenaming ? (
          <div className="flex min-w-0 flex-1 flex-col px-2.5 py-1.5">
            <input
              type="text"
              autoFocus
              value={renameDraft}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setRenameDraft(e.target.value)}
              onBlur={() => void commitRename()}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void commitRename();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setRenamingId(null);
                }
              }}
              aria-label="Rename conversation"
              className="h-7 w-full rounded-[6px] border border-strong bg-canvas px-2 text-[13px] text-ink-1 focus:border-accent focus:outline-none"
            />
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={() => void selectSession(session.id)}
              className="flex min-w-0 flex-1 flex-col px-2.5 py-2 text-left"
            >
              <div className="flex w-full items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  {isRunning && <ThinkingOrbit size={13} />}
                  {!isRunning && session.unread && (
                    <span
                      title="Unread"
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent shadow-[0_0_6px_var(--accent-primary)]"
                    />
                  )}
                  <span
                    className={`truncate text-[13px] leading-[18px] ${
                      active || session.unread
                        ? "font-medium text-ink-1"
                        : "font-normal text-ink-1/85 group-hover:text-ink-1"
                    }`}
                  >
                    {session.title}
                  </span>
                </div>
                <span
                  className={`shrink-0 text-[11px] text-ink-3 tabular-nums transition-opacity ${
                    menuOpenForRow ? "opacity-0" : "group-hover:opacity-0"
                  }`}
                >
                  {formatRelativeTime(session.updatedAt)}
                </span>
              </div>
              {(matchedProject || remoteNode) && (
                <div className="mt-1 flex items-center gap-1.5 text-[11px] text-ink-3">
                  {matchedProject && (
                    <>
                      <IconFolder size={12} className="shrink-0 opacity-75" />
                      <span className="truncate">{matchedProject.name}</span>
                    </>
                  )}
                  {remoteNode && (
                    <span className="ml-auto shrink-0 rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-accent">
                      {remoteNode.name}
                    </span>
                  )}
                </div>
              )}
            </button>

            {/* Hover action strip: soft gradient fade + Archive/Unarchive + 3-dots menu (never direct delete) */}
            <div
              className={`pointer-events-none absolute right-1 top-1.5 flex items-center gap-0.5 rounded-r-[7px] pl-6 pr-0.5 transition-opacity ${
                menuOpenForRow
                  ? "pointer-events-auto opacity-100"
                  : "opacity-0 group-hover:pointer-events-auto group-hover:opacity-100"
              }`}
              style={{
                background: active
                  ? "linear-gradient(90deg, transparent 0%, var(--bg-surface-2) 38%, var(--bg-surface-2) 100%)"
                  : "linear-gradient(90deg, transparent 0%, var(--bg-hover) 38%, var(--bg-hover) 100%)"
              }}
            >
              <button
                type="button"
                title={isArchived ? "Unarchive" : "Archive (Ctrl+Alt+A)"}
                aria-label={isArchived ? `Unarchive ${session.title}` : `Archive ${session.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  if (isArchived) void unarchiveSession(session.id);
                  else void archiveSession(session.id);
                }}
                className="flex h-6 w-6 items-center justify-center rounded-tiny text-ink-2 transition-colors hover:bg-active hover:text-ink-1"
              >
                {isArchived ? (
                  <ArchiveRestore className="h-3.5 w-3.5" strokeWidth={1.7} />
                ) : (
                  <Archive className="h-3.5 w-3.5" strokeWidth={1.7} />
                )}
              </button>
              <button
                type="button"
                title="More actions"
                aria-label={`More actions for ${session.title}`}
                aria-haspopup="menu"
                aria-expanded={menuOpenForRow}
                onClick={(e) => {
                  e.stopPropagation();
                  if (menuOpenForRow) {
                    closeMenu();
                    return;
                  }
                  const rect = e.currentTarget.getBoundingClientRect();
                  openMenuForSession(session.id, rect.right - 14, rect.bottom + 6);
                }}
                className={`flex h-6 w-6 items-center justify-center rounded-tiny transition-colors ${
                  menuOpenForRow ? "bg-active text-ink-1" : "text-ink-2 hover:bg-active hover:text-ink-1"
                }`}
              >
                <MoreVertical className="h-3.5 w-3.5" strokeWidth={1.7} />
              </button>
            </div>
          </>
        )}
      </div>
    );
  };

  const menuSession = menuState ? sessions.find((s) => s.id === menuState.sessionId) ?? null : null;
  const activeFilterProject =
    selectedProjectFilter && selectedProjectFilter !== "none" ? projectMap.get(selectedProjectFilter) ?? null : null;
  const hasActiveFilter = showArchivedSessions || selectedProjectFilter !== null;

  const subMenuLeft = useMemo(() => {
    if (!menuRef.current) return menuPos.left + 232;
    const rect = menuRef.current.getBoundingClientRect();
    const subWidth = 216;
    if (rect.right + 6 + subWidth <= window.innerWidth - 10) return rect.right + 4;
    return Math.max(10, rect.left - subWidth - 4);
  }, [menuPos, subMenu]);

  return (
    <aside className="flex flex-col select-none">
      {/* Top chrome row: Logo mark ONLY (pure white, no text) + rail/history/search icons */}
      <header className="titlebar-drag flex h-11 shrink-0 items-center justify-between px-3">
        <div className="titlebar-no-drag flex items-center gap-1">
          <button
            type="button"
            title="New Conversation"
            aria-label="Babel Home"
            onClick={() => void createNewSession()}
            className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-1 hover:bg-hover"
          >
            <BabelLogo size={19} />
          </button>

          <button
            type="button"
            aria-label="Hide sidebar"
            title="Toggle sidebar (Ctrl+B)"
            onClick={toggleSidebar}
            className="ml-1 flex h-7 w-7 items-center justify-center rounded-ctl text-ink-2 hover:bg-hover hover:text-ink-1"
          >
            <IconSidebarLeft size={16} />
          </button>

          <button
            type="button"
            aria-label="Back"
            disabled={navIndex <= 0}
            onClick={() => void goBack()}
            className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-2 hover:bg-hover hover:text-ink-1 disabled:opacity-30"
          >
            <ArrowLeft className="h-4 w-4" strokeWidth={1.6} />
          </button>

          <button
            type="button"
            aria-label="Forward"
            disabled={navIndex >= navHistory.length - 1}
            onClick={() => void goForward()}
            className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-2 hover:bg-hover hover:text-ink-1 disabled:opacity-30"
          >
            <ArrowRight className="h-4 w-4" strokeWidth={1.6} />
          </button>

          <button
            type="button"
            aria-label="Search conversations"
            onClick={() => setSearchOpen((v) => !v)}
            className={`flex h-7 w-7 items-center justify-center rounded-ctl ${
              searchOpen ? "bg-active text-ink-1" : "text-ink-2 hover:bg-hover hover:text-ink-1"
            }`}
          >
            <Search className="h-4 w-4" strokeWidth={1.6} />
          </button>
        </div>
      </header>

      {/* Primary New Conversation pill button */}
      <div className="px-3 pt-1">
        <button
          type="button"
          onClick={() => void createNewSession()}
          className="group flex h-9 w-full items-center justify-between rounded-[10px] border border-strong bg-surface-2/65 px-3 text-[13px] font-medium text-ink-1 transition-colors hover:bg-surface-2"
        >
          <span className="flex items-center gap-2.5">
            <IconPlus size={15} className="text-ink-2" />
            <span>New Conversation</span>
          </span>
          <kbd className="text-[11px] text-ink-3 opacity-0 transition-opacity group-hover:opacity-100">Ctrl N</kbd>
        </button>
      </div>

      {/* Primary Navigation with Bespoke Babel Icons */}
      <nav aria-label="Primary navigation" className="mt-2.5 space-y-0.5 px-3">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = activeView === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveView(item.id)}
              className={`flex h-8.5 w-full items-center justify-between rounded-ctl px-2.5 text-[13px] font-medium transition-colors ${
                active ? "bg-surface-2 text-ink-1 shadow-capsule" : "text-ink-1/80 hover:bg-hover hover:text-ink-1"
              }`}
            >
              <span className="flex items-center gap-3">
                <Icon size={16} className={active ? "text-ink-1" : "text-ink-2"} />
                <span>{item.label}</span>
              </span>
              {item.badge && (
                <span className="rounded-full bg-surface-3 px-1.5 py-0.5 text-[10px] leading-none text-ink-2 tabular-nums">
                  {item.badge}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {searchOpen && (
        <div className="mt-3 px-3">
          <div className="flex h-8 items-center gap-2 rounded-ctl border border-hairline bg-surface-2 px-2.5">
            <Search className="h-3.5 w-3.5 text-ink-3" />
            <input
              ref={searchRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter conversations..."
              className="min-w-0 flex-1 bg-transparent text-[12px] text-ink-1 placeholder:text-ink-3 focus:outline-none"
            />
            {searchQuery && (
              <button type="button" onClick={() => setSearchQuery("")} className="text-ink-3 hover:text-ink-1">
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Inline Add Project path bar (fallback in browser preview when native Electron dialog isn't present) */}
      {addingProjectForSession !== undefined && (
        <div className="mt-3 px-3">
          <div className="rounded-[10px] border border-strong bg-surface-2 p-2">
            <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-ink-2">
              <span>Add Project folder path</span>
              <button
                type="button"
                onClick={() => setAddingProjectForSession(undefined)}
                className="text-ink-3 hover:text-ink-1"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
            <input
              type="text"
              autoFocus
              value={projectPathDraft}
              onChange={(e) => setProjectPathDraft(e.target.value)}
              placeholder="C:\Users\...\project"
              onKeyDown={(e) => {
                if (e.key === "Enter") void commitAddProjectDraft();
                if (e.key === "Escape") setAddingProjectForSession(undefined);
              }}
              className="babel-input h-7.5 w-full px-2 text-[12px]"
            />
            <div className="mt-1.5 flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setAddingProjectForSession(undefined)}
                className="rounded px-2 py-0.5 text-[11px] text-ink-3 hover:text-ink-1"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void commitAddProjectDraft()}
                className="rounded bg-cta-bg px-2.5 py-0.5 text-[11px] font-medium text-cta-fg"
              >
                Add
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Conversations List: Running + Pinned + Idle (or Archived) */}
      <div className="mt-5 flex-1 overflow-y-auto px-3 pb-3">
        {runningSessions.length > 0 && (
          <div className="mb-4">
            <div className="flex items-center justify-between px-1.5 pb-1.5">
              <span className="text-[12px] font-medium text-accent">Running</span>
              <span className="text-[11px] text-ink-3 tabular-nums">{runningSessions.length}</span>
            </div>
            <div className="space-y-1">{runningSessions.map((s) => renderSessionRow(s, true))}</div>
          </div>
        )}

        {pinnedSessions.length > 0 && (
          <div className="mb-4">
            <div className="flex items-center justify-between px-1.5 pb-1.5">
              <span className="flex items-center gap-1.5 text-[12px] font-medium text-ink-3">
                <Pin className="h-3 w-3" strokeWidth={1.7} />
                <span>Pinned</span>
              </span>
              <span className="text-[11px] text-ink-3 tabular-nums">{pinnedSessions.length}</span>
            </div>
            <div className="space-y-0.5">{pinnedSessions.map((s) => renderSessionRow(s, false))}</div>
          </div>
        )}

        <div className="flex items-center justify-between px-1.5 pb-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="text-[12px] font-medium text-ink-3">
              {showArchivedSessions ? "Archived" : "Idle"}
            </span>
            {hasActiveFilter && (
              <button
                type="button"
                title="Clear filter"
                onClick={() => {
                  setShowArchivedSessions(false);
                  setSelectedProjectFilter(null);
                }}
                className="inline-flex max-w-[130px] items-center gap-1 rounded-full bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-ink-2 hover:bg-surface-3 hover:text-ink-1"
              >
                <span className="truncate">
                  {activeFilterProject
                    ? activeFilterProject.name
                    : selectedProjectFilter === "none"
                      ? "No Project"
                      : "Archived"}
                </span>
                <X className="h-2.5 w-2.5 shrink-0" />
              </button>
            )}
          </div>
          <button
            ref={filterBtnRef}
            type="button"
            title="Filter by Project or Archived"
            aria-label="Filter conversations and projects"
            aria-haspopup="menu"
            aria-expanded={filterOpen}
            onClick={() => setFilterOpen((v) => !v)}
            className={`relative flex h-6 w-6 items-center justify-center rounded-tiny transition-colors ${
              filterOpen || hasActiveFilter
                ? "bg-surface-2 text-ink-1"
                : "text-ink-3 hover:bg-hover hover:text-ink-1"
            }`}
          >
            <IconFilter size={14} />
            {hasActiveFilter && (
              <span className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-accent" />
            )}
          </button>
        </div>

        {idleSessions.length === 0 && runningSessions.length === 0 && pinnedSessions.length === 0 ? (
          <div className="px-1.5 pt-1 text-[12px] text-ink-3">
            {showArchivedSessions
              ? "No archived conversations."
              : selectedProjectFilter
                ? "No conversations in this project yet."
                : "Your conversations will appear here."}
          </div>
        ) : (
          <div className="space-y-0.5">{idleSessions.map((s) => renderSessionRow(s, false))}</div>
        )}
      </div>

      {/* Minimal Bottom Footer */}
      <div className="flex items-center justify-between gap-1 px-3 py-2.5">
        <button
          type="button"
          onClick={() => openSettings("general")}
          className="flex h-9 flex-1 items-center gap-3 rounded-ctl px-2 text-[13px] font-medium text-ink-1/90 hover:bg-hover hover:text-ink-1"
        >
          <IconSettings size={16} className="text-ink-2" />
          <span>Settings</span>
        </button>

        <button
          type="button"
          title={cloud?.signedIn ? `${cloud.account?.name} (${cloud.account?.plan.toUpperCase()})` : "Babel Account & Plans"}
          onClick={() => openSettings("account")}
          className="flex h-7 items-center gap-1.5 rounded-full bg-surface-2 px-2 text-[11px] font-medium text-ink-2 shadow-capsule hover:bg-surface-3 hover:text-ink-1"
        >
          <span>{(cloud?.account?.name || profile?.name || "A").slice(0, 2).toUpperCase()}</span>
          {cloud?.signedIn && cloud.account && cloud.account.plan !== "free" && (
            <span className="text-[9px] font-semibold uppercase text-accent">{cloud.account.plan}</span>
          )}
        </button>
      </div>

      {/* Floating Filter & Projects Popover (Portal) */}
      {filterOpen &&
        createPortal(
          <div
            ref={filterPopRef}
            role="menu"
            aria-label="Filter conversations and projects"
            style={{ position: "fixed", left: filterPos.left, top: filterPos.top, zIndex: 90 }}
            className="anim-pop-in w-[248px] rounded-[12px] border border-strong bg-surface-2 p-2 shadow-overlay select-none"
          >
            {/* Active vs Archived segmented switcher */}
            <div className="grid grid-cols-2 gap-1 rounded-[8px] border border-hairline bg-canvas/80 p-0.5">
              <button
                type="button"
                onClick={() => setShowArchivedSessions(false)}
                className={`flex h-7 items-center justify-center gap-1.5 rounded-[6px] text-[12px] font-medium transition-colors ${
                  !showArchivedSessions ? "bg-surface-3 text-ink-1 shadow-capsule" : "text-ink-3 hover:text-ink-1"
                }`}
              >
                <span>Active</span>
                <span className="text-[10.5px] opacity-70 tabular-nums">{activeCount}</span>
              </button>
              <button
                type="button"
                onClick={() => setShowArchivedSessions(true)}
                className={`flex h-7 items-center justify-center gap-1.5 rounded-[6px] text-[12px] font-medium transition-colors ${
                  showArchivedSessions ? "bg-surface-3 text-ink-1 shadow-capsule" : "text-ink-3 hover:text-ink-1"
                }`}
              >
                <span>Archived</span>
                <span className="text-[10.5px] opacity-70 tabular-nums">{archivedCount}</span>
              </button>
            </div>

            <div className="mt-2.5 px-1.5 pb-1 text-[11px] font-medium text-ink-3">Projects</div>

            <div className="max-h-[220px] space-y-0.5 overflow-y-auto">
              <button
                type="button"
                onClick={() => {
                  setSelectedProjectFilter(null);
                  setFilterOpen(false);
                }}
                className={`flex h-8 w-full items-center justify-between rounded-[7px] px-2 text-[12.5px] transition-colors ${
                  selectedProjectFilter === null
                    ? "bg-hover font-medium text-ink-1"
                    : "text-ink-2 hover:bg-hover hover:text-ink-1"
                }`}
              >
                <span>All Projects</span>
                {selectedProjectFilter === null && <Check className="h-3.5 w-3.5 text-ink-1" />}
              </button>

              {projects.map((p) => {
                const selected = selectedProjectFilter === p.id;
                const count = sessions.filter(
                  (s) => s.projectId === p.id && (showArchivedSessions ? Boolean(s.archivedAt) : !s.archivedAt)
                ).length;
                return (
                  <div
                    key={p.id}
                    className={`group/proj flex h-8 items-center rounded-[7px] pr-1 transition-colors ${
                      selected ? "bg-hover text-ink-1" : "text-ink-2 hover:bg-hover hover:text-ink-1"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedProjectFilter(p.id);
                        setFilterOpen(false);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 px-2 text-left text-[12.5px]"
                    >
                      <IconFolder size={13} className="shrink-0 opacity-75" />
                      <span className={`truncate ${selected ? "font-medium" : ""}`}>{p.name}</span>
                      <span className="ml-auto text-[11px] text-ink-3 tabular-nums">{count}</span>
                    </button>
                    <button
                      type="button"
                      title={`Configure ${p.name}`}
                      aria-label={`Project settings for ${p.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setFilterOpen(false);
                        openProjectSettings(p.id);
                      }}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-tiny text-ink-3 opacity-0 transition-opacity hover:bg-active hover:text-ink-1 group-hover/proj:opacity-100"
                    >
                      <Settings2 className="h-3.5 w-3.5" strokeWidth={1.7} />
                    </button>
                  </div>
                );
              })}

              <button
                type="button"
                onClick={() => {
                  setSelectedProjectFilter("none");
                  setFilterOpen(false);
                }}
                className={`flex h-8 w-full items-center justify-between rounded-[7px] px-2 text-[12.5px] transition-colors ${
                  selectedProjectFilter === "none"
                    ? "bg-hover font-medium text-ink-1"
                    : "text-ink-2 hover:bg-hover hover:text-ink-1"
                }`}
              >
                <span>Not in Project</span>
                {selectedProjectFilter === "none" && <Check className="h-3.5 w-3.5 text-ink-1" />}
              </button>
            </div>

            <div className="my-1.5 border-t border-hairline" />

            <button
              type="button"
              onClick={() => void handleAddProject(null)}
              className="flex h-8 w-full items-center gap-2 rounded-[7px] px-2 text-[12.5px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink-1"
            >
              <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.7} />
              <span>Add Project...</span>
            </button>
          </div>,
          document.body
        )}

      {/* Floating 3-Dots Conversation Context Menu (Portal — unclipped by sidebar overflow) */}
      {menuState &&
        menuSession &&
        createPortal(
          <>
            <div
              ref={menuRef}
              role="menu"
              aria-label={`Actions for ${menuSession.title}`}
              style={{ position: "fixed", left: menuPos.left, top: menuPos.top, zIndex: 95 }}
              className="anim-pop-in w-[228px] rounded-[12px] border border-strong bg-surface-2 p-1.5 shadow-overlay select-none"
            >
              <button
                type="button"
                role="menuitem"
                onMouseEnter={() => setSubMenu(null)}
                onClick={() => startRename(menuSession)}
                className="flex h-8.5 w-full items-center gap-2.5 rounded-[7px] px-2.5 text-[13px] text-ink-1 transition-colors hover:bg-hover"
              >
                <Pencil className="h-3.5 w-3.5 text-ink-2" strokeWidth={1.7} />
                <span>Rename</span>
              </button>

              <button
                type="button"
                role="menuitem"
                onMouseEnter={() => setSubMenu(null)}
                onClick={() => {
                  const id = menuSession.id;
                  closeMenu();
                  void togglePinSession(id);
                }}
                className="flex h-8.5 w-full items-center gap-2.5 rounded-[7px] px-2.5 text-[13px] text-ink-1 transition-colors hover:bg-hover"
              >
                {menuSession.pinned ? (
                  <PinOff className="h-3.5 w-3.5 text-ink-2" strokeWidth={1.7} />
                ) : (
                  <Pin className="h-3.5 w-3.5 text-ink-2" strokeWidth={1.7} />
                )}
                <span>{menuSession.pinned ? "Unpin" : "Pin"}</span>
                <span className="ml-auto text-[11px] text-ink-3">Alt+Shift+P</span>
              </button>

              <button
                type="button"
                role="menuitem"
                onMouseEnter={() => setSubMenu(null)}
                onClick={() => {
                  const id = menuSession.id;
                  closeMenu();
                  void toggleUnreadSession(id);
                }}
                className="flex h-8.5 w-full items-center gap-2.5 rounded-[7px] px-2.5 text-[13px] text-ink-1 transition-colors hover:bg-hover"
              >
                <MessageSquareDot className="h-3.5 w-3.5 text-ink-2" strokeWidth={1.7} />
                <span>{menuSession.unread ? "Mark Read" : "Mark Unread"}</span>
              </button>

              <div className="my-1.5 border-t border-hairline" />

              {/* Nested Project Submenu Trigger */}
              <button
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={subMenu?.kind === "project"}
                onMouseEnter={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  setSubMenu({ kind: "project", top: Math.min(rect.top - 4, window.innerHeight - 240) });
                }}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  setSubMenu((cur) =>
                    cur?.kind === "project" ? null : { kind: "project", top: Math.min(rect.top - 4, window.innerHeight - 240) }
                  );
                }}
                className={`flex h-8.5 w-full items-center gap-2.5 rounded-[7px] px-2.5 text-[13px] text-ink-1 transition-colors ${
                  subMenu?.kind === "project" ? "bg-hover" : "hover:bg-hover"
                }`}
              >
                <IconFolder size={14} className="text-ink-2" />
                <span>Project</span>
                <ChevronRight className="ml-auto h-3.5 w-3.5 text-ink-3" />
              </button>

              {/* Nested Copy Submenu Trigger */}
              <button
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={subMenu?.kind === "copy"}
                onMouseEnter={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  setSubMenu({ kind: "copy", top: Math.min(rect.top - 4, window.innerHeight - 180) });
                }}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  setSubMenu((cur) =>
                    cur?.kind === "copy" ? null : { kind: "copy", top: Math.min(rect.top - 4, window.innerHeight - 180) }
                  );
                }}
                className={`flex h-8.5 w-full items-center gap-2.5 rounded-[7px] px-2.5 text-[13px] text-ink-1 transition-colors ${
                  subMenu?.kind === "copy" ? "bg-hover" : "hover:bg-hover"
                }`}
              >
                <Copy className="h-3.5 w-3.5 text-ink-2" strokeWidth={1.7} />
                <span>Copy</span>
                <ChevronRight className="ml-auto h-3.5 w-3.5 text-ink-3" />
              </button>

              <button
                type="button"
                role="menuitem"
                onMouseEnter={() => setSubMenu(null)}
                onClick={() => {
                  const id = menuSession.id;
                  closeMenu();
                  void forkSession(id);
                }}
                className="flex h-8.5 w-full items-center gap-2.5 rounded-[7px] px-2.5 text-[13px] text-ink-1 transition-colors hover:bg-hover"
              >
                <GitFork className="h-3.5 w-3.5 text-ink-2" strokeWidth={1.7} />
                <span>Fork</span>
              </button>

              <div className="my-1.5 border-t border-hairline" />

              <button
                type="button"
                role="menuitem"
                onMouseEnter={() => setSubMenu(null)}
                onClick={() => {
                  const id = menuSession.id;
                  const archived = Boolean(menuSession.archivedAt);
                  closeMenu();
                  if (archived) void unarchiveSession(id);
                  else void archiveSession(id);
                }}
                className="flex h-8.5 w-full items-center gap-2.5 rounded-[7px] px-2.5 text-[13px] text-ink-1 transition-colors hover:bg-hover"
              >
                {menuSession.archivedAt ? (
                  <ArchiveRestore className="h-3.5 w-3.5 text-ink-2" strokeWidth={1.7} />
                ) : (
                  <Archive className="h-3.5 w-3.5 text-ink-2" strokeWidth={1.7} />
                )}
                <span>{menuSession.archivedAt ? "Unarchive" : "Archive"}</span>
                <span className="ml-auto text-[11px] text-ink-3">Ctrl+Alt+A</span>
              </button>

              <button
                type="button"
                role="menuitem"
                onMouseEnter={() => setSubMenu(null)}
                onClick={() => {
                  const id = menuSession.id;
                  closeMenu();
                  void deleteSession(id);
                }}
                className="flex h-8.5 w-full items-center gap-2.5 rounded-[7px] px-2.5 text-[13px] text-ink-2 transition-colors hover:bg-danger/12 hover:text-danger"
              >
                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.7} />
                <span>Delete</span>
              </button>
            </div>

            {/* Nested Submenu Portal (Project or Copy) */}
            {subMenu && (
              <div
                ref={subMenuRef}
                role="menu"
                style={{ position: "fixed", left: subMenuLeft, top: subMenu.top, zIndex: 96 }}
                className="anim-pop-in w-[216px] rounded-[12px] border border-strong bg-surface-2 p-1.5 shadow-overlay select-none"
              >
                {subMenu.kind === "project" ? (
                  <>
                    <div className="max-h-[200px] space-y-0.5 overflow-y-auto">
                      {projects.map((p) => {
                        const isAssigned = menuSession.projectId === p.id;
                        return (
                          <button
                            key={p.id}
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              const id = menuSession.id;
                              closeMenu();
                              void moveSessionToProject(id, p.id);
                            }}
                            className="flex h-8 w-full items-center gap-2 rounded-[7px] px-2.5 text-[12.5px] text-ink-1 transition-colors hover:bg-hover"
                          >
                            <IconFolder size={13} className="shrink-0 text-ink-2" />
                            <span className="truncate">{p.name}</span>
                            {isAssigned && <Check className="ml-auto h-3.5 w-3.5 shrink-0 text-ink-1" />}
                          </button>
                        );
                      })}
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          const id = menuSession.id;
                          closeMenu();
                          void moveSessionToProject(id, null);
                        }}
                        className="flex h-8 w-full items-center gap-2 rounded-[7px] px-2.5 text-[12.5px] text-ink-2 transition-colors hover:bg-hover hover:text-ink-1"
                      >
                        <span>Not in Project</span>
                        {!menuSession.projectId && <Check className="ml-auto h-3.5 w-3.5 shrink-0 text-ink-1" />}
                      </button>
                    </div>
                    <div className="my-1 border-t border-hairline" />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void handleAddProject(menuSession.id)}
                      className="flex h-8 w-full items-center gap-2 rounded-[7px] px-2.5 text-[12.5px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink-1"
                    >
                      <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.7} />
                      <span>New Project...</span>
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        const id = menuSession.id;
                        closeMenu();
                        void copySessionTranscript(id);
                      }}
                      className="flex h-8 w-full items-center rounded-[7px] px-2.5 text-[12.5px] text-ink-1 transition-colors hover:bg-hover"
                    >
                      Transcript (Markdown)
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void copyText(menuSession.title, "Copied conversation title")}
                      className="flex h-8 w-full items-center rounded-[7px] px-2.5 text-[12.5px] text-ink-1 transition-colors hover:bg-hover"
                    >
                      Conversation Title
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void copyText(menuSession.workspaceDir, "Copied workspace path")}
                      className="flex h-8 w-full items-center rounded-[7px] px-2.5 text-[12.5px] text-ink-1 transition-colors hover:bg-hover"
                    >
                      Workspace Path
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void copyText(menuSession.id, "Copied session ID")}
                      className="flex h-8 w-full items-center rounded-[7px] px-2.5 text-[12.5px] text-ink-1 transition-colors hover:bg-hover"
                    >
                      Session ID
                    </button>
                  </>
                )}
              </div>
            )}
          </>,
          document.body
        )}
    </aside>
  );
}
