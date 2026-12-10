import type {
  AutomationRun,
  AutomationSpec,
  BootstrapManifest,
  EffortLevel,
  LibraryItem,
  ModuleSummary,
  PermissionDecision,
  PermissionMode,
  PlaybookRule,
  RemoteNodeRecord,
  SecretFinding,
  ToolLearningNote,
  WorkspaceGitInfo
} from "@babel-harness/contracts";
import { evaluateSendPolicy, redactSecrets } from "@babel-harness/secret-guard";
import { create } from "zustand";
import {
  babelApi,
  getWsBase,
  type CloudStatus,
  type MessageRecord,
  type ProjectRecord,
  type PublicVoiceConfig,
  type SessionRecord,
  type StoredToolCall,
  type UserProfile
} from "../lib/api";
import {
  checkpointAvailabilityAfter,
  checkpointAvailabilityFrom,
  checkpointAvailabilityUnknown,
  createCheckpointAvailability,
  describeRestore,
  draftAfterUndo,
  type CheckpointAvailability
} from "../lib/checkpoints";
import {
  applyPermissionEvent,
  createPermissionState,
  pendingPermissionsFor,
  permissionSettled,
  permissionsLimitedTo,
  permissionsReconciled,
  readPermissionEvent,
  sessionPermissionsCleared,
  type PermissionEvent,
  type PermissionState
} from "../lib/permissions";

export type PrimaryView = "chat" | "library" | "automations" | "nodes" | "modules";
export type SettingsTab = "general" | "appearance" | "voice" | "providers" | "models" | "environment" | "modules" | "account" | "project";
export type RightSidebarMode = "menu" | "browser" | "diff" | "review";
export type ThemeMode = "system" | "light" | "dark";
export type ContrastMode = "default" | "strong";
export type DarkPreset = "obsidian" | "pitch" | "slate";
export type InterfaceLayout = "focused" | "engineering";
export type SendKeyMode = "enter" | "ctrl-enter";
export type QueuedMessageMode = "queue" | "immediate";
export type ConversationStepMode = "default" | "verbose";

interface UiPreferences {
  themeMode: ThemeMode;
  contrast: ContrastMode;
  fontSize: 13 | 14 | 15;
  darkPreset: DarkPreset;
  interfaceLayout: InterfaceLayout;
  remotePermissionMode: PermissionMode;
  sendKey: SendKeyMode;
  queuedMessages: QueuedMessageMode;
  conversationSteps: ConversationStepMode;
}

const UI_PREFS_KEY = "babel.ui.prefs.v1";

function loadUiPrefs(): UiPreferences {
  const defaults: UiPreferences = {
    themeMode: "dark",
    contrast: "default",
    fontSize: 14,
    darkPreset: "obsidian",
    interfaceLayout: "engineering",
    remotePermissionMode: "auto",
    sendKey: "enter",
    queuedMessages: "immediate",
    conversationSteps: "default"
  };
  try {
    const raw = localStorage.getItem(UI_PREFS_KEY);
    if (!raw) return defaults;
    return { ...defaults, ...(JSON.parse(raw) as Partial<UiPreferences>) };
  } catch {
    return defaults;
  }
}

