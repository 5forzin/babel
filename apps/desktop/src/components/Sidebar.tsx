import { ArrowLeft, ArrowRight, Search, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatRelativeTime, type SessionRecord } from "../lib/api";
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

function projectLabel(s: SessionRecord): string {
  if (s.gitRepo) return s.gitRepo.split("/").pop() || s.gitRepo;
  return s.workspaceDir.split(/[/\\]/).filter(Boolean).pop() || "";
}

export function Sidebar() {
  const profile = useBabelStore((s) => s.profile);
  const cloud = useBabelStore((s) => s.cloud);
  const activeView = useBabelStore((s) => s.activeView);
  const sessions = useBabelStore((s) => s.sessions);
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
  const deleteSession = useBabelStore((s) => s.deleteSession);
  const goBack = useBabelStore((s) => s.goBack);
  const goForward = useBabelStore((s) => s.goForward);
  const setWorkspaceDir = useBabelStore((s) => s.setWorkspaceDir);
  const openSettings = useBabelStore((s) => s.openSettings);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [editingFolder, setEditingFolder] = useState(false);
  const [folderDraft, setFolderDraft] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
  }, [searchOpen]);

  const filteredSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter((s) => s.title.toLowerCase().includes(q) || projectLabel(s).toLowerCase().includes(q));
  }, [sessions, searchQuery]);

  const runningSessions = useMemo(
    () => filteredSessions.filter((s) => s.id === streamingSessionId),
    [filteredSessions, streamingSessionId]
  );
  const idleSessions = useMemo(
    () => filteredSessions.filter((s) => s.id !== streamingSessionId),
    [filteredSessions, streamingSessionId]
  );

  const onlineRemoteNodes = nodes.filter((n) => !n.isLocal && n.status === "online").length;
  const enabledModulesCount = modules.filter((m) => m.enabled).length;

  const navItems: Array<{ id: PrimaryView; label: string; icon: typeof IconLibrary; badge?: string }> = [
    { id: "automations", label: "Automations", icon: IconAutomations },
    { id: "library", label: "Library", icon: IconLibrary },
    { id: "nodes", label: "Nodes", icon: IconNodes, badge: onlineRemoteNodes > 0 ? String(onlineRemoteNodes) : undefined },
    { id: "modules", label: "Modules", icon: IconModules, badge: enabledModulesCount > 0 ? String(enabledModulesCount) : undefined }
  ];

  const handleChangeWorkspace = async () => {
    if (window.babelDesktop?.pickFolder) {
      const picked = await window.babelDesktop.pickFolder();
      if (picked) await setWorkspaceDir(picked);
      return;
    }
    setFolderDraft(workspaceDir);
    setEditingFolder(true);
  };

  const renderSessionRow = (session: SessionRecord, isRunning: boolean) => {
    const active = activeView === "chat" && session.id === activeSessionId;
    const folder = projectLabel(session);
    const remoteNode = session.nodeId && session.nodeId !== "local"
      ? nodes.find((n) => n.id === session.nodeId)
      : null;

    return (
      <div
        key={session.id}
        data-active={active ? "true" : "false"}
        className={`session-card group ${isRunning ? "session-card--running" : ""}`}
      >
        <button
          type="button"
          onClick={() => void selectSession(session.id)}
          className="flex min-w-0 flex-1 flex-col px-2.5 py-2 text-left"
        >
          <div className="flex w-full items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              {isRunning && <ThinkingOrbit size={13} />}
              <span
                className={`truncate text-[13px] leading-[18px] ${
                  active ? "font-medium text-ink-1" : "font-normal text-ink-1/85 group-hover:text-ink-1"
                }`}
              >
                {session.title}
              </span>
            </div>
            <span className="shrink-0 text-[11px] text-ink-3 tabular-nums transition-opacity group-hover:opacity-0">
              {formatRelativeTime(session.updatedAt)}
            </span>
          </div>
          {(folder || remoteNode) && (
            <div className="mt-1 flex items-center gap-1.5 text-[11px] text-ink-3">
              <IconFolder size={12} className="shrink-0 opacity-75" />
              <span className="truncate">{folder || "Workspace"}</span>
              {remoteNode && (
                <span className="ml-auto shrink-0 rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-accent">
                  {remoteNode.name}
                </span>
              )}
            </div>
          )}
        </button>
        <button
          type="button"
          aria-label={`Delete ${session.title}`}
          onClick={() => void deleteSession(session.id)}
          className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-tiny text-ink-3 opacity-0 transition-opacity hover:bg-active hover:text-danger group-hover:opacity-100"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  };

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

      {editingFolder && (
        <div className="mt-3 px-3">
          <input
            type="text"
            autoFocus
            value={folderDraft}
            onChange={(e) => setFolderDraft(e.target.value)}
            onBlur={() => {
              setEditingFolder(false);
              if (folderDraft.trim()) void setWorkspaceDir(folderDraft.trim());
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                setEditingFolder(false);
                if (folderDraft.trim()) void setWorkspaceDir(folderDraft.trim());
              }
              if (e.key === "Escape") setEditingFolder(false);
            }}
            className="babel-input h-8 w-full px-2.5 text-[12px]"
          />
        </div>
      )}

      {/* Conversations List: Running + Idle */}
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

        <div className="flex items-center justify-between px-1.5 pb-1.5">
          <span className="text-[12px] font-medium text-ink-3">Idle</span>
          <button
            type="button"
            title={`Workspace: ${workspaceDir || "Select folder"}`}
            aria-label="Change workspace folder"
            onClick={() => void handleChangeWorkspace()}
            className="flex h-6 w-6 items-center justify-center rounded-tiny text-ink-3 hover:bg-hover hover:text-ink-1"
          >
            <IconFilter size={14} />
          </button>
        </div>

        {idleSessions.length === 0 && runningSessions.length === 0 ? (
          <div className="px-1.5 pt-1 text-[12px] text-ink-3">Your conversations will appear here.</div>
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
    </aside>
  );
}
