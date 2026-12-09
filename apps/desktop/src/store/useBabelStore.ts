import type {
  AutomationRun,
  AutomationSpec,
  BootstrapManifest,
  EffortLevel,
  LibraryItem,
  ModuleSummary,
  PermissionMode,
  PlaybookRule,
  RemoteNodeRecord,
  SecretFinding,
  ToolLearningNote,
  WorkspaceGitInfo
} from "@babel-harness/contracts";
import { evaluateSendPolicy, redactSecrets } from "@babel-harness/secret-guard";
import { create } from "zustand";
import { babelApi, type CloudStatus, type MessageRecord, type SessionRecord, type StoredToolCall, type UserProfile } from "../lib/api";

export type PrimaryView = "chat" | "library" | "automations" | "nodes" | "modules";
export type SettingsTab = "general" | "appearance" | "providers" | "models" | "environment" | "modules" | "account";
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
  composerPopover: null | "models" | "effort" | "mode" | "node";

  workspaceDir: string;
  workspaceGit: WorkspaceGitInfo | null;
  workspaceDiff: string;
  selectedDiffFile: string | null;
  diffError: string | null;

  sessions: SessionRecord[];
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
  guardResult: GuardState | null;
  errorBanner: string | null;
  toastMessage: string | null;

  streaming: StreamingState;
  dualReview: DualReviewState;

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

  createNewSession: (opts?: { nodeId?: string; workspaceDir?: string }) => Promise<void>;
  selectSession: (id: string) => Promise<void>;
  renameSession: (id: string, title: string) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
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
  runDualReview: () => Promise<void>;
  setReviewerModelId: (id: string) => void;
  handoffToModel: (targetModelId: string) => Promise<void>;

  refreshLibrary: (q?: string) => Promise<void>;
  saveCodeToLibrary: (input: { title: string; code: string; language: string; tags?: string[] }) => Promise<void>;
  refreshPlaybooks: () => Promise<void>;
  rememberRule: (title: string, rule: string, scope?: "global" | "workspace" | "domain") => Promise<void>;
  refreshModules: () => Promise<void>;
  refreshNodes: () => Promise<void>;
  refreshAutomations: () => Promise<void>;
  setCloudStatus: (cloud: CloudStatus) => void;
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

export const useBabelStore = create<BabelStore>((set, get) => ({
  initialized: false,
  loadingBootstrap: false,
  manifest: null,
  profile: null,
  cloud: null,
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
  composerPopover: null,

  workspaceDir: "",
  workspaceGit: null,
  workspaceDiff: "",
  selectedDiffFile: null,
  diffError: null,

  sessions: [],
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
  guardResult: null,
  errorBanner: null,
  toastMessage: null,

  streaming: initialStreaming,
  dualReview: { active: false, reviewerModelId: "", text: "", error: null },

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
      const [{ manifest, profile, cloud }, { sessions }, libRes, pbRes, modRes, autoRes] = await Promise.all([
        babelApi.bootstrap(),
        babelApi.listSessions(),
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
        theme: resolvedTheme,
        uiPrefs: mergedPrefs,
        workspaceDir,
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
      if (sessions.length > 0) {
        void get().selectSession(sessions[0].id);
      }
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
      const { manifest, profile, cloud } = await babelApi.bootstrap();
      const curModel = get().selectedModelId;
      const validCur = manifest.models.some((m) => m.id === curModel);
      set({
        manifest,
        profile,
        cloud,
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
    const { session } = await babelApi.createSession({
      workspaceDir: opts?.workspaceDir || state.workspaceDir,
      modelId: state.selectedModelId,
      nodeId: opts?.nodeId || state.selectedNodeId || "local",
      effort: state.effort,
      permissionMode: state.permissionMode
    });
    const nextHist = [...state.navHistory.slice(0, state.navIndex + 1), session.id];
    set({
      activeView: "chat",
      sessions: [session, ...state.sessions],
      activeSessionId: session.id,
      selectedNodeId: session.nodeId,
      messages: [],
      navHistory: nextHist,
      navIndex: nextHist.length - 1,
      errorBanner: null
    });
  },

  selectSession: async (id) => {
    const state = get();
    const { session, messages } = await babelApi.getSessionMessages(id);
    if (!session) return;
    const isSame = state.navHistory[state.navIndex] === id;
    const nextHist = isSame ? state.navHistory : [...state.navHistory.slice(0, state.navIndex + 1), id];
    set({
      activeView: "chat",
      activeSessionId: session.id,
      messages,
      selectedModelId: session.modelId || state.selectedModelId,
      selectedNodeId: session.nodeId || "local",
      effort: session.effort,
      permissionMode: session.permissionMode,
      workspaceDir: session.workspaceDir || state.workspaceDir,
      navHistory: nextHist,
      navIndex: isSame ? state.navIndex : nextHist.length - 1,
      errorBanner: null
    });
    void get().refreshWorkspace();
  },

  renameSession: async (id, title) => {
    const { session } = await babelApi.updateSession(id, { title });
    set((s) => ({ sessions: s.sessions.map((item) => (item.id === id ? session : item)) }));
  },

  deleteSession: async (id) => {
    await babelApi.deleteSession(id);
    const remaining = get().sessions.filter((s) => s.id !== id);
    const activeWasDeleted = get().activeSessionId === id;
    set({ sessions: remaining });
    if (activeWasDeleted) {
      if (remaining[0]) await get().selectSession(remaining[0].id);
      else set({ activeSessionId: null, messages: [] });
    }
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
          allowWithFindings: opts?.allowWithFindings === true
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
          } else if (ev.type === "error") {
            set({ errorBanner: ev.message });
          } else if (ev.type === "message.saved") {
            set((s) => ({ messages: [...s.messages, ev.message] }));
          }
        }
      );

      const [{ sessions }, { messages }] = await Promise.all([
        babelApi.listSessions(),
        babelApi.getSessionMessages(sid)
      ]);
      set({ sessions, messages, streaming: initialStreaming });
      void get().refreshWorkspace();
      void get().refreshPlaybooks();
    } catch (err) {
      set({
        streaming: initialStreaming,
        errorBanner: err instanceof Error ? err.message : String(err)
      });
    }
  },

  cancelActiveTurn: async () => {
    const sid = get().streaming.sessionId;
    if (sid) await babelApi.abortSession(sid).catch(() => {});
    set({ streaming: initialStreaming });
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

  setCloudStatus: (cloud) => set({ cloud })
}));