function saveUiPrefs(prefs: UiPreferences): void {
  try {
    localStorage.setItem(UI_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore */
  }
}

function resolveTheme(mode: ThemeMode): "dark" | "light" {
  if (mode === "system") {
    return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  return mode;
}

function applyUiPrefsToDom(prefs: UiPreferences): "dark" | "light" {
  const resolved = resolveTheme(prefs.themeMode);
  const el = document.documentElement;
  el.dataset.theme = resolved;
  el.dataset.contrast = prefs.contrast;
  el.dataset.darkPreset = prefs.darkPreset;
  el.style.setProperty("--app-font-size", `${prefs.fontSize}px`);

  const bgMap: Record<DarkPreset, string> = {
    obsidian: "#0D0E11",
    pitch: "#070708",
    slate: "#0F131A"
  };
  const overlayBg = resolved === "light" ? "#F3F4F6" : bgMap[prefs.darkPreset];
  const overlaySymbol = resolved === "light" ? "#4B5563" : "#A2A5AA";
  void window.babelDesktop?.setTitleBarOverlay?.(overlayBg, overlaySymbol);

  return resolved;
}

const initialPrefs = loadUiPrefs();

interface StreamingState {
  active: boolean;
  sessionId: string | null;
  startedAt: number | null;
  status: "connecting" | "thinking" | "streaming" | "running_tool" | "idle";
  statusDetail: string;
  thinking: string;
  text: string;
  toolCalls: StoredToolCall[];
  subagents: Array<{ taskId: string; nodeId: string; nodeName: string; status: "running" | "done" | "error"; detail: string }>;
}

interface DualReviewState {
  active: boolean;
  reviewerModelId: string;
  text: string;
  error: string | null;
}

interface GuardState {
  allowed: boolean;
  requiresConfirmation: boolean;
  reason: string | null;
  findings: SecretFinding[];
}

interface BabelStore {
  initialized: boolean;
  loadingBootstrap: boolean;
  manifest: BootstrapManifest | null;
  profile: UserProfile | null;
  cloud: CloudStatus | null;
  voiceConfig: PublicVoiceConfig | null;
  liveVoiceOpen: boolean;
  theme: "dark" | "light";
  uiPrefs: UiPreferences;

  activeView: PrimaryView;
  sidebarOpen: boolean;
  rightSidebarOpen: boolean;
  rightSidebarMode: RightSidebarMode;
  overviewOpen: boolean;
  browserPaneOpen: boolean;
  browserUrl: string;
  terminalPaneOpen: boolean;
  diffDrawerOpen: boolean;
  reviewDrawerOpen: boolean;
  activeModal: null | "settings" | "commands" | "handoff" | "onboarding";
  settingsTab: SettingsTab;
  activeSettingsProjectId: string | null;
  composerPopover: null | "models" | "effort" | "mode";

  workspaceDir: string;
  workspaceGit: WorkspaceGitInfo | null;
  workspaceDiff: string;
  selectedDiffFile: string | null;
  diffError: string | null;

  projects: ProjectRecord[];
  selectedProjectFilter: string | null; // null = All, "none" = Not in Project, or project.id
  showArchivedSessions: boolean;
  sessions: SessionRecord[];
  remoteRunningSessionIds: string[];
  activeSessionId: string | null;
  messages: MessageRecord[];
  navHistory: string[];
  navIndex: number;

  selectedModelId: string;
  selectedNodeId: string;
  effort: EffortLevel;
  permissionMode: PermissionMode;
  hiddenModelIds: string[];
  showMetrics: boolean;

  composerDraft: string;
  /** Counts the times the composer was asked to take the keyboard focus. */
  composerFocusRequests: number;
  guardResult: GuardState | null;
  errorBanner: string | null;
  toastMessage: string | null;

  streaming: StreamingState;
  dualReview: DualReviewState;
  /** Tool calls that wait for approval, per session, whichever client started their turn. */
  permissions: PermissionState;
  /** What undo and redo of the workspace files can do for the viewed conversation. */
  checkpoints: CheckpointAvailability;

  libraryItems: LibraryItem[];
  playbooks: PlaybookRule[];
  toolNotes: ToolLearningNote[];
  modules: ModuleSummary[];
  userModulesDir: string;
  knowledgeSources: Array<{ id: string; moduleId: string; name: string; description: string; domain: string }>;
  automationSinks: Array<{ id: string; moduleId: string; name: string; description: string }>;
  nodes: RemoteNodeRecord[];
  automations: AutomationSpec[];
  automationRuns: AutomationRun[];

  initialize: () => Promise<void>;
  refreshBootstrap: () => Promise<void>;
  setActiveView: (view: PrimaryView) => void;
  toggleSidebar: () => void;
  toggleRightSidebar: (mode?: RightSidebarMode) => void;
  setRightSidebarMode: (mode: RightSidebarMode) => void;
  closeRightSidebar: () => void;
  toggleOverview: () => void;
  setOverviewOpen: (open: boolean) => void;
  toggleBrowserPane: (url?: string) => void;
  setBrowserUrl: (url: string) => void;
  toggleTerminalPane: () => void;
  openDiffDrawer: (file?: string | null) => void;
  closeDiffDrawer: () => void;
  closeReviewDrawer: () => void;
  openSettings: (tab?: SettingsTab) => void;
  openProjectSettings: (projectId: string) => void;
  setActiveModal: (modal: BabelStore["activeModal"]) => void;
  setComposerPopover: (p: BabelStore["composerPopover"]) => void;
  setTheme: (theme: "dark" | "light") => Promise<void>;
  updateUiPrefs: (patch: Partial<UiPreferences>) => void;
  setShowMetrics: (v: boolean) => void;
  toggleModelHidden: (modelId: string) => void;
  showToast: (msg: string) => void;
  clearError: () => void;

  setWorkspaceDir: (dir: string) => Promise<void>;
  refreshWorkspace: () => Promise<void>;
  refreshDiff: (file?: string | null) => Promise<void>;

  createNewSession: (opts?: { nodeId?: string; workspaceDir?: string; projectId?: string | null }) => Promise<void>;
  selectSession: (id: string) => Promise<void>;
  renameSession: (id: string, title: string) => Promise<void>;
  archiveSession: (id: string) => Promise<void>;
  unarchiveSession: (id: string) => Promise<void>;
  togglePinSession: (id: string) => Promise<void>;
  toggleUnreadSession: (id: string) => Promise<void>;
  forkSession: (id: string) => Promise<void>;
  moveSessionToProject: (id: string, projectId: string | null) => Promise<void>;
  copySessionTranscript: (id: string) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  setSelectedProjectFilter: (projectId: string | null) => void;
  setShowArchivedSessions: (show: boolean) => void;
  refreshProjects: () => Promise<void>;
  saveProject: (input: { id?: string; name?: string; rootDir: string; nodeId?: string; instructions?: string }) => Promise<ProjectRecord>;
  updateProject: (id: string, patch: Partial<ProjectRecord>) => Promise<void>;
  deleteProject: (id: string) => Promise<void>;
  goBack: () => Promise<void>;
  goForward: () => Promise<void>;

  setSelectedModelId: (id: string) => void;
  setSelectedNodeId: (id: string) => void;
  setEffort: (e: EffortLevel) => void;
  setPermissionMode: (m: PermissionMode) => void;
  setComposerDraft: (draft: string) => void;
  redactDraftSecrets: () => void;
  dismissGuard: () => void;

  sendPrompt: (overrideText?: string, opts?: { allowWithFindings?: boolean }) => Promise<void>;
  cancelActiveTurn: () => Promise<void>;
  receivePermissionEvent: (event: PermissionEvent) => void;
  syncPendingPermissions: (sessionId: string) => Promise<void>;
  resolvePermission: (sessionId: string, requestId: string, decision: PermissionDecision) => Promise<void>;
  runDualReview: () => Promise<void>;
  setReviewerModelId: (id: string) => void;
  handoffToModel: (targetModelId: string) => Promise<void>;
  /** Replaces what the viewed conversation replays to its model by a summary. */
  compactActiveSession: () => Promise<void>;
  /** Asks the daemon what undo and redo can do for the viewed conversation. */
  refreshCheckpoints: () => Promise<void>;
  /** Reverts the workspace files to how they were before the latest turn that changed them. */
  undoActiveSession: () => Promise<void>;
  /** Applies the file changes of the turn that was undone last again. */
  redoActiveSession: () => Promise<void>;

  refreshLibrary: (q?: string) => Promise<void>;
  saveCodeToLibrary: (input: { title: string; code: string; language: string; tags?: string[] }) => Promise<void>;
  refreshPlaybooks: () => Promise<void>;
  rememberRule: (title: string, rule: string, scope?: "global" | "workspace" | "domain") => Promise<void>;
  refreshModules: () => Promise<void>;
  refreshNodes: () => Promise<void>;
  refreshAutomations: () => Promise<void>;
  setCloudStatus: (cloud: CloudStatus) => void;
  setLiveVoiceOpen: (open: boolean) => void;
  refreshVoiceConfig: () => Promise<void>;
  updateVoiceConfig: (patch: {
    dictationModel?: string;
    liveModel?: string;
    liveVoice?: string;
    dictationClean?: boolean;
  }) => Promise<void>;
  appendVoiceTranscript: (userText: string, assistantText: string, modelId?: string) => Promise<void>;
}

const initialStreaming: StreamingState = {
  active: false,
  sessionId: null,
  startedAt: null,
  status: "idle",
  statusDetail: "",
  thinking: "",
  text: "",
  toolCalls: [],
  subagents: []
};

// Counts the questions about checkpoints put to the daemon. An answer is dropped when a later
// question, an undo or a redo has overtaken it.
let checkpointQuestions = 0;

export const useBabelStore = create<BabelStore>((set, get) => ({
  initialized: false,
  loadingBootstrap: false,
  manifest: null,
  profile: null,
  cloud: null,
  voiceConfig: null,
  liveVoiceOpen: false,
  theme: resolveTheme(initialPrefs.themeMode),
  uiPrefs: initialPrefs,

  activeView: "chat",
  sidebarOpen: true,
  rightSidebarOpen: false,
  rightSidebarMode: "menu",
  overviewOpen: false,
  browserPaneOpen: false,
  browserUrl: "http://127.0.0.1:5173",
  terminalPaneOpen: false,
  diffDrawerOpen: false,
  reviewDrawerOpen: false,
  activeModal: null,
  settingsTab: "general",
  activeSettingsProjectId: null,
  composerPopover: null,

  workspaceDir: "",
  workspaceGit: null,
  workspaceDiff: "",
  selectedDiffFile: null,
  diffError: null,

  projects: [],
  selectedProjectFilter: null,
  showArchivedSessions: false,
  sessions: [],
  remoteRunningSessionIds: [],
  activeSessionId: null,
  messages: [],
  navHistory: [],
  navIndex: -1,

  selectedModelId: "",
  selectedNodeId: "local",
  effort: "high",
  permissionMode: "ask",
  hiddenModelIds: [],
  showMetrics: false,

  composerDraft: "",
  composerFocusRequests: 0,
  guardResult: null,
  errorBanner: null,
  toastMessage: null,

  streaming: initialStreaming,
  dualReview: { active: false, reviewerModelId: "", text: "", error: null },
  permissions: createPermissionState(),
  checkpoints: createCheckpointAvailability(),

  libraryItems: [],
  playbooks: [],
  toolNotes: [],
  modules: [],
  userModulesDir: "",
  knowledgeSources: [],
  automationSinks: [],
  nodes: [],
  automations: [],
  automationRuns: [],

  showToast: (msg) => {
    set({ toastMessage: msg });
    window.setTimeout(() => {
      if (get().toastMessage === msg) set({ toastMessage: null });
    }, 2800);
  },

  clearError: () => set({ errorBanner: null }),

  initialize: async () => {
    set({ loadingBootstrap: true });
    try {
      const [{ manifest, profile, cloud, voice }, { sessions }, { projects }, libRes, pbRes, modRes, autoRes] = await Promise.all([
        babelApi.bootstrap(),
        babelApi.listSessions(),
        babelApi.listProjects(),
        babelApi.listLibrary(),
        babelApi.listPlaybooks(),
        babelApi.listModules(),
        babelApi.listAutomations()
      ]);

      const mergedPrefs: UiPreferences = {
        ...get().uiPrefs,
        themeMode: get().uiPrefs.themeMode === "system" ? "system" : profile.theme
      };
      const resolvedTheme = applyUiPrefsToDom(mergedPrefs);
      const defaultModel = profile.defaultModelId || manifest.models[0]?.id || "";
      const workspaceDir = profile.defaultWorkspaceDir || "";

      set({
        initialized: true,
        loadingBootstrap: false,
        manifest,
        profile,
        cloud,
        voiceConfig: voice ?? null,
        theme: resolvedTheme,
        uiPrefs: mergedPrefs,
        workspaceDir,
        projects,
        sessions,
        selectedModelId: defaultModel,
        permissionMode: profile.permissionMode,
        libraryItems: libRes.items,
        playbooks: pbRes.playbooks,
        toolNotes: pbRes.toolNotes,
        modules: modRes.modules,
        userModulesDir: modRes.userModulesDir,
        knowledgeSources: modRes.knowledgeSources,
        automationSinks: modRes.sinks,
        nodes: manifest.nodes,
        automations: autoRes.automations,
        automationRuns: autoRes.runs,
        dualReview: { active: false, reviewerModelId: manifest.models[1]?.id || defaultModel, text: "", error: null },
        activeModal: !profile.onboarded && manifest.providers.length === 0 ? "onboarding" : null
      });

      if (workspaceDir) void get().refreshWorkspace();
      const firstActive = sessions.find((s) => !s.archivedAt);
      if (firstActive) {
        void get().selectSession(firstActive.id);
      }

      // Live real-time sync with Babel CLI & background subagents over /ws/events
      const connectEvents = () => {
        try {
          const token = window.babelDesktop?.apiToken;
          const wsUrl = `${getWsBase()}/ws/events${token ? `?token=${encodeURIComponent(token)}` : ""}`;
          const ws = new WebSocket(wsUrl);
          ws.onmessage = (evt) => {
            try {
              const msg = JSON.parse(String(evt.data)) as {
                type?: string;
                activeSessionIds?: string[];
                sessionId?: string;
                active?: boolean;
              };
              const permissionEvent = readPermissionEvent(msg);
              if (permissionEvent) {
                get().receivePermissionEvent(permissionEvent);
              } else if (msg.type === "sync.init" && Array.isArray(msg.activeSessionIds)) {
                const running = msg.activeSessionIds;
                // Sent on every (re)connect. A request of a turn that ended while the socket was
                // down is over. The session of the Desktop's own turn is kept in any case: the
                // stream of that turn reports on it.
                set((s) => ({
                  remoteRunningSessionIds: running,
                  permissions: permissionsLimitedTo(
                    s.permissions,
                    s.streaming.active && s.streaming.sessionId ? [...running, s.streaming.sessionId] : running
                  )
                }));
                const viewed = get().activeSessionId;
                if (viewed) void get().syncPendingPermissions(viewed);
                // An undo, a redo or a turn may have ended while the socket was down.
                void get().refreshCheckpoints();
              } else if (msg.type === "turn.state" && msg.sessionId) {
                const sid = msg.sessionId;
                set((s) => ({
                  remoteRunningSessionIds: msg.active
                    ? Array.from(new Set([...s.remoteRunningSessionIds, sid]))
                    : s.remoteRunningSessionIds.filter((id) => id !== sid),
                  // A turn that ended waits for nothing any more.
                  ...(msg.active ? {} : { permissions: sessionPermissionsCleared(s.permissions, sid) })
                }));
                if (!msg.active) {
                  void babelApi.listSessions().then(({ sessions: latest }) => set({ sessions: latest })).catch(() => {});
                  if (get().activeSessionId === sid && !get().streaming.active) {
                    void babelApi.getSessionMessages(sid).then(({ messages }) => set({ messages })).catch(() => {});
                  }
                }
              } else if (msg.type === "sessions.changed") {
                void babelApi.listSessions().then(({ sessions: latest }) => set({ sessions: latest })).catch(() => {});
                // Sent after every turn, undo and redo, whichever client asked for it.
                if (!msg.sessionId || msg.sessionId === get().activeSessionId) void get().refreshCheckpoints();
              }
            } catch {
              /* ignore malformed event */
            }
          };
          ws.onclose = () => {
            window.setTimeout(connectEvents, 3000);
          };
        } catch {
          /* ignore */
        }
      };
      connectEvents();
    } catch (err) {
      set({
        initialized: true,
        loadingBootstrap: false,
        errorBanner: err instanceof Error ? err.message : String(err)
      });
    }
  },

  refreshBootstrap: async () => {
    set({ loadingBootstrap: true });
    try {
      const { manifest, profile, cloud, voice } = await babelApi.bootstrap();
      const curModel = get().selectedModelId;
      const validCur = manifest.models.some((m) => m.id === curModel);
      set({
        manifest,
        profile,
        cloud,
        voiceConfig: voice ?? get().voiceConfig,
        nodes: manifest.nodes,
        modules: manifest.modules,
        selectedModelId: validCur ? curModel : manifest.models[0]?.id || "",
        loadingBootstrap: false
      });
    } catch (err) {
      set({ loadingBootstrap: false, errorBanner: err instanceof Error ? err.message : String(err) });
    }
  },

  setActiveView: (view) => set({ activeView: view, composerPopover: null, overviewOpen: false }),
  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
  toggleRightSidebar: (mode) =>
    set((s) => {
      if (mode) {
        const nextOpen = s.rightSidebarOpen && s.rightSidebarMode === mode ? false : true;
        return {
          rightSidebarOpen: nextOpen,
          rightSidebarMode: nextOpen ? mode : "menu",
          overviewOpen: false,
          browserPaneOpen: nextOpen && mode === "browser",
          diffDrawerOpen: nextOpen && mode === "diff",
          reviewDrawerOpen: nextOpen && mode === "review"
        };
      }
      const nextOpen = !s.rightSidebarOpen;
      const nextMode = nextOpen ? s.rightSidebarMode : "menu";
      return {
        rightSidebarOpen: nextOpen,
        rightSidebarMode: nextMode,
        overviewOpen: false,
        browserPaneOpen: nextOpen && nextMode === "browser",
        diffDrawerOpen: nextOpen && nextMode === "diff",
        reviewDrawerOpen: nextOpen && nextMode === "review"
      };
    }),
  setRightSidebarMode: (mode) =>
    set({
      rightSidebarOpen: true,
      rightSidebarMode: mode,
      overviewOpen: false,
      browserPaneOpen: mode === "browser",
      diffDrawerOpen: mode === "diff",
      reviewDrawerOpen: mode === "review"
    }),
  closeRightSidebar: () =>
    set({
      rightSidebarOpen: false,
      rightSidebarMode: "menu",
      browserPaneOpen: false,
      diffDrawerOpen: false,
      reviewDrawerOpen: false
    }),
  toggleOverview: () =>
    set((s) => {
      const next = !s.overviewOpen;
      return {
        overviewOpen: next,
        ...(next
          ? {
              rightSidebarOpen: false,
              rightSidebarMode: "menu" as const,
              browserPaneOpen: false,
              diffDrawerOpen: false,
              reviewDrawerOpen: false
            }
          : {})
      };
    }),
  setOverviewOpen: (open) =>
    set({
      overviewOpen: open,
      ...(open
        ? {
            rightSidebarOpen: false,
            rightSidebarMode: "menu" as const,
            browserPaneOpen: false,
            diffDrawerOpen: false,
            reviewDrawerOpen: false
          }
        : {})
    }),
  toggleBrowserPane: (url) =>
    set((s) => {
      const open = url ? true : !(s.rightSidebarOpen && s.rightSidebarMode === "browser");
      return {
        rightSidebarOpen: open,
        rightSidebarMode: open ? "browser" : "menu",
        overviewOpen: false,
        browserPaneOpen: open,
        browserUrl: url ?? s.browserUrl,
        diffDrawerOpen: false,
        reviewDrawerOpen: false
      };
    }),
  setBrowserUrl: (url) => set({ browserUrl: url }),
  toggleTerminalPane: () => set((s) => ({ terminalPaneOpen: !s.terminalPaneOpen })),
  openDiffDrawer: (file = null) => {
    set({
      rightSidebarOpen: true,
      rightSidebarMode: "diff",
      overviewOpen: false,
      diffDrawerOpen: true,
      reviewDrawerOpen: false,
      browserPaneOpen: false,
      selectedDiffFile: file
    });
    void get().refreshDiff(file);
  },
  closeDiffDrawer: () =>
    set({ rightSidebarMode: "menu", diffDrawerOpen: false }),
  closeReviewDrawer: () =>
    set({ rightSidebarMode: "menu", reviewDrawerOpen: false }),
  openSettings: (tab = "general") => set({ activeModal: "settings", settingsTab: tab, composerPopover: null }),
  openProjectSettings: (projectId) =>
    set({ activeModal: "settings", settingsTab: "project", activeSettingsProjectId: projectId, composerPopover: null }),
  setActiveModal: (modal) => set({ activeModal: modal, composerPopover: null }),
  setComposerPopover: (p) => set({ composerPopover: p }),
  setShowMetrics: (v) => set({ showMetrics: v }),
  toggleModelHidden: (modelId) =>
    set((s) => ({
      hiddenModelIds: s.hiddenModelIds.includes(modelId)
        ? s.hiddenModelIds.filter((id) => id !== modelId)
        : [...s.hiddenModelIds, modelId]
    })),

  setTheme: async (theme) => {
    const nextPrefs: UiPreferences = { ...get().uiPrefs, themeMode: theme };
    saveUiPrefs(nextPrefs);
    const resolved = applyUiPrefsToDom(nextPrefs);
    set({ theme: resolved, uiPrefs: nextPrefs });
    try {
      const { profile } = await babelApi.updateProfile({ theme });
      set({ profile });
    } catch {
      /* ignore */
    }
  },

  updateUiPrefs: (patch) => {
    const nextPrefs: UiPreferences = { ...get().uiPrefs, ...patch };
    saveUiPrefs(nextPrefs);
    const resolved = applyUiPrefsToDom(nextPrefs);
    set({
      uiPrefs: nextPrefs,
      theme: resolved,
      ...(patch.conversationSteps !== undefined ? { showMetrics: patch.conversationSteps === "verbose" } : {})
    });
    if (patch.themeMode && patch.themeMode !== "system") {
      void babelApi.updateProfile({ theme: patch.themeMode }).catch(() => {});
    }
  },

  setWorkspaceDir: async (dir) => {
    set({ workspaceDir: dir });
    try {
      const { profile } = await babelApi.updateProfile({ defaultWorkspaceDir: dir });
      set({ profile });
      await get().refreshWorkspace();
    } catch (err) {
      set({ errorBanner: err instanceof Error ? err.message : String(err) });
    }
  },

  refreshWorkspace: async () => {
    const dir = get().workspaceDir;
    if (!dir) return;
    try {
      const { git } = await babelApi.getWorkspace(dir);
      set({ workspaceGit: git });
    } catch {
      /* ignore */
    }
  },

  refreshDiff: async (file = null) => {
    const dir = get().workspaceDir;
    if (!dir) return;
    set({ selectedDiffFile: file, diffError: null });
    try {
      const { diff } = await babelApi.getDiff(dir, file);
      set({ workspaceDiff: diff });
    } catch (err) {
      set({ diffError: err instanceof Error ? err.message : String(err) });
    }
  },

  createNewSession: async (opts) => {
    const state = get();
    const filterProj =
      opts?.projectId !== undefined
        ? opts.projectId
        : state.selectedProjectFilter && state.selectedProjectFilter !== "none"
          ? state.selectedProjectFilter
          : undefined;
    const matchedProj = filterProj ? state.projects.find((p) => p.id === filterProj) : null;
    const { session } = await babelApi.createSession({
      workspaceDir: opts?.workspaceDir || matchedProj?.rootDir || state.workspaceDir,
      projectId: filterProj,
      modelId: matchedProj?.defaultModelId || state.selectedModelId,
      nodeId: opts?.nodeId || matchedProj?.nodeId || state.selectedNodeId || "local",
      effort: state.effort,
      permissionMode: matchedProj?.defaultPermissionMode || state.permissionMode
    });
    const nextHist = [...state.navHistory.slice(0, state.navIndex + 1), session.id];
    set({
      activeView: "chat",
      showArchivedSessions: false,
      sessions: [session, ...state.sessions],
      activeSessionId: session.id,
      selectedNodeId: session.nodeId,
      messages: [],
      navHistory: nextHist,
      navIndex: nextHist.length - 1,
      errorBanner: null
    });
    void get().refreshCheckpoints();
  },

  selectSession: async (id) => {
    const state = get();
    const { session, messages } = await babelApi.getSessionMessages(id);
    if (!session) return;
    let resolvedSession = session;
    if (session.unread) {
      try {
        const res = await babelApi.updateSession(id, { unread: false });
        resolvedSession = res.session;
      } catch {
        /* ignore */
      }
    }
    const isSame = state.navHistory[state.navIndex] === id;
    const nextHist = isSame ? state.navHistory : [...state.navHistory.slice(0, state.navIndex + 1), id];
    set((s) => ({
      activeView: "chat",
      activeSessionId: resolvedSession.id,
      sessions: s.sessions.map((item) => (item.id === id ? resolvedSession : item)),
      messages,
      selectedModelId: resolvedSession.modelId || state.selectedModelId,
      selectedNodeId: resolvedSession.nodeId || "local",
      effort: resolvedSession.effort,
      permissionMode: resolvedSession.permissionMode,
      workspaceDir: resolvedSession.workspaceDir || state.workspaceDir,
      navHistory: nextHist,
      navIndex: isSame ? state.navIndex : nextHist.length - 1,
      errorBanner: null
    }));
    void get().refreshWorkspace();
    void get().syncPendingPermissions(resolvedSession.id);
    void get().refreshCheckpoints();
  },

  renameSession: async (id, title) => {
    const { session } = await babelApi.updateSession(id, { title });
    set((s) => ({ sessions: s.sessions.map((item) => (item.id === id ? session : item)) }));
  },

  archiveSession: async (id) => {
    const { session } = await babelApi.updateSession(id, { archived: true });
    const nextSessions = get().sessions.map((item) => (item.id === id ? session : item));
    const wasActive = get().activeSessionId === id;
    set({ sessions: nextSessions });
    get().showToast(`Archived "${session.title}"`);
    if (wasActive && !get().showArchivedSessions) {
      const nextActive = nextSessions.find((s) => !s.archivedAt);
      if (nextActive) await get().selectSession(nextActive.id);
      else set({ activeSessionId: null, messages: [] });
    }
  },

  unarchiveSession: async (id) => {
    const { session } = await babelApi.updateSession(id, { archived: false });
    set((s) => ({ sessions: s.sessions.map((item) => (item.id === id ? session : item)) }));
    get().showToast(`Restored "${session.title}"`);
  },

  togglePinSession: async (id) => {
    const cur = get().sessions.find((s) => s.id === id);
    if (!cur) return;
    const { session } = await babelApi.updateSession(id, { pinned: !cur.pinned });
    set((s) => ({ sessions: s.sessions.map((item) => (item.id === id ? session : item)) }));
    get().showToast(session.pinned ? `Pinned "${session.title}"` : `Unpinned "${session.title}"`);
  },

  toggleUnreadSession: async (id) => {
    const cur = get().sessions.find((s) => s.id === id);
    if (!cur) return;
    const { session } = await babelApi.updateSession(id, { unread: !cur.unread });
    set((s) => ({ sessions: s.sessions.map((item) => (item.id === id ? session : item)) }));
  },

  forkSession: async (id) => {
    const { session, sessions } = await babelApi.forkSession(id);
    set({ sessions, showArchivedSessions: false });
    await get().selectSession(session.id);
    get().showToast(`Forked conversation`);
  },

  moveSessionToProject: async (id, projectId) => {
    const { session } = await babelApi.updateSession(id, { projectId });
    set((s) => ({ sessions: s.sessions.map((item) => (item.id === id ? session : item)) }));
    const projName = projectId ? get().projects.find((p) => p.id === projectId)?.name : null;
    get().showToast(projName ? `Moved to project "${projName}"` : "Removed from project");
  },

  copySessionTranscript: async (id) => {
    const { session, messages } = await babelApi.getSessionMessages(id);
    const header = `# ${session?.title ?? "Babel Conversation"}\n\n`;
    const body = messages
      .map((m) => `### ${m.role === "user" ? "User" : m.role === "assistant" ? "Babel" : "System"}\n\n${m.content}`)
      .join("\n\n---\n\n");
    await navigator.clipboard?.writeText(header + body);
    get().showToast("Copied transcript to clipboard");
  },

  deleteSession: async (id) => {
    await babelApi.deleteSession(id);
    const remaining = get().sessions.filter((s) => s.id !== id);
    const activeWasDeleted = get().activeSessionId === id;
    set((s) => ({ sessions: remaining, permissions: sessionPermissionsCleared(s.permissions, id) }));
    get().showToast("Conversation deleted");
    if (activeWasDeleted) {
      const nextActive = remaining.find((s) => (get().showArchivedSessions ? Boolean(s.archivedAt) : !s.archivedAt));
      if (nextActive) await get().selectSession(nextActive.id);
      else set({ activeSessionId: null, messages: [] });
    }
  },

  setSelectedProjectFilter: (projectId) => set({ selectedProjectFilter: projectId }),
  setShowArchivedSessions: (show) => set({ showArchivedSessions: show }),

  refreshProjects: async () => {
    const { projects } = await babelApi.listProjects();
    set({ projects });
  },

  saveProject: async (input) => {
    const { project, projects } = await babelApi.saveProject(input);
    set({ projects });
    get().showToast(`Added project "${project.name}"`);
    return project;
  },

  updateProject: async (id, patch) => {
    const { projects } = await babelApi.updateProject(id, patch);
    set({ projects });
    get().showToast("Project saved");
  },

  deleteProject: async (id) => {
    const { projects } = await babelApi.deleteProject(id);
    const { sessions } = await babelApi.listSessions();
    set((s) => ({
      projects,
      sessions,
      selectedProjectFilter: s.selectedProjectFilter === id ? null : s.selectedProjectFilter,
      activeSettingsProjectId: s.activeSettingsProjectId === id ? null : s.activeSettingsProjectId,
      settingsTab: s.activeSettingsProjectId === id ? "general" : s.settingsTab
    }));
    get().showToast("Project removed");
  },

  goBack: async () => {
    const { navIndex, navHistory } = get();
    if (navIndex > 0) {
      const nextIdx = navIndex - 1;
      set({ navIndex: nextIdx });
      await get().selectSession(navHistory[nextIdx]);
    }
  },

  goForward: async () => {
    const { navIndex, navHistory } = get();
    if (navIndex < navHistory.length - 1) {
      const nextIdx = navIndex + 1;
      set({ navIndex: nextIdx });
      await get().selectSession(navHistory[nextIdx]);
    }
  },

  setSelectedModelId: (id) => set({ selectedModelId: id }),
  setSelectedNodeId: (id) => set({ selectedNodeId: id }),
  setEffort: (e) => set({ effort: e }),
  setPermissionMode: (m) => set({ permissionMode: m }),
  setComposerDraft: (draft) => set({ composerDraft: draft }),
  dismissGuard: () => set({ guardResult: null }),

  redactDraftSecrets: () => {
    const { redacted } = redactSecrets(get().composerDraft);
    set({ composerDraft: redacted, guardResult: null });
  },

  sendPrompt: async (overrideText, opts) => {
    const state = get();
    const prompt = (overrideText ?? state.composerDraft).trim();
    if (!prompt || state.streaming.active) return;

    const model = state.manifest?.models.find((m) => m.id === state.selectedModelId);
    const policy = evaluateSendPolicy(prompt, model?.trustTier ?? "trusted");
    if (!policy.allowed || (policy.requiresConfirmation && !opts?.allowWithFindings)) {
      set({ guardResult: policy });
      return;
    }

    let sid = state.activeSessionId;
    if (!sid) {
      await get().createNewSession();
      sid = get().activeSessionId;
    }
    if (!sid) return;

    const optimisticUser: MessageRecord = {
      id: `local_${Date.now()}`,
      sessionId: sid,
      role: "user",
      content: prompt,
      thinking: "",
      modelId: null,
      runtime: null,
      toolCalls: [],
      usage: null,
      handoff: null,
      createdAt: new Date().toISOString()
    };

    set((s) => ({
      composerDraft: overrideText ? s.composerDraft : "",
      guardResult: null,
      errorBanner: null,
      messages: [...s.messages, optimisticUser],
      streaming: {
        active: true,
        sessionId: sid,
        startedAt: Date.now(),
        status: "connecting",
        statusDetail: "",
        thinking: "",
        text: "",
        toolCalls: [],
        subagents: []
      }
    }));

    try {
      await babelApi.streamSse(
        `/api/sessions/${encodeURIComponent(sid)}/turns`,
        {
          prompt,
          modelId: get().selectedModelId,
          effort: get().effort,
          permissionMode: get().permissionMode,
          nodeId: get().selectedNodeId,
          allowWithFindings: opts?.allowWithFindings === true,
          // The Desktop shows permission requests and answers them, so the turn may ask.
          interactivePermissions: true
        },
        (ev) => {
          if (ev.type === "status") {
            set((s) => ({ streaming: { ...s.streaming, status: ev.status, statusDetail: ev.detail ?? "" } }));
          } else if (ev.type === "thinking.delta") {
            set((s) => ({ streaming: { ...s.streaming, thinking: s.streaming.thinking + ev.text } }));
          } else if (ev.type === "text.delta") {
            set((s) => ({ streaming: { ...s.streaming, text: s.streaming.text + ev.text } }));
          } else if (ev.type === "tool.start") {
            set((s) => ({
              streaming: {
                ...s.streaming,
                toolCalls: [...s.streaming.toolCalls, { callId: ev.callId, name: ev.name, inputSummary: ev.inputSummary }]
              }
            }));
          } else if (ev.type === "tool.end") {
            set((s) => ({
              streaming: {
                ...s.streaming,
                toolCalls: s.streaming.toolCalls.map((c) =>
                  c.callId === ev.callId
                    ? { ...c, ok: ev.ok, durationMs: ev.durationMs, outputSummary: ev.outputSummary }
                    : c
                )
              }
            }));
          } else if (ev.type === "subagent.progress") {
            set((s) => {
              const exists = s.streaming.subagents.some((a) => a.taskId === ev.taskId);
              const subagents = exists
                ? s.streaming.subagents.map((a) => (a.taskId === ev.taskId ? ev : a))
                : [...s.streaming.subagents, ev];
              return { streaming: { ...s.streaming, subagents } };
            });
          } else if (ev.type === "permission.request" || ev.type === "permission.resolved") {
            get().receivePermissionEvent(ev);
          } else if (ev.type === "error") {
            set({ errorBanner: ev.message });
          } else if (ev.type === "message.saved") {
            set((s) => ({ messages: [...s.messages, ev.message] }));
          }
        }
      );

      // The stream ended with the turn, and a turn that ended waits for nothing any more.
      set({ permissions: sessionPermissionsCleared(get().permissions, sid) });

      const [{ sessions }, { messages }] = await Promise.all([
        babelApi.listSessions(),
        babelApi.getSessionMessages(sid)
      ]);
      set({ sessions, messages, streaming: initialStreaming });
      void get().refreshWorkspace();
      void get().refreshPlaybooks();
      void get().refreshCheckpoints();
    } catch (err) {
      set({
        streaming: initialStreaming,
        errorBanner: err instanceof Error ? err.message : String(err)
      });
      // A stream that broke says nothing about the turn: the daemon's list does.
      void get().syncPendingPermissions(sid);
      void get().refreshCheckpoints();
    }
  },

  cancelActiveTurn: async () => {
    const sid = get().streaming.sessionId;
    if (sid) await babelApi.abortSession(sid).catch(() => {});
    set({ streaming: initialStreaming });
    // The abort refuses what the turn still waited for; the daemon's list says what is left.
    if (sid) void get().syncPendingPermissions(sid);
  },

  receivePermissionEvent: (event) => {
    const before = get().permissions;
    const permissions = applyPermissionEvent(before, event);
    if (permissions === before) return;
    set({ permissions });
    if (event.type !== "permission.request") return;
    // A request of the Desktop's own turn shows in the conversation of that turn. When another
    // conversation is open, say where the answer is needed.
    const state = get();
    if (state.streaming.active && state.streaming.sessionId === event.sessionId && state.activeSessionId !== event.sessionId) {
      const title = state.sessions.find((s) => s.id === event.sessionId)?.title;
      state.showToast(title ? `"${title}" is waiting for your approval` : "A conversation is waiting for your approval");
    }
  },

  syncPendingPermissions: async (sessionId) => {
    const knownBefore = pendingPermissionsFor(get().permissions, sessionId).map((request) => request.requestId);
    try {
      const pending = await babelApi.listPendingPermissions(sessionId);
      set((s) => ({ permissions: permissionsReconciled(s.permissions, sessionId, pending, knownBefore) }));
    } catch {
      /* The list is fetched again when the session is opened or the event socket reconnects. */
    }
  },

  resolvePermission: async (sessionId, requestId, decision) => {
    try {
      const answered = await babelApi.resolvePermission(sessionId, requestId, decision);
      set((s) => ({ permissions: permissionSettled(s.permissions, sessionId, requestId) }));
      if (!answered) get().showToast("That request was already answered, or its turn has ended");
    } catch (err) {
      set({ errorBanner: err instanceof Error ? err.message : String(err) });
    }
  },

  setReviewerModelId: (id) => set((s) => ({ dualReview: { ...s.dualReview, reviewerModelId: id } })),

  runDualReview: async () => {
    const sid = get().activeSessionId;
    if (!sid) return;
    const reviewer = get().dualReview.reviewerModelId || get().selectedModelId;
    set({
      rightSidebarOpen: true,
      rightSidebarMode: "review",
      overviewOpen: false,
      reviewDrawerOpen: true,
      diffDrawerOpen: false,
      browserPaneOpen: false,
      dualReview: { active: true, reviewerModelId: reviewer, text: "", error: null }
    });
    try {
      await babelApi.streamSse(`/api/sessions/${encodeURIComponent(sid)}/review`, { reviewerModelId: reviewer }, (ev) => {
        if (ev.type === "text.delta") {
          set((s) => ({ dualReview: { ...s.dualReview, text: s.dualReview.text + ev.text } }));
        } else if (ev.type === "error") {
          set((s) => ({ dualReview: { ...s.dualReview, error: ev.message } }));
        }
      });
      set((s) => ({ dualReview: { ...s.dualReview, active: false } }));
    } catch (err) {
      set((s) => ({
        dualReview: { ...s.dualReview, active: false, error: err instanceof Error ? err.message : String(err) }
      }));
    }
  },

  handoffToModel: async (targetModelId) => {
    const sid = get().activeSessionId;
    if (!sid) return;
    const { session } = await babelApi.handoffSession(sid, targetModelId);
    const { messages } = await babelApi.getSessionMessages(sid);
    set((s) => ({
      selectedModelId: targetModelId,
      activeModal: null,
      messages,
      sessions: s.sessions.map((item) => (item.id === sid ? session : item))
    }));
    get().showToast(`Transferred context to ${targetModelId}`);
  },

  compactActiveSession: async () => {
    const sid = get().activeSessionId;
    if (!sid) return;
    try {
      const { session, compactedMessages } = await babelApi.compactSession(sid);
      if (compactedMessages === 0) {
        get().showToast("Nothing to compact yet");
        return;
      }
      const { messages } = await babelApi.getSessionMessages(sid);
      set((s) => ({
        sessions: s.sessions.map((item) => (item.id === sid ? session : item)),
        // Another conversation may have been opened while the request ran.
        ...(s.activeSessionId === sid ? { messages } : {})
      }));
      get().showToast(`Compacted ${compactedMessages} ${compactedMessages === 1 ? "message" : "messages"} into a summary`);
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err));
    }
  },

  refreshCheckpoints: async () => {
    const sid = get().activeSessionId;
    const question = ++checkpointQuestions;
    if (!sid) {
      set({ checkpoints: createCheckpointAvailability() });
      return;
    }
    let answer: CheckpointAvailability;
    try {
      answer = checkpointAvailabilityFrom(sid, await babelApi.getCheckpoints(sid));
    } catch {
      answer = checkpointAvailabilityUnknown(sid);
    }
    // Another conversation may have been opened while the request ran.
    if (question === checkpointQuestions && get().activeSessionId === sid) set({ checkpoints: answer });
  },

  undoActiveSession: async () => {
    const sid = get().activeSessionId;
    if (!sid) return;
    const before = get().checkpoints;
    // Neither action is offered while the files are being restored.
    checkpointQuestions += 1;
    set({ checkpoints: createCheckpointAvailability() });
    try {
      const result = await babelApi.undoSession(sid);
      const state = get();
      const viewed = state.activeSessionId === sid;
      // The prompt of the reverted turn goes back into the composer, to be edited or sent again,
      // unless something is being written there or another conversation was opened meanwhile.
      const composerDraft = viewed ? draftAfterUndo(state.composerDraft, result.restoredPrompt) : state.composerDraft;
      const promptRestored = composerDraft !== state.composerDraft;
      if (viewed) checkpointQuestions += 1;
      set({
        composerDraft,
        ...(promptRestored ? { composerFocusRequests: state.composerFocusRequests + 1 } : {}),
        ...(viewed ? { checkpoints: checkpointAvailabilityAfter(before, sid, result) } : {})
      });
      state.showToast(describeRestore("undo", result.changedFiles, promptRestored));
      void state.refreshWorkspace();
    } catch (err) {
      // What a failed restore reports has to stay readable, which a toast does not.
      set({ errorBanner: err instanceof Error ? err.message : String(err) });
      void get().refreshCheckpoints();
    }
  },

  redoActiveSession: async () => {
    const sid = get().activeSessionId;
    if (!sid) return;
    const before = get().checkpoints;
    checkpointQuestions += 1;
    set({ checkpoints: createCheckpointAvailability() });
    try {
      const result = await babelApi.redoSession(sid);
      if (get().activeSessionId === sid) {
        checkpointQuestions += 1;
        set({ checkpoints: checkpointAvailabilityAfter(before, sid, result) });
      }
      get().showToast(describeRestore("redo", result.changedFiles));
      void get().refreshWorkspace();
    } catch (err) {
      set({ errorBanner: err instanceof Error ? err.message : String(err) });
      void get().refreshCheckpoints();
    }
  },

  refreshLibrary: async (q = "") => {
    const { items } = await babelApi.listLibrary(q);
    set({ libraryItems: items });
  },

  saveCodeToLibrary: async (input) => {
    await babelApi.saveLibraryItem({
      title: input.title,
      code: input.code,
      language: input.language || "tsx",
      framework: input.language === "tsx" || input.language === "jsx" ? "react" : input.language || "code",
      tags: input.tags ?? [input.language || "snippet", "saved-from-chat"]
    });
    await get().refreshLibrary();
    get().showToast(`Saved "${input.title}" to Living Library`);
  },

  refreshPlaybooks: async () => {
    const { playbooks, toolNotes } = await babelApi.listPlaybooks();
    set({ playbooks, toolNotes });
  },

  rememberRule: async (title, rule, scope = "global") => {
    await babelApi.savePlaybook({
      title,
      rule,
      scope,
      scopeTarget: scope === "workspace" ? get().workspaceDir : null
    });
    await get().refreshPlaybooks();
    get().showToast(`Remembered rule: ${title}`);
  },

  refreshModules: async () => {
    const res = await babelApi.listModules();
    set({
      modules: res.modules,
      userModulesDir: res.userModulesDir,
      knowledgeSources: res.knowledgeSources,
      automationSinks: res.sinks
    });
  },

  refreshNodes: async () => {
    const { nodes } = await babelApi.listNodes();
    set({ nodes });
  },

  refreshAutomations: async () => {
    const { automations, runs } = await babelApi.listAutomations();
    set({ automations, automationRuns: runs });
  },

  setCloudStatus: (cloud) => {
    set({ cloud });
    void get().refreshVoiceConfig();
  },
  setLiveVoiceOpen: (open) => set({ liveVoiceOpen: open }),
  refreshVoiceConfig: async () => {
    try {
      const { voice } = await babelApi.getVoiceConfig();
      set({ voiceConfig: voice });
    } catch {
      /* ignore */
    }
  },
  updateVoiceConfig: async (patch) => {
    const { voice } = await babelApi.updateVoiceConfig(patch);
    set({ voiceConfig: voice });
  },
  appendVoiceTranscript: async (userText, assistantText, modelId) => {
    let sid = get().activeSessionId;
    if (!sid) {
      const state = get();
      const { session } = await babelApi.createSession({
        workspaceDir: state.workspaceDir || "",
        nodeId: state.selectedNodeId,
        modelId: state.selectedModelId,
        effort: state.effort,
        permissionMode: state.permissionMode
      });
      sid = session.id;
      set((s) => ({ sessions: [session, ...s.sessions], activeSessionId: session.id }));
    }
    const res = await babelApi.appendVoiceTranscript(sid, { userText, assistantText, modelId });
    if (get().activeSessionId === sid) {
      set({ messages: res.messages });
    }
  }
}));
