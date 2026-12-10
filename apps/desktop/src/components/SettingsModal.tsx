import type { PermissionMode, ProviderKind, ProviderProtocol } from "@babel-harness/contracts";
import {
  ArchiveRestore,
  Briefcase,
  Check,
  ChevronDown,
  Cloud,
  FolderPlus,
  KeyRound,
  LogOut,
  Monitor,
  Moon,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Sun,
  Trash2,
  Wrench,
  X
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { babelApi, formatRelativeTime, prettifyModelLabel } from "../lib/api";
import {
  useBabelStore,
  type ContrastMode,
  type ConversationStepMode,
  type DarkPreset,
  type QueuedMessageMode,
  type SendKeyMode,
  type SettingsTab,
  type ThemeMode
} from "../store/useBabelStore";
import { AnchoredPopover } from "./AnchoredPopover";
import { PERMISSION_OPTIONS } from "./PermissionPicker";
import { Switch } from "./Switch";

const PROVIDER_KIND_OPTIONS: Array<{
  kind: ProviderKind;
  label: string;
  protocol: ProviderProtocol;
  defaultBaseUrl: string;
}> = [
  { kind: "anthropic", label: "Anthropic", protocol: "anthropic", defaultBaseUrl: "https://api.anthropic.com" },
  { kind: "openai", label: "OpenAI", protocol: "openai", defaultBaseUrl: "https://api.openai.com/v1" },
  { kind: "openrouter", label: "OpenRouter", protocol: "openai", defaultBaseUrl: "https://openrouter.ai/api/v1" },
  { kind: "xai", label: "xAI (Grok)", protocol: "openai", defaultBaseUrl: "https://api.x.ai/v1" },
  { kind: "moonshot", label: "Moonshot (Kimi)", protocol: "openai", defaultBaseUrl: "https://api.moonshot.cn/v1" },
  { kind: "ollama", label: "Ollama (Local)", protocol: "openai", defaultBaseUrl: "http://127.0.0.1:11434/v1" },
  { kind: "custom-gateway", label: "Custom Gateway (CCR / LiteLLM)", protocol: "openai", defaultBaseUrl: "http://127.0.0.1:4000/v1" },
  { kind: "claude-code", label: "Claude Code CLI", protocol: "cli", defaultBaseUrl: "" }
];

const DARK_PRESET_META: Record<DarkPreset, { label: string; bgHex: string }> = {
  obsidian: { label: "Default Dark", bgHex: "#0D0E11" },
  pitch: { label: "Pitch Black", bgHex: "#070708" },
  slate: { label: "Midnight Slate", bgHex: "#0F131A" }
};

const SEARCH_INDEX: Array<{ tab: SettingsTab; label: string; keywords: string }> = [
  { tab: "general", label: "Interface Layout", keywords: "general layout focused software engineering workspace" },
  { tab: "general", label: "Permissions (Local & Remote)", keywords: "permissions computer remote review auto full turbo" },
  { tab: "general", label: "Input Box (Send Key & Queue)", keywords: "enter ctrl+enter queued messages send immediately composer" },
  { tab: "appearance", label: "Theme & Dark Presets", keywords: "appearance theme dark light system pitch obsidian slate background" },
  { tab: "appearance", label: "Contrast & Font Size", keywords: "contrast strong font size geist 13px 14px 15px" },
  { tab: "appearance", label: "Conversation Steps & Metrics", keywords: "chat verbose steps execution metrics tokens latency" },
  { tab: "voice", label: "Voice Dictation & Gemini Live", keywords: "voice dictation mic microphone audio transcribe gemini live conversation speech key" },
  { tab: "providers", label: "Providers & API Keys (CCR / BYOK)", keywords: "providers ccr anthropic openai openrouter ollama gateway api key tls ca" },
  { tab: "models", label: "Models Catalog & Visibility", keywords: "models claude gpt kimi grok default hide show" },
  { tab: "environment", label: "Browser & Remote Nodes", keywords: "environment browser url nodes relay contabo ssh" },
  { tab: "modules", label: "Installed Modules & Plugins", keywords: "modules plugins sdk packs knowledge sources" },
  { tab: "project", label: "Projects & Archived Conversations", keywords: "projects folder workspace instructions archived conversations restore" },
  { tab: "account", label: "Account, Plans & Cloud Sync", keywords: "account login pro plus plan sync invite stripe hub" }
];

function SettingGroup({
  title,
  subtitle,
  children
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
}) {
  return (
    <section className="space-y-2.5">
      <div>
        <h3 className="text-[13px] font-medium text-ink-1">{title}</h3>
        {subtitle && <p className="mt-0.5 text-[12px] text-ink-3">{subtitle}</p>}
      </div>
      <div className="divide-y divide-hairline overflow-hidden rounded-[12px] border border-hairline bg-surface-1/55">
        {children}
      </div>
    </section>
  );
}

function SettingRow({
  title,
  description,
  control
}: {
  title: string;
  description?: string;
  control: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-6 px-4 py-3.5">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium leading-[18px] text-ink-1">{title}</div>
        {description && <div className="mt-0.5 text-[12px] leading-[16px] text-ink-3">{description}</div>}
      </div>
      <div className="shrink-0">{control}</div>
    </div>
  );
}

function SegmentedPill<T extends string>({
  options,
  value,
  onChange
}: {
  options: Array<{ value: T; label: ReactNode; ariaLabel?: string }>;
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="inline-flex items-center rounded-full border border-hairline bg-canvas/85 p-0.5">
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-label={opt.ariaLabel}
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
            className={`flex h-7 items-center justify-center rounded-full px-3 text-[12px] font-medium transition-colors ${
              active
                ? "bg-surface-3 text-ink-1 shadow-capsule"
                : "text-ink-3 hover:text-ink-1"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

function PillDropdown<T extends string>({
  value,
  options,
  onChange,
  minWidth = 148,
  ariaLabel
}: {
  value: T;
  options: Array<{ value: T; label: string; description?: string }>;
  onChange: (v: T) => void;
  minWidth?: number;
  ariaLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const current = options.find((o) => o.value === value) ?? options[0];

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        style={{ minWidth }}
        className="flex h-8 items-center justify-between gap-2 rounded-full border border-hairline bg-surface-2/80 px-3.5 text-[12px] font-medium text-ink-1 transition-colors hover:border-strong hover:bg-surface-2"
      >
        <span className="truncate">{current?.label}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-3" strokeWidth={1.7} />
      </button>
      <AnchoredPopover
        open={open}
        anchorRef={triggerRef}
        onClose={() => setOpen(false)}
        width={Math.max(minWidth + 56, 220)}
        preferDownward
        maxHeight={280}
        ariaLabel={ariaLabel}
      >
        <div role="listbox" className="space-y-0.5 p-1.5">
          {options.map((opt) => {
            const selected = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={selected}
                onClick={() => {
                  setOpen(false);
                  onChange(opt.value);
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-ctl px-2.5 py-2 text-left transition-colors ${
                  selected ? "bg-surface-2 text-ink-1" : "text-ink-2 hover:bg-hover hover:text-ink-1"
                }`}
              >
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-ink-1">{opt.label}</div>
                  {opt.description && <div className="mt-0.5 text-[11px] text-ink-3">{opt.description}</div>}
                </div>
                {selected && <Check className="h-3.5 w-3.5 shrink-0 text-ink-1" />}
              </button>
            );
          })}
        </div>
      </AnchoredPopover>
    </>
  );
}

export function SettingsModal() {
  const activeModal = useBabelStore((s) => s.activeModal);
  const settingsTab = useBabelStore((s) => s.settingsTab);
  const activeSettingsProjectId = useBabelStore((s) => s.activeSettingsProjectId);
  const openSettings = useBabelStore((s) => s.openSettings);
  const openProjectSettings = useBabelStore((s) => s.openProjectSettings);
  const setActiveModal = useBabelStore((s) => s.setActiveModal);
  const setActiveView = useBabelStore((s) => s.setActiveView);
  const profile = useBabelStore((s) => s.profile);
  const cloud = useBabelStore((s) => s.cloud);
  const setCloudStatus = useBabelStore((s) => s.setCloudStatus);
  const refreshLibrary = useBabelStore((s) => s.refreshLibrary);
  const refreshPlaybooks = useBabelStore((s) => s.refreshPlaybooks);
  const refreshModules = useBabelStore((s) => s.refreshModules);
  const manifest = useBabelStore((s) => s.manifest);
  const modules = useBabelStore((s) => s.modules);
  const nodes = useBabelStore((s) => s.nodes);
  const projects = useBabelStore((s) => s.projects);
  const sessions = useBabelStore((s) => s.sessions);
  const saveProject = useBabelStore((s) => s.saveProject);
  const updateProject = useBabelStore((s) => s.updateProject);
  const deleteProject = useBabelStore((s) => s.deleteProject);
  const unarchiveSession = useBabelStore((s) => s.unarchiveSession);
  const deleteSession = useBabelStore((s) => s.deleteSession);
  const moveSessionToProject = useBabelStore((s) => s.moveSessionToProject);
  const selectSession = useBabelStore((s) => s.selectSession);
  const browserUrl = useBabelStore((s) => s.browserUrl);
  const setBrowserUrl = useBabelStore((s) => s.setBrowserUrl);
  const workspaceDir = useBabelStore((s) => s.workspaceDir);
  const setWorkspaceDir = useBabelStore((s) => s.setWorkspaceDir);
  const uiPrefs = useBabelStore((s) => s.uiPrefs);
  const updateUiPrefs = useBabelStore((s) => s.updateUiPrefs);
  const showMetrics = useBabelStore((s) => s.showMetrics);
  const setShowMetrics = useBabelStore((s) => s.setShowMetrics);
  const hiddenModelIds = useBabelStore((s) => s.hiddenModelIds);
  const toggleModelHidden = useBabelStore((s) => s.toggleModelHidden);
  const selectedModelId = useBabelStore((s) => s.selectedModelId);
  const setSelectedModelId = useBabelStore((s) => s.setSelectedModelId);
  const refreshBootstrap = useBabelStore((s) => s.refreshBootstrap);
  const voiceConfig = useBabelStore((s) => s.voiceConfig);
  const refreshVoiceConfig = useBabelStore((s) => s.refreshVoiceConfig);
  const updateVoiceConfig = useBabelStore((s) => s.updateVoiceConfig);
  const showToast = useBabelStore((s) => s.showToast);

  const [searchQuery, setSearchQuery] = useState("");
  const [modelSearch, setModelSearch] = useState("");
  const [browserUrlDraft, setBrowserUrlDraft] = useState(browserUrl);
  const [voiceKeyDraft, setVoiceKeyDraft] = useState("");
  const [voiceBusy, setVoiceBusy] = useState(false);

  // Project editor & add-project state
  const [addingRailProject, setAddingRailProject] = useState(false);
  const [newRailProjectPath, setNewRailProjectPath] = useState("");
  const [projNameDraft, setProjNameDraft] = useState("");
  const [projDirDraft, setProjDirDraft] = useState("");
  const [projInstructionsDraft, setProjInstructionsDraft] = useState("");
  const [projNodeDraft, setProjNodeDraft] = useState("local");
  const [projPermDraft, setProjPermDraft] = useState<string>("__inherit__");
  const [projModelDraft, setProjModelDraft] = useState<string>("__inherit__");
  const [projSaving, setProjSaving] = useState(false);

  // Providers form state
  const [addingProvider, setAddingProvider] = useState(false);
  const [provKind, setProvKind] = useState<ProviderKind>("anthropic");
  const [provName, setProvName] = useState("Anthropic");
  const [provProtocol, setProvProtocol] = useState<ProviderProtocol>("anthropic");
  const [provBaseUrl, setProvBaseUrl] = useState("https://api.anthropic.com");
  const [provApiKey, setProvApiKey] = useState("");
  const [provCaCert, setProvCaCert] = useState("");
  const [provModels, setProvModels] = useState("");
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; detail: string }>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  // Babel Cloud Account & Plans state
  const [authMode, setAuthMode] = useState<"login" | "register">("login");
  const [authEmail, setAuthEmail] = useState("");
  const [authPass, setAuthPass] = useState("");
  const [authName, setAuthName] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [cloudBusy, setCloudBusy] = useState(false);
  const [showAdvancedHub, setShowAdvancedHub] = useState(false);
  const [hubUrlDraft, setHubUrlDraft] = useState("");

  useEffect(() => {
    setBrowserUrlDraft(browserUrl);
  }, [browserUrl]);

  useEffect(() => {
    if (activeModal === "settings" && settingsTab === "voice" && !voiceConfig) {
      void refreshVoiceConfig();
    }
  }, [activeModal, settingsTab, voiceConfig, refreshVoiceConfig]);

  const activeProject = useMemo(
    () =>
      settingsTab === "project" && activeSettingsProjectId && activeSettingsProjectId !== "__unassigned__"
        ? projects.find((p) => p.id === activeSettingsProjectId) ?? null
        : null,
    [settingsTab, activeSettingsProjectId, projects]
  );

  useEffect(() => {
    if (!activeProject) return;
    setProjNameDraft(activeProject.name);
    setProjDirDraft(activeProject.rootDir);
    setProjInstructionsDraft(activeProject.instructions);
    setProjNodeDraft(activeProject.nodeId || "local");
    setProjPermDraft(activeProject.defaultPermissionMode ?? "__inherit__");
    setProjModelDraft(activeProject.defaultModelId ?? "__inherit__");
  }, [activeProject]);

  useEffect(() => {
    if (activeModal !== "settings") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setActiveModal(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeModal, setActiveModal]);

  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return SEARCH_INDEX.filter(
      (item) => item.label.toLowerCase().includes(q) || item.keywords.includes(q)
    );
  }, [searchQuery]);

  const groupedModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    const list = (manifest?.models ?? []).filter(
      (m) => !q || m.label.toLowerCase().includes(q) || m.provider.toLowerCase().includes(q) || m.id.toLowerCase().includes(q)
    );
    const map = new Map<string, typeof list>();
    for (const m of list) {
      const group = map.get(m.provider) ?? [];
      group.push(m);
      map.set(m.provider, group);
    }
    return Array.from(map.entries());
  }, [manifest?.models, modelSearch]);

  if (activeModal !== "settings") return null;

  const permissionDropdownOptions = PERMISSION_OPTIONS.map((o) => ({
    value: o.id,
    label: o.id === "ask" ? "Request Review" : o.id === "auto" ? "Auto-Approve" : o.id === "full" ? "Turbo (Full)" : "Plan Only",
    description: o.description
  }));

  const updateLocalMode = async (mode: PermissionMode) => {
    await babelApi.updateProfile({ permissionMode: mode });
    await refreshBootstrap();
    showToast(`Local permission mode updated`);
  };

  const handleSelectKind = (kind: ProviderKind) => {
    const preset = PROVIDER_KIND_OPTIONS.find((p) => p.kind === kind)!;
    setProvKind(kind);
    setProvName(preset.label);
    setProvProtocol(preset.protocol);
    setProvBaseUrl(preset.defaultBaseUrl);
  };

  const handleSaveProvider = async () => {
    if (!provName.trim()) return;
    setBusyId("new");
    try {
      const models = provModels
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      await babelApi.upsertProvider({
        name: provName.trim(),
        kind: provKind,
        protocol: provProtocol,
        baseUrl: provBaseUrl.trim(),
        apiKey: provApiKey.trim(),
        caCertPath: provCaCert.trim() || undefined,
        defaultModels: models.length > 0 ? models : undefined
      });
      await refreshBootstrap();
      setAddingProvider(false);
      setProvApiKey("");
      setProvCaCert("");
      setProvModels("");
      showToast(`Provider "${provName.trim()}" saved locally`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleTestProvider = async (id: string) => {
    setBusyId(id);
    try {
      const res = await babelApi.testProvider(id);
      setTestResults((prev) => ({ ...prev, [id]: res }));
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteProvider = async (id: string) => {
    await babelApi.deleteProvider(id);
    await refreshBootstrap();
    showToast("Provider removed");
  };

  const handleCloudAuth = async () => {
    if (!authEmail.trim() || !authPass) return;
    setCloudBusy(true);
    try {
      const res =
        authMode === "register"
          ? await babelApi.cloudRegister(authEmail.trim(), authPass, authName.trim() || authEmail.split("@")[0])
          : await babelApi.cloudLogin(authEmail.trim(), authPass);
      setCloudStatus(res.cloud);
      setAuthPass("");
      showToast(`Signed in as ${res.cloud.account?.name ?? authEmail}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setCloudBusy(false);
    }
  };

  const handleRedeemInvite = async () => {
    if (!inviteCode.trim()) return;
    setCloudBusy(true);
    try {
      const { cloud: next } = await babelApi.cloudRedeem(inviteCode.trim());
      setCloudStatus(next);
      setInviteCode("");
      showToast(`Activated Babel ${next.account?.plan.toUpperCase() ?? "Plan"}!`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setCloudBusy(false);
    }
  };

  const handleCloudSync = async () => {
    setCloudBusy(true);
    try {
      const res = await babelApi.cloudSync();
      setCloudStatus(res.cloud);
      await Promise.all([refreshLibrary(), refreshPlaybooks()]);
      showToast(`Synced ${res.pushedLibrary} components & ${res.pushedPlaybooks} rules`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setCloudBusy(false);
    }
  };

  const handleUpgrade = async (plan: "plus" | "pro") => {
    setCloudBusy(true);
    try {
      const res = await babelApi.cloudCheckout(plan);
      if (res.checkoutUrl) {
        window.open(res.checkoutUrl, "_blank", "noopener,noreferrer");
      } else {
        showToast(res.message || "Redeem an invite code or configure Stripe on Babel Cloud.");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setCloudBusy(false);
    }
  };

  const handleAddProjectFromRail = async () => {
    if (window.babelDesktop?.pickFolder) {
      const picked = await window.babelDesktop.pickFolder();
      if (!picked) return;
      const proj = await saveProject({ rootDir: picked });
      openProjectSettings(proj.id);
      return;
    }
    setNewRailProjectPath(workspaceDir || "");
    setAddingRailProject((v) => !v);
  };

  const handleSaveProjectEdits = async () => {
    if (!activeProject) return;
    setProjSaving(true);
    try {
      await updateProject(activeProject.id, {
        name: projNameDraft.trim() || activeProject.name,
        rootDir: projDirDraft.trim() || activeProject.rootDir,
        instructions: projInstructionsDraft,
        nodeId: projNodeDraft,
        defaultPermissionMode: projPermDraft === "__inherit__" ? null : (projPermDraft as PermissionMode),
        defaultModelId: projModelDraft === "__inherit__" ? null : projModelDraft
      });
    } finally {
      setProjSaving(false);
    }
  };

  const primaryTabs: Array<{ id: SettingsTab; label: string }> = [
    { id: "general", label: "General" },
    { id: "appearance", label: "Appearance" },
    { id: "voice", label: "Voice" },
    { id: "models", label: "Models" },
    { id: "providers", label: "Providers" },
    { id: "environment", label: "Environment" },
    { id: "modules", label: "Modules" }
  ];

  const pageMeta: Record<SettingsTab, { title: string; subtitle: string }> = {
    general: { title: "General", subtitle: "Configure agent execution, permissions, and input behavior." },
    appearance: { title: "Appearance", subtitle: "Configure Babel's visual theme, contrast, and display preferences." },
    voice: { title: "Voice & Live Audio", subtitle: "Configure Gemini API key, microphone dictation, and real-time voice conversations." },
    models: { title: "Models", subtitle: "Manage discovered models, defaults, and composer visibility." },
    providers: { title: "Providers", subtitle: "Manage locally encrypted BYOK API keys, gateways, and custom CA certs." },
    environment: { title: "Environment", subtitle: "Configure Embedded Browser defaults and paired Babel Nodes." },
    modules: { title: "Modules", subtitle: "Enable or disable built-in and community SDK extensions." },
    account: { title: "Account & Plans", subtitle: "Manage your Babel Cloud session, sync, and managed Relay capacity." },
    project: activeProject
      ? { title: activeProject.name, subtitle: activeProject.rootDir }
      : {
          title: "Conversations",
          subtitle: "Manage conversations not linked to a project and restore archived threads."
        }
  };

  const archivedSessions = sessions.filter((s) => Boolean(s.archivedAt));
  const unassignedSessions = sessions.filter((s) => !s.archivedAt && !s.projectId);

  const displayName = cloud?.account?.name || profile?.name || "Anthony Sforzin";
  const displayEmail = cloud?.account?.email || "Local workspace";
  const remoteNodes = nodes.filter((n) => !n.isLocal);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-scrim p-5 backdrop-blur-[2px]"
      onClick={() => setActiveModal(null)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        className="anim-modal-in flex h-[min(700px,88vh)] w-[min(960px,94vw)] overflow-hidden rounded-[16px] border border-strong bg-canvas shadow-overlay select-none"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Left Settings Rail */}
        <aside className="flex w-[228px] shrink-0 flex-col border-r border-hairline bg-surface-1/85">
          {/* Search settings pill */}
          <div className="p-3 pb-2">
            <div className="flex h-8.5 items-center gap-2 rounded-full border border-hairline bg-surface-2/75 px-3 transition-colors focus-within:border-strong">
              <Search className="h-3.5 w-3.5 shrink-0 text-ink-3" strokeWidth={1.7} />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search settings"
                className="min-w-0 flex-1 bg-transparent text-[12.5px] text-ink-1 placeholder:text-ink-3 focus:outline-none"
              />
              {searchQuery && (
                <button type="button" onClick={() => setSearchQuery("")} className="text-ink-3 hover:text-ink-1">
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>

          {/* Navigation list (or live search results) */}
          <div className="flex-1 overflow-y-auto px-2.5 py-2">
            {searchQuery.trim() ? (
              <div className="space-y-1">
                <div className="px-2 pb-1 text-[11px] font-medium text-ink-3">Matches</div>
                {searchMatches.length === 0 ? (
                  <div className="px-2 py-2 text-[12px] text-ink-3">No matching settings.</div>
                ) : (
                  searchMatches.map((m) => (
                    <button
                      key={`${m.tab}-${m.label}`}
                      type="button"
                      onClick={() => {
                        openSettings(m.tab);
                        setSearchQuery("");
                      }}
                      className="flex w-full flex-col rounded-ctl px-2.5 py-1.5 text-left hover:bg-hover"
                    >
                      <span className="text-[12.5px] font-medium text-ink-1">{m.label}</span>
                      <span className="text-[11px] capitalize text-ink-3">{m.tab}</span>
                    </button>
                  ))
                )}
              </div>
            ) : (
              <>
                <div className="px-2.5 pb-1.5 text-[11px] font-medium text-ink-3">Settings</div>
                <nav className="space-y-0.5">
                  {primaryTabs.map((t) => {
                    const active = settingsTab === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => openSettings(t.id)}
                        className={`flex h-8.5 w-full items-center rounded-ctl px-2.5 text-[13px] transition-colors ${
                          active
                            ? "bg-surface-2 font-medium text-ink-1 shadow-capsule"
                            : "text-ink-2 hover:bg-hover hover:text-ink-1"
                        }`}
                      >
                        {t.label}
                      </button>
                    );
                  })}
                </nav>

                {/* Projects Section (matching Antigravity / Codex workspace anchors) */}
                <div className="mt-5 flex items-center justify-between px-2.5 pb-1.5">
                  <span className="text-[11px] font-medium text-ink-3">Projects</span>
                  <button
                    type="button"
                    title="Add Project"
                    aria-label="Add Project"
                    onClick={() => void handleAddProjectFromRail()}
                    className="flex h-5 w-5 items-center justify-center rounded-tiny text-ink-3 hover:bg-hover hover:text-ink-1"
                  >
                    <Plus className="h-3.5 w-3.5" strokeWidth={1.8} />
                  </button>
                </div>

                {addingRailProject && (
                  <div className="mb-2 px-1.5">
                    <input
                      type="text"
                      autoFocus
                      value={newRailProjectPath}
                      onChange={(e) => setNewRailProjectPath(e.target.value)}
                      placeholder="Folder path..."
                      onKeyDown={async (e) => {
                        if (e.key === "Enter" && newRailProjectPath.trim()) {
                          const proj = await saveProject({ rootDir: newRailProjectPath.trim() });
                          setAddingRailProject(false);
                          openProjectSettings(proj.id);
                        } else if (e.key === "Escape") {
                          setAddingRailProject(false);
                        }
                      }}
                      className="babel-input h-7.5 w-full px-2 text-[11.5px]"
                    />
                  </div>
                )}

                <div className="space-y-0.5">
                  {projects.length === 0 ? (
                    <div className="px-2.5 py-1 text-[12px] text-ink-3">No projects yet</div>
                  ) : (
                    projects.map((p) => {
                      const active = settingsTab === "project" && activeSettingsProjectId === p.id;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => openProjectSettings(p.id)}
                          className={`flex h-8 w-full items-center justify-between rounded-ctl px-2.5 text-[13px] transition-colors ${
                            active
                              ? "bg-surface-2 font-medium text-ink-1 shadow-capsule"
                              : "text-ink-2 hover:bg-hover hover:text-ink-1"
                          }`}
                        >
                          <span className="truncate">{p.name}</span>
                        </button>
                      );
                    })
                  )}
                </div>

                <div className="mt-5 px-2.5 pb-1.5 text-[11px] font-medium text-ink-3">Not in Project</div>
                <div className="space-y-0.5">
                  <button
                    type="button"
                    onClick={() => openProjectSettings("__unassigned__")}
                    className={`flex h-8 w-full items-center justify-between rounded-ctl px-2.5 text-[13px] transition-colors ${
                      settingsTab === "project" && activeSettingsProjectId === "__unassigned__"
                        ? "bg-surface-2 font-medium text-ink-1 shadow-capsule"
                        : "text-ink-2 hover:bg-hover hover:text-ink-1"
                    }`}
                  >
                    <span>Conversations</span>
                    {archivedSessions.length > 0 && (
                      <span className="text-[11px] text-ink-3 tabular-nums">{archivedSessions.length}</span>
                    )}
                  </button>
                </div>

                <div className="mt-5 px-2.5 pb-1.5 text-[11px] font-medium text-ink-3">Workspace</div>
                <div className="space-y-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setActiveModal(null);
                      setActiveView("nodes");
                    }}
                    className="flex h-8 w-full items-center justify-between rounded-ctl px-2.5 text-[13px] text-ink-2 hover:bg-hover hover:text-ink-1"
                  >
                    <span>Babel Nodes</span>
                    {remoteNodes.length > 0 && (
                      <span className="text-[11px] text-ink-3 tabular-nums">{remoteNodes.length}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveModal(null);
                      setActiveView("library");
                    }}
                    className="flex h-8 w-full items-center rounded-ctl px-2.5 text-[13px] text-ink-2 hover:bg-hover hover:text-ink-1"
                  >
                    Living Library
                  </button>
                </div>

                <div className="mt-5 px-2.5 pb-1.5 text-[11px] font-medium text-ink-3">Account</div>
                <button
                  type="button"
                  onClick={() => openSettings("account")}
                  className={`flex h-8.5 w-full items-center justify-between rounded-ctl px-2.5 text-[13px] transition-colors ${
                    settingsTab === "account"
                      ? "bg-surface-2 font-medium text-ink-1 shadow-capsule"
                      : "text-ink-2 hover:bg-hover hover:text-ink-1"
                  }`}
                >
                  <span>Account &amp; Plans</span>
                  {cloud?.signedIn && cloud.account && (
                    <span className="text-[10px] font-semibold uppercase text-accent">{cloud.account.plan}</span>
                  )}
                </button>
              </>
            )}
          </div>

          {/* Bottom User Profile Row (matching reference rail footer) */}
          <div className="border-t border-hairline p-2.5">
            <button
              type="button"
              onClick={() => openSettings("account")}
              className={`flex w-full items-center gap-2.5 rounded-ctl px-2 py-2 text-left transition-colors ${
                settingsTab === "account" ? "bg-surface-2/80" : "hover:bg-hover"
              }`}
            >
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-surface-3 text-[11px] font-semibold text-ink-1 ring-1 ring-white/10">
                {displayName.slice(0, 2).toUpperCase()}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-[12.5px] font-medium text-ink-1">{displayName}</span>
                </div>
                <div className="truncate text-[11px] text-ink-3">{displayEmail}</div>
              </div>
            </button>
          </div>
        </aside>

        {/* Right Settings Content Pane */}
        <div className="relative flex min-w-0 flex-1 flex-col bg-canvas">
          <button
            type="button"
            aria-label="Close settings"
            onClick={() => setActiveModal(null)}
            className="absolute right-4 top-4 z-10 flex h-8 w-8 items-center justify-center rounded-ctl text-ink-3 transition-colors hover:bg-hover hover:text-ink-1"
          >
            <X className="h-4 w-4" strokeWidth={1.7} />
          </button>

          <div className="flex-1 overflow-y-auto px-9 py-8">
            <div className="mx-auto max-w-[620px] space-y-7">
              {/* Page Title Header */}
              <div>
                <h2 className="text-[20px] font-semibold leading-[26px] tracking-[-0.02em] text-ink-1">
                  {pageMeta[settingsTab].title}
                </h2>
                <p className="mt-1 text-[13px] text-ink-3">{pageMeta[settingsTab].subtitle}</p>
              </div>

              {/* ===================== GENERAL ===================== */}
              {settingsTab === "general" && (
                <>
                  <section className="space-y-2.5">
                    <h3 className="text-[13px] font-medium text-ink-1">Interface Layout</h3>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <button
                        type="button"
                        onClick={() => updateUiPrefs({ interfaceLayout: "focused" })}
                        className={`flex flex-col items-start rounded-[12px] border p-4 text-left transition-colors ${
                          uiPrefs.interfaceLayout === "focused"
                            ? "border-accent/65 bg-accent/[0.08]"
                            : "border-hairline bg-surface-1/50 hover:border-strong hover:bg-surface-1/80"
                        }`}
                      >
                        <Briefcase className="h-4 w-4 text-ink-2" strokeWidth={1.6} />
                        <div className="mt-3 text-[13.5px] font-medium text-ink-1">Knowledge Work</div>
                        <p className="mt-1 text-[12px] leading-[17px] text-ink-3">
                          Streamlined interface focused on research, writing, and everyday workflows.
                        </p>
                      </button>

                      <button
                        type="button"
                        onClick={() => updateUiPrefs({ interfaceLayout: "engineering" })}
                        className={`flex flex-col items-start rounded-[12px] border p-4 text-left transition-colors ${
                          uiPrefs.interfaceLayout === "engineering"
                            ? "border-accent/65 bg-accent/[0.08]"
                            : "border-hairline bg-surface-1/50 hover:border-strong hover:bg-surface-1/80"
                        }`}
                      >
                        <Wrench className="h-4 w-4 text-ink-2" strokeWidth={1.6} />
                        <div className="mt-3 text-[13.5px] font-medium text-ink-1">Software Engineering</div>
                        <p className="mt-1 text-[12px] leading-[17px] text-ink-3">
                          Full interface for coding, diffs, embedded browser, terminal, and remote nodes.
                        </p>
                      </button>
                    </div>
                  </section>

                  <SettingGroup
                    title="Permissions"
                    subtitle="Configure what the agent can do automatically in local and remote conversations."
                  >
                    <SettingRow
                      title="This computer"
                      description="Controls the actions the agent can take on your host machine."
                      control={
                        <PillDropdown
                          value={profile?.permissionMode ?? "ask"}
                          options={permissionDropdownOptions}
                          onChange={(v) => void updateLocalMode(v)}
                          ariaLabel="Local computer permissions"
                        />
                      }
                    />
                    <SettingRow
                      title="Remote"
                      description="Controls default permissions for paired Babel Nodes."
                      control={
                        <PillDropdown
                          value={uiPrefs.remotePermissionMode}
                          options={permissionDropdownOptions}
                          onChange={(v) => updateUiPrefs({ remotePermissionMode: v })}
                          ariaLabel="Remote node permissions"
                        />
                      }
                    />
                  </SettingGroup>

                  <SettingGroup title="Input Box">
                    <SettingRow
                      title="Queued messages"
                      description="Configure when follow-up messages are delivered while an agent is streaming."
                      control={
                        <SegmentedPill<QueuedMessageMode>
                          value={uiPrefs.queuedMessages}
                          onChange={(v) => updateUiPrefs({ queuedMessages: v })}
                          options={[
                            { value: "queue", label: "Queue" },
                            { value: "immediate", label: "Send Immediately" }
                          ]}
                        />
                      }
                    />
                    <SettingRow
                      title="Send message"
                      description="Choose which key sends a message in the chat composer."
                      control={
                        <SegmentedPill<SendKeyMode>
                          value={uiPrefs.sendKey}
                          onChange={(v) => updateUiPrefs({ sendKey: v })}
                          options={[
                            { value: "enter", label: "Enter" },
                            { value: "ctrl-enter", label: "Ctrl+Enter" }
                          ]}
                        />
                      }
                    />
                  </SettingGroup>

                  <SettingGroup title="Workspace">
                    <SettingRow
                      title="Default workspace directory"
                      description={workspaceDir || "No workspace selected yet"}
                      control={
                        <button
                          type="button"
                          onClick={async () => {
                            if (window.babelDesktop?.pickFolder) {
                              const picked = await window.babelDesktop.pickFolder();
                              if (picked) await setWorkspaceDir(picked);
                            } else {
                              showToast("Workspace picker is native in Babel Desktop Electron.");
                            }
                          }}
                          className="h-8 rounded-full border border-hairline bg-surface-2/80 px-3.5 text-[12px] font-medium text-ink-1 hover:border-strong hover:bg-surface-2"
                        >
                          Change
                        </button>
                      }
                    />
                  </SettingGroup>
                </>
              )}

              {/* ===================== APPEARANCE ===================== */}
              {settingsTab === "appearance" && (
                <>
                  <SettingGroup title="Chat">
                    <SettingRow
                      title="Conversation steps"
                      description="Choose how much detail is shown during a conversation."
                      control={
                        <SegmentedPill<ConversationStepMode>
                          value={uiPrefs.conversationSteps}
                          onChange={(v) => updateUiPrefs({ conversationSteps: v })}
                          options={[
                            { value: "default", label: "Default" },
                            { value: "verbose", label: "Verbose" }
                          ]}
                        />
                      }
                    />
                    <SettingRow
                      title="Show execution metrics"
                      description="Display model name, token usage, and latency beneath replies."
                      control={
                        <Switch checked={showMetrics} onChange={setShowMetrics} ariaLabel="Show execution metrics" />
                      }
                    />
                  </SettingGroup>

                  <SettingGroup title="Appearance">
                    <SettingRow
                      title="Theme"
                      control={
                        <SegmentedPill<ThemeMode>
                          value={uiPrefs.themeMode}
                          onChange={(v) => updateUiPrefs({ themeMode: v })}
                          options={[
                            { value: "system", ariaLabel: "System theme", label: <Monitor className="h-3.5 w-3.5" /> },
                            { value: "light", ariaLabel: "Light theme", label: <Sun className="h-3.5 w-3.5" /> },
                            { value: "dark", ariaLabel: "Dark theme", label: <Moon className="h-3.5 w-3.5" /> }
                          ]}
                        />
                      }
                    />
                    <SettingRow
                      title="Contrast"
                      control={
                        <SegmentedPill<ContrastMode>
                          value={uiPrefs.contrast}
                          onChange={(v) => updateUiPrefs({ contrast: v })}
                          options={[
                            { value: "default", label: "Default" },
                            { value: "strong", label: "Strong" }
                          ]}
                        />
                      }
                    />
                    <SettingRow
                      title="Font"
                      control={
                        <span className="inline-flex h-8 items-center rounded-full border border-hairline bg-surface-2/80 px-3.5 text-[12px] font-medium text-ink-2">
                          Geist Variable
                        </span>
                      }
                    />
                    <SettingRow
                      title="Font size"
                      control={
                        <PillDropdown
                          value={String(uiPrefs.fontSize)}
                          minWidth={96}
                          ariaLabel="Font size"
                          options={[
                            { value: "13", label: "13px" },
                            { value: "14", label: "14px" },
                            { value: "15", label: "15px" }
                          ]}
                          onChange={(v) => updateUiPrefs({ fontSize: Number(v) as 13 | 14 | 15 })}
                        />
                      }
                    />
                  </SettingGroup>

                  <SettingGroup title="Dark Theme">
                    <SettingRow
                      title="Preset"
                      control={
                        <PillDropdown<DarkPreset>
                          value={uiPrefs.darkPreset}
                          minWidth={154}
                          ariaLabel="Dark theme preset"
                          options={[
                            { value: "obsidian", label: "Default Dark", description: "Obsidian (#0D0E11)" },
                            { value: "pitch", label: "Pitch Black", description: "OLED deep (#070708)" },
                            { value: "slate", label: "Midnight Slate", description: "Cool ink (#0F131A)" }
                          ]}
                          onChange={(v) => updateUiPrefs({ darkPreset: v })}
                        />
                      }
                    />
                    <SettingRow
                      title="Background"
                      control={
                        <div className="inline-flex h-8 items-center gap-2 rounded-full border border-hairline bg-surface-2/80 px-3 text-[12px] text-ink-1 tabular-nums">
                          <span
                            className="h-3.5 w-3.5 rounded-[4px] border border-strong"
                            style={{ backgroundColor: DARK_PRESET_META[uiPrefs.darkPreset].bgHex }}
                          />
                          <span className="text-ink-3">#</span>
                          <span>{DARK_PRESET_META[uiPrefs.darkPreset].bgHex.replace("#", "")}</span>
                        </div>
                      }
                    />
                  </SettingGroup>
                </>
              )}

              {/* ===================== VOICE ===================== */}
              {settingsTab === "voice" && (
                <>
                  <SettingGroup
                    title="Gemini API Credentials"
                    subtitle="Stored locally in Babel's encrypted vault and used exclusively for speech dictation and Live Voice."
                  >
                    <SettingRow
                      title="API key status"
                      description={
                        voiceConfig?.hasApiKey
                          ? voiceConfig.keySource === "vault"
                            ? `Configured in encrypted vault (${voiceConfig.keyHint || "saved"}).`
                            : `Loaded from environment variable (${voiceConfig.keyHint || "GEMINI_API_KEY"}).`
                          : "No Gemini API key configured yet. Paste a key restricted to the Generative Language API."
                      }
                      control={
                        <div className="flex items-center gap-2">
                          <span
                            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${
                              voiceConfig?.hasApiKey
                                ? "border border-emerald-500/30 bg-emerald-500/10 text-emerald-400"
                                : "border border-hairline bg-surface-2 text-ink-3"
                            }`}
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${
                                voiceConfig?.hasApiKey ? "bg-emerald-400" : "bg-ink-3"
                              }`}
                            />
                            {voiceConfig?.hasApiKey ? "Connected" : "Not set"}
                          </span>
                          {voiceConfig?.keySource === "vault" && (
                            <button
                              type="button"
                              disabled={voiceBusy}
                              onClick={async () => {
                                setVoiceBusy(true);
                                try {
                                  await updateVoiceConfig({ clearApiKey: true });
                                } finally {
                                  setVoiceBusy(false);
                                }
                              }}
                              className="h-7 rounded-full border border-hairline px-2.5 text-[11.5px] text-ink-2 transition-colors hover:border-red-500/40 hover:text-red-400 disabled:opacity-45"
                            >
                              Clear
                            </button>
                          )}
                        </div>
                      }
                    />
                    <div className="flex items-center gap-2.5 px-4 py-3.5">
                      <KeyRound className="h-4 w-4 shrink-0 text-ink-3" strokeWidth={1.7} />
                      <input
                        type="password"
                        value={voiceKeyDraft}
                        onChange={(e) => setVoiceKeyDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && voiceKeyDraft.trim() && !voiceBusy) {
                            e.preventDefault();
                            setVoiceBusy(true);
                            void updateVoiceConfig({ apiKey: voiceKeyDraft.trim() })
                              .then(() => setVoiceKeyDraft(""))
                              .finally(() => setVoiceBusy(false));
                          }
                        }}
                        placeholder={
                          voiceConfig?.hasApiKey
                            ? "Paste a new AIza... key to replace the stored key"
                            : "AIza... (Google AI Studio / GCP Generative Language key)"
                        }
                        className="h-8.5 min-w-0 flex-1 rounded-ctl border border-hairline bg-surface-2/70 px-3 text-[12.5px] text-ink-1 placeholder:text-ink-3 focus:border-strong focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={voiceBusy || !voiceKeyDraft.trim()}
                        onClick={async () => {
                          if (!voiceKeyDraft.trim()) return;
                          setVoiceBusy(true);
                          try {
                            await updateVoiceConfig({ apiKey: voiceKeyDraft.trim() });
                            setVoiceKeyDraft("");
                          } finally {
                            setVoiceBusy(false);
                          }
                        }}
                        className="h-8.5 shrink-0 rounded-full bg-ink-1 px-4 text-[12px] font-medium text-canvas transition-opacity hover:opacity-90 disabled:opacity-40"
                      >
                        {voiceBusy ? "Saving..." : "Save key"}
                      </button>
                    </div>
                  </SettingGroup>

                  <SettingGroup
                    title="Dictation"
                    subtitle="Tap the mic button in the composer or press Ctrl+Shift+M to dictate directly into your prompt."
                  >
                    <SettingRow
                      title="Transcription model"
                      description="Fast Gemini audio model used to transcribe recorded clips."
                      control={
                        <PillDropdown<string>
                          value={voiceConfig?.dictationModel ?? "gemini-flash-lite-latest"}
                          minWidth={210}
                          ariaLabel="Dictation model"
                          options={(
                            voiceConfig?.availableDictationModels ?? [
                              {
                                id: "gemini-flash-lite-latest",
                                label: "Gemini Flash-Lite (Fastest)",
                                description: "Sub-second transcription, ultra low cost."
                              }
                            ]
                          ).map((m) => ({ value: m.id, label: m.label, description: m.description }))}
                          onChange={(v) => void updateVoiceConfig({ dictationModel: v })}
                        />
                      }
                    />
                    <SettingRow
                      title="Clean punctuation & dev terms"
                      description="Automatically punctuate sentences, fix technical names (API, Docker, TypeScript), and trim filler words."
                      control={
                        <Switch
                          checked={voiceConfig?.dictationClean ?? true}
                          onChange={(next) => void updateVoiceConfig({ dictationClean: next })}
                          ariaLabel="Clean punctuation and technical terms"
                        />
                      }
                    />
                    <SettingRow
                      title="Shortcuts"
                      description="Start or stop dictation hands-free, or discard a clip mid-recording."
                      control={
                        <div className="flex items-center gap-1.5 text-[11px] text-ink-2">
                          <kbd className="rounded-[5px] border border-hairline bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-ink-1">
                            Ctrl+Shift+M
                          </kbd>
                          <span className="text-ink-3">toggle</span>
                          <kbd className="ml-1 rounded-[5px] border border-hairline bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-ink-1">
                            Esc
                          </kbd>
                          <span className="text-ink-3">cancel</span>
                        </div>
                      }
                    />
                  </SettingGroup>

                  <SettingGroup
                    title="Live Voice Conversation"
                    subtitle="Full-duplex real-time voice dialogue with native 24 kHz speech, instant barge-in, and automatic context compression."
                  >
                    <SettingRow
                      title="Live audio model"
                      description="Gemini bidirectional native-audio model used for real-time voice sessions."
                      control={
                        <PillDropdown<string>
                          value={voiceConfig?.liveModel ?? "gemini-4-live"}
                          minWidth={210}
                          ariaLabel="Live Voice model"
                          options={(
                            voiceConfig?.availableLiveModels ?? [
                              {
                                id: "gemini-4-live",
                                label: "Gemini 4 Live (Recommended)",
                                description: "Natural 24 kHz voice, lowest token footprint."
                              }
                            ]
                          ).map((m) => ({ value: m.id, label: m.label, description: m.description }))}
                          onChange={(v) => void updateVoiceConfig({ liveModel: v })}
                        />
                      }
                    />
                    <SettingRow
                      title="Voice preset"
                      description="Timbre used when Babel speaks back. You can also switch voices mid-call."
                      control={
                        <PillDropdown<string>
                          value={voiceConfig?.liveVoice ?? "Aoede"}
                          minWidth={176}
                          ariaLabel="Live Voice preset"
                          options={(
                            voiceConfig?.availableVoices ?? [
                              { id: "Aoede", label: "Aoede", description: "Warm, natural, expressive" }
                            ]
                          ).map((v) => ({ value: v.id, label: v.label, description: v.description }))}
                          onChange={(v) => void updateVoiceConfig({ liveVoice: v })}
                        />
                      }
                    />
                    <SettingRow
                      title="Long-session compression"
                      description="Sliding-window audio context compression stays enabled automatically so long conversations do not spike token costs."
                      control={
                        <span className="rounded-full border border-hairline bg-surface-2 px-2.5 py-1 text-[11px] font-medium text-ink-2">
                          Always on
                        </span>
                      }
                    />
                  </SettingGroup>
                </>
              )}

              {/* ===================== MODELS ===================== */}
              {settingsTab === "models" && (
                <div className="space-y-5">
                  <div className="flex h-9 items-center gap-2 rounded-full border border-hairline bg-surface-1/70 px-3.5 focus-within:border-strong">
                    <Search className="h-3.5 w-3.5 text-ink-3" />
                    <input
                      type="text"
                      value={modelSearch}
                      onChange={(e) => setModelSearch(e.target.value)}
                      placeholder="Filter models by name or provider..."
                      className="min-w-0 flex-1 bg-transparent text-[13px] text-ink-1 placeholder:text-ink-3 focus:outline-none"
                    />
                  </div>

                  {groupedModels.length === 0 ? (
                    <div className="rounded-[12px] border border-hairline bg-surface-1/50 p-6 text-center text-[13px] text-ink-3">
                      No models match your filter. Add a provider under Providers.
                    </div>
                  ) : (
                    groupedModels.map(([providerName, list]) => (
                      <SettingGroup key={providerName} title={`${providerName} (${list.length})`}>
                        {list.map((m) => {
                          const visible = !hiddenModelIds.includes(m.id);
                          const isDefault = selectedModelId === m.id;
                          return (
                            <div key={m.id} className="flex items-center justify-between gap-4 px-4 py-3">
                              <div className="min-w-0">
                                <div className="flex items-center gap-2">
                                  <span className="truncate text-[13px] font-medium text-ink-1">{prettifyModelLabel(m.label)}</span>
                                  {isDefault && (
                                    <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[10px] font-medium text-accent">
                                      Active
                                    </span>
                                  )}
                                </div>
                                <div className="mt-0.5 truncate text-[11px] text-ink-3">{m.id}</div>
                              </div>
                              <div className="flex shrink-0 items-center gap-2.5">
                                {!isDefault && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setSelectedModelId(m.id);
                                      void babelApi.updateProfile({ defaultModelId: m.id });
                                      showToast(`Default model set to ${m.label}`);
                                    }}
                                    className="h-7 rounded-full border border-hairline px-2.5 text-[11px] text-ink-2 hover:border-strong hover:text-ink-1"
                                  >
                                    Use
                                  </button>
                                )}
                                <Switch checked={visible} onChange={() => toggleModelHidden(m.id)} ariaLabel={`Toggle ${m.label}`} />
                              </div>
                            </div>
                          );
                        })}
                      </SettingGroup>
                    ))
                  )}
                </div>
              )}

              {/* ===================== PROVIDERS ===================== */}
              {settingsTab === "providers" && (
                <div className="space-y-5">
                  <div className="flex items-center justify-between gap-4">
                    <p className="text-[12.5px] leading-[18px] text-ink-3">
                      API keys are encrypted locally with AES-256-GCM in SQLite and never leave your machine.
                    </p>
                    <button
                      type="button"
                      onClick={() => setAddingProvider((v) => !v)}
                      className="flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-cta-bg px-3.5 text-[12px] font-medium text-cta-fg hover:bg-cta-hover"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>Add Provider</span>
                    </button>
                  </div>

                  {addingProvider && (
                    <div className="space-y-3 rounded-[12px] border border-strong bg-surface-1 p-4">
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <label className="space-y-1 text-[12px] text-ink-2">
                          <span>Provider Type</span>
                          <select
                            value={provKind}
                            onChange={(e) => handleSelectKind(e.target.value as ProviderKind)}
                            className="babel-input h-9 w-full px-2.5 text-[13px]"
                          >
                            {PROVIDER_KIND_OPTIONS.map((p) => (
                              <option key={p.kind} value={p.kind} className="bg-surface-3 text-ink-1">
                                {p.label}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="space-y-1 text-[12px] text-ink-2">
                          <span>Display Name</span>
                          <input value={provName} onChange={(e) => setProvName(e.target.value)} className="babel-input h-9 w-full px-3 text-[13px]" />
                        </label>
                      </div>

                      {provKind === "custom-gateway" && (
                        <label className="block space-y-1 text-[12px] text-ink-2">
                          <span>Wire Protocol</span>
                          <select
                            value={provProtocol}
                            onChange={(e) => setProvProtocol(e.target.value as ProviderProtocol)}
                            className="babel-input h-9 w-full px-2.5 text-[13px]"
                          >
                            <option value="openai" className="bg-surface-3">OpenAI Compatible (/v1/chat/completions)</option>
                            <option value="anthropic" className="bg-surface-3">Anthropic Messages (/v1/messages)</option>
                          </select>
                        </label>
                      )}

                      {provProtocol !== "cli" && (
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <label className="space-y-1 text-[12px] text-ink-2">
                            <span>Base URL</span>
                            <input value={provBaseUrl} onChange={(e) => setProvBaseUrl(e.target.value)} className="babel-input h-9 w-full px-3 text-[13px]" />
                          </label>
                          <label className="space-y-1 text-[12px] text-ink-2">
                            <span>API Key {provKind === "ollama" ? "(optional)" : ""}</span>
                            <input
                              type="password"
                              value={provApiKey}
                              onChange={(e) => setProvApiKey(e.target.value)}
                              placeholder="sk-..."
                              className="babel-input h-9 w-full px-3 text-[13px]"
                            />
                          </label>
                        </div>
                      )}

                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <label className="space-y-1 text-[12px] text-ink-2">
                          <span>Custom Model IDs (comma-separated)</span>
                          <input
                            value={provModels}
                            onChange={(e) => setProvModels(e.target.value)}
                            placeholder="Optional — auto-discovered by default"
                            className="babel-input h-9 w-full px-3 text-[13px]"
                          />
                        </label>
                        <label className="space-y-1 text-[12px] text-ink-2">
                          <span>Custom CA Cert Path (optional)</span>
                          <input
                            value={provCaCert}
                            onChange={(e) => setProvCaCert(e.target.value)}
                            placeholder="e.g. C:\Users\...\ca.pem"
                            className="babel-input h-9 w-full px-3 text-[13px]"
                          />
                        </label>
                      </div>

                      <div className="flex justify-end gap-2 pt-1">
                        <button type="button" onClick={() => setAddingProvider(false)} className="h-8 rounded-full px-3 text-[12px] text-ink-2 hover:bg-hover">
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={busyId === "new"}
                          onClick={() => void handleSaveProvider()}
                          className="h-8 rounded-full bg-cta-bg px-4 text-[12px] font-medium text-cta-fg"
                        >
                          Save Provider
                        </button>
                      </div>
                    </div>
                  )}

                  <SettingGroup title="Connected Providers">
                    {(manifest?.providers ?? []).length === 0 ? (
                      <div className="p-6 text-center text-[13px] text-ink-3">
                        No providers configured yet. Click Add Provider to connect CCR, Anthropic, OpenAI, or Ollama.
                      </div>
                    ) : (
                      (manifest?.providers ?? []).map((p) => {
                        const testRes = testResults[p.id];
                        return (
                          <div key={p.id} className="px-4 py-3.5">
                            <div className="flex items-center justify-between gap-3">
                              <div className="min-w-0">
                                <div className="flex items-center gap-2">
                                  <Plug className="h-3.5 w-3.5 text-ink-2" />
                                  <span className="text-[13px] font-medium text-ink-1">{p.name}</span>
                                  <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[10px] text-ink-3">{p.kind}</span>
                                  {p.apiKeyHint && <span className="text-[11px] text-ink-3">{p.apiKeyHint}</span>}
                                </div>
                                <div className="mt-1 truncate text-[12px] text-ink-3">{p.baseUrl || "Local CLI runtime"}</div>
                              </div>
                              <div className="flex shrink-0 items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={busyId === p.id}
                                  onClick={() => void handleTestProvider(p.id)}
                                  className="flex h-7 items-center gap-1.5 rounded-full border border-hairline px-3 text-[12px] text-ink-2 hover:border-strong hover:text-ink-1"
                                >
                                  <RefreshCw className={`h-3 w-3 ${busyId === p.id ? "animate-spin" : ""}`} />
                                  <span>Test</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteProvider(p.id)}
                                  aria-label={`Remove ${p.name}`}
                                  className="flex h-7 w-7 items-center justify-center rounded-full text-ink-3 hover:bg-hover hover:text-danger"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </div>
                            {testRes && (
                              <div className={`mt-2 text-[12px] ${testRes.ok ? "text-success" : "text-danger"}`}>
                                {testRes.detail}
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </SettingGroup>
                </div>
              )}

              {/* ===================== ENVIRONMENT ===================== */}
              {settingsTab === "environment" && (
                <>
                  <SettingGroup title="Embedded Browser">
                    <SettingRow
                      title="Default preview URL"
                      description="Initial URL loaded when you open Browser from the Right Sidebar."
                      control={
                        <div className="flex items-center gap-2">
                          <input
                            value={browserUrlDraft}
                            onChange={(e) => setBrowserUrlDraft(e.target.value)}
                            className="babel-input h-8 w-[200px] px-3 text-[12px]"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              setBrowserUrl(browserUrlDraft.trim() || "http://127.0.0.1:5173");
                              showToast("Saved default browser URL");
                            }}
                            className="h-8 rounded-full border border-hairline bg-surface-2 px-3 text-[12px] font-medium text-ink-1 hover:border-strong"
                          >
                            Save
                          </button>
                        </div>
                      }
                    />
                  </SettingGroup>

                  <SettingGroup title={`Remote Babel Nodes (${remoteNodes.length})`}>
                    {remoteNodes.length === 0 ? (
                      <SettingRow
                        title="No remote nodes paired"
                        description="Connect a Linux or Windows machine via short pairing code."
                        control={
                          <button
                            type="button"
                            onClick={() => {
                              setActiveModal(null);
                              setActiveView("nodes");
                            }}
                            className="h-8 rounded-full bg-cta-bg px-3.5 text-[12px] font-medium text-cta-fg"
                          >
                            Add Node
                          </button>
                        }
                      />
                    ) : (
                      remoteNodes.map((n) => (
                        <SettingRow
                          key={n.id}
                          title={n.name}
                          description={`${n.transport} · ${n.defaultWorkspace || n.endpoint}`}
                          control={
                            <span
                              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${
                                n.status === "online" ? "bg-success/15 text-success" : "bg-surface-2 text-ink-3"
                              }`}
                            >
                              <span className={`h-1.5 w-1.5 rounded-full ${n.status === "online" ? "bg-success" : "bg-ink-3"}`} />
                              {n.status}
                            </span>
                          }
                        />
                      ))
                    )}
                  </SettingGroup>
                </>
              )}

              {/* ===================== MODULES ===================== */}
              {settingsTab === "modules" && (
                <SettingGroup title="Installed SDK Modules">
                  {modules.map((mod) => (
                    <SettingRow
                      key={mod.id}
                      title={mod.name}
                      description={mod.description}
                      control={
                        <Switch
                          checked={mod.enabled}
                          ariaLabel={`Toggle ${mod.name}`}
                          onChange={async (checked) => {
                            await babelApi.updateModule(mod.id, { enabled: checked });
                            await refreshModules();
                          }}
                        />
                      }
                    />
                  ))}
                </SettingGroup>
              )}

              {/* ===================== ACCOUNT & PLANS ===================== */}
              {settingsTab === "account" && (
                <div className="space-y-6">
                  {cloud?.signedIn && cloud.account ? (
                    <SettingGroup title="Babel Cloud Account">
                      <div className="flex items-center justify-between gap-4 px-4 py-4">
                        <div className="flex items-center gap-3">
                          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-surface-2 text-[13px] font-semibold text-ink-1">
                            {cloud.account.name.slice(0, 2).toUpperCase()}
                          </div>
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="text-[14px] font-medium text-ink-1">{cloud.account.name}</span>
                              <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[10px] font-semibold uppercase text-accent">
                                {cloud.account.plan}
                              </span>
                            </div>
                            <div className="text-[12px] text-ink-3">{cloud.account.email}</div>
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          {cloud.account.cloudSyncEnabled && (
                            <button
                              type="button"
                              disabled={cloudBusy}
                              onClick={() => void handleCloudSync()}
                              className="flex h-8 items-center gap-1.5 rounded-full bg-cta-bg px-3.5 text-[12px] font-medium text-cta-fg"
                            >
                              <Cloud className="h-3.5 w-3.5" />
                              <span>Sync Now</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={async () => {
                              const { cloud: next } = await babelApi.cloudLogout();
                              setCloudStatus(next);
                              showToast("Signed out of Babel Cloud");
                            }}
                            className="flex h-8 items-center gap-1.5 rounded-full border border-hairline px-3 text-[12px] text-ink-2 hover:border-strong hover:text-ink-1"
                          >
                            <LogOut className="h-3.5 w-3.5" />
                            <span>Sign out</span>
                          </button>
                        </div>
                      </div>
                      <div className="grid grid-cols-3 gap-2 px-4 py-3 text-[12px] text-ink-3">
                        <div>
                          Cloud Sync: <strong className="text-ink-1">{cloud.account.cloudSyncEnabled ? "Included" : "Plus/Pro"}</strong>
                        </div>
                        <div>
                          Node Relay:{" "}
                          <strong className="text-ink-1">
                            {cloud.account.relayNodeLimit > 100
                              ? "Unlimited"
                              : cloud.account.relayNodeLimit > 0
                                ? `Up to ${cloud.account.relayNodeLimit}`
                                : "Plus/Pro"}
                          </strong>
                        </div>
                        <div>
                          24/7 Cloud Auto:{" "}
                          <strong className="text-ink-1">{cloud.account.cloudAutomationsEnabled ? "Included" : "Pro"}</strong>
                        </div>
                      </div>
                    </SettingGroup>
                  ) : (
                    <div className="space-y-3 rounded-[12px] border border-hairline bg-surface-1/60 p-4">
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="text-[13.5px] font-medium text-ink-1">
                            {authMode === "login" ? "Sign in to Babel Cloud" : "Create your Babel account"}
                          </div>
                          <div className="text-[12px] text-ink-3">
                            Unlock Cloud Sync, curated Component Registry packs, and Managed Babel Relay.
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setAuthMode(authMode === "login" ? "register" : "login")}
                          className="text-[12px] text-accent hover:underline"
                        >
                          {authMode === "login" ? "Create account" : "Have an account?"}
                        </button>
                      </div>
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        {authMode === "register" && (
                          <input value={authName} onChange={(e) => setAuthName(e.target.value)} placeholder="Your name" className="babel-input h-9 px-3 text-[13px] sm:col-span-2" />
                        )}
                        <input type="text" value={authEmail} onChange={(e) => setAuthEmail(e.target.value)} placeholder="Username or email" className="babel-input h-9 px-3 text-[13px]" />
                        <input type="password" value={authPass} onChange={(e) => setAuthPass(e.target.value)} placeholder="Password (min 8 chars)" className="babel-input h-9 px-3 text-[13px]" />
                      </div>
                      <div className="flex justify-end">
                        <button
                          type="button"
                          disabled={cloudBusy}
                          onClick={() => void handleCloudAuth()}
                          className="h-8 rounded-full bg-cta-bg px-4 text-[12px] font-medium text-cta-fg"
                        >
                          {authMode === "login" ? "Sign in" : "Create Account"}
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="flex flex-col justify-between rounded-[12px] border border-hairline bg-surface-1/60 p-4">
                      <div>
                        <div className="flex items-center justify-between">
                          <span className="text-[14px] font-semibold text-ink-1">Babel Plus</span>
                          <span className="text-[14px] font-semibold text-ink-1 tabular-nums">$9/mo</span>
                        </div>
                        <ul className="mt-2.5 space-y-1 text-[12px] text-ink-2">
                          <li>• Cloud Sync (Living Library &amp; Playbooks)</li>
                          <li>• Plus Curated Component Registry packs</li>
                          <li>• Managed Babel Relay (up to 5 remote nodes)</li>
                        </ul>
                      </div>
                      <button
                        type="button"
                        disabled={cloudBusy || cloud?.account?.plan === "plus" || cloud?.account?.plan === "pro"}
                        onClick={() => void handleUpgrade("plus")}
                        className="mt-4 h-8 w-full rounded-full bg-cta-bg text-[12px] font-medium text-cta-fg disabled:opacity-40"
                      >
                        {cloud?.account?.plan === "plus" ? "Current Plan" : cloud?.account?.plan === "pro" ? "Included in Pro" : "Upgrade to Plus"}
                      </button>
                    </div>

                    <div className="flex flex-col justify-between rounded-[12px] border border-strong bg-surface-1/60 p-4">
                      <div>
                        <div className="flex items-center justify-between">
                          <span className="flex items-center gap-1.5 text-[14px] font-semibold text-ink-1">
                            <Sparkles className="h-3.5 w-3.5 text-spark" />
                            <span>Babel Pro</span>
                          </span>
                          <span className="text-[14px] font-semibold text-ink-1 tabular-nums">$24/mo</span>
                        </div>
                        <ul className="mt-2.5 space-y-1 text-[12px] text-ink-2">
                          <li>• Everything in Plus + Exclusive Pro Packs</li>
                          <li>• Unlimited Babel Relay remote machines</li>
                          <li>• 24/7 Cloud Automations &amp; Shared Workspaces</li>
                        </ul>
                      </div>
                      <button
                        type="button"
                        disabled={cloudBusy || cloud?.account?.plan === "pro"}
                        onClick={() => void handleUpgrade("pro")}
                        className="mt-4 h-8 w-full rounded-full border border-strong text-[12px] font-medium text-ink-1 hover:bg-hover disabled:opacity-40"
                      >
                        {cloud?.account?.plan === "pro" ? "Current Plan" : "Upgrade to Pro"}
                      </button>
                    </div>
                  </div>

                  {cloud?.signedIn && (
                    <div className="flex items-center gap-2 rounded-[12px] border border-hairline bg-surface-1/55 px-3.5 py-2.5">
                      <KeyRound className="h-4 w-4 shrink-0 text-ink-3" />
                      <input
                        value={inviteCode}
                        onChange={(e) => setInviteCode(e.target.value)}
                        placeholder="Redeem an invite code (e.g. BABEL-PRO-...)"
                        className="min-w-0 flex-1 bg-transparent text-[12.5px] text-ink-1 placeholder:text-ink-3 focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={cloudBusy || !inviteCode.trim()}
                        onClick={() => void handleRedeemInvite()}
                        className="h-7 rounded-full bg-surface-2 px-3 text-[12px] font-medium text-ink-1 hover:bg-surface-3 disabled:opacity-40"
                      >
                        Redeem
                      </button>
                    </div>
                  )}

                  <div>
                    <button
                      type="button"
                      onClick={() => {
                        setHubUrlDraft(cloud?.hubUrl || "https://babel.sforzin.dev");
                        setShowAdvancedHub((v) => !v);
                      }}
                      className="text-[11.5px] text-ink-3 hover:text-ink-1"
                    >
                      {showAdvancedHub ? "Hide self-hosted hub settings" : "Advanced: Self-hosted Babel Hub"}
                    </button>
                    {showAdvancedHub && (
                      <div className="mt-2 flex items-center gap-2">
                        <input value={hubUrlDraft} onChange={(e) => setHubUrlDraft(e.target.value)} className="babel-input h-8 flex-1 px-3 text-[12px]" />
                        <button
                          type="button"
                          onClick={async () => {
                            const { cloud: next } = await babelApi.cloudSetHubUrl(hubUrlDraft);
                            setCloudStatus(next);
                            showToast("Updated Babel Hub URL");
                          }}
                          className="h-8 rounded-full border border-hairline px-3.5 text-[12px] text-ink-1 hover:border-strong"
                        >
                          Save
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* ===================== PROJECT / CONVERSATIONS ===================== */}
              {settingsTab === "project" && activeProject && (
                <div className="space-y-6">
                  <SettingGroup title="Identity" subtitle="Anchor conversations, instructions, and tool execution to this repository or folder.">
                    <SettingRow
                      title="Project name"
                      description="Displayed in the sidebar and project filter."
                      control={
                        <input
                          type="text"
                          value={projNameDraft}
                          onChange={(e) => setProjNameDraft(e.target.value)}
                          className="babel-input h-8 w-[220px] px-3 text-[12.5px]"
                        />
                      }
                    />
                    <SettingRow
                      title="Root directory"
                      description="Absolute workspace path for local or remote agent execution."
                      control={
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={projDirDraft}
                            onChange={(e) => setProjDirDraft(e.target.value)}
                            className="babel-input h-8 w-[220px] px-3 font-mono text-[11.5px]"
                          />
                          {window.babelDesktop?.pickFolder && (
                            <button
                              type="button"
                              onClick={async () => {
                                const picked = await window.babelDesktop?.pickFolder();
                                if (picked) setProjDirDraft(picked);
                              }}
                              className="h-8 rounded-full border border-hairline bg-surface-2/80 px-3 text-[12px] font-medium text-ink-1 hover:border-strong"
                            >
                              Browse
                            </button>
                          )}
                        </div>
                      }
                    />
                  </SettingGroup>

                  <SettingGroup
                    title="Project Instructions"
                    subtitle="Injected automatically into the system context for every conversation inside this project."
                  >
                    <div className="p-4">
                      <textarea
                        rows={5}
                        value={projInstructionsDraft}
                        onChange={(e) => setProjInstructionsDraft(e.target.value)}
                        placeholder="e.g. Use pnpm, follow Conventional Commits in English, prefer TypeScript strict mode, run unit tests before finishing..."
                        className="babel-input w-full resize-y p-3 text-[12.5px] leading-[19px]"
                      />
                    </div>
                  </SettingGroup>

                  <SettingGroup
                    title="Execution Defaults"
                    subtitle="New conversations created inside this project inherit these defaults automatically."
                  >
                    <SettingRow
                      title="Default Node"
                      description="Run commands and file tools locally or on a paired Babel Node."
                      control={
                        <PillDropdown
                          value={projNodeDraft}
                          options={nodes.map((n) => ({
                            value: n.id,
                            label: n.isLocal ? "This Computer (Local)" : n.name,
                            description: n.isLocal ? "Host workspace" : `${n.transport} · ${n.status}`
                          }))}
                          onChange={setProjNodeDraft}
                          minWidth={172}
                          ariaLabel="Project default node"
                        />
                      }
                    />
                    <SettingRow
                      title="Default Permission Mode"
                      description="Override the global agent permission level for this project."
                      control={
                        <PillDropdown
                          value={projPermDraft}
                          options={[
                            { value: "__inherit__", label: "Inherit Global", description: "Use Settings > General default" },
                            ...permissionDropdownOptions
                          ]}
                          onChange={setProjPermDraft}
                          minWidth={172}
                          ariaLabel="Project default permission mode"
                        />
                      }
                    />
                    <SettingRow
                      title="Default Model"
                      description="Preferred model when starting a new conversation in this project."
                      control={
                        <PillDropdown
                          value={projModelDraft}
                          options={[
                            { value: "__inherit__", label: "Inherit Global", description: "Use active composer model" },
                            ...(manifest?.models ?? []).slice(0, 40).map((m) => ({
                              value: m.id,
                              label: prettifyModelLabel(m.label),
                              description: m.provider
                            }))
                          ]}
                          onChange={setProjModelDraft}
                          minWidth={172}
                          ariaLabel="Project default model"
                        />
                      }
                    />
                  </SettingGroup>

                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={projSaving}
                      onClick={() => void handleSaveProjectEdits()}
                      className="h-8.5 rounded-full bg-cta-bg px-4 text-[12.5px] font-medium text-cta-fg disabled:opacity-50"
                    >
                      {projSaving ? "Saving..." : "Save Project"}
                    </button>
                  </div>

                  <SettingGroup title="Danger Zone">
                    <SettingRow
                      title="Remove project"
                      description="Removes this project entry from Babel. Files on disk and existing conversations are preserved."
                      control={
                        <button
                          type="button"
                          onClick={async () => {
                            await deleteProject(activeProject.id);
                            openSettings("general");
                          }}
                          className="h-8 rounded-full border border-danger/40 bg-danger/10 px-3.5 text-[12px] font-medium text-danger hover:bg-danger/20"
                        >
                          Remove
                        </button>
                      }
                    />
                  </SettingGroup>
                </div>
              )}

              {settingsTab === "project" && !activeProject && (
                <div className="space-y-6">
                  <SettingGroup
                    title={`Archived Conversations (${archivedSessions.length})`}
                    subtitle="Archived chats stay hidden from the main sidebar until you restore or permanently delete them."
                  >
                    {archivedSessions.length === 0 ? (
                      <div className="px-4 py-4 text-[12.5px] text-ink-3">
                        No archived conversations. Hover any chat in the sidebar and click the Archive button to tuck it away safely.
                      </div>
                    ) : (
                      archivedSessions.map((s) => (
                        <div key={s.id} className="flex items-center justify-between gap-4 px-4 py-3">
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-[13px] font-medium text-ink-1">{s.title}</div>
                            <div className="mt-0.5 text-[11.5px] text-ink-3">
                              Archived {s.archivedAt ? formatRelativeTime(s.archivedAt) : ""} ago
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void unarchiveSession(s.id)}
                              className="inline-flex h-7.5 items-center gap-1.5 rounded-full border border-hairline bg-surface-2 px-3 text-[12px] font-medium text-ink-1 hover:border-strong"
                            >
                              <ArchiveRestore className="h-3.5 w-3.5" strokeWidth={1.7} />
                              <span>Restore</span>
                            </button>
                            <button
                              type="button"
                              title="Delete permanently"
                              onClick={() => void deleteSession(s.id)}
                              className="flex h-7.5 w-7.5 items-center justify-center rounded-full border border-hairline text-ink-3 hover:border-danger/40 hover:text-danger"
                            >
                              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.7} />
                            </button>
                          </div>
                        </div>
                      ))
                    )}
                  </SettingGroup>

                  <SettingGroup
                    title={`Not in Project (${unassignedSessions.length})`}
                    subtitle="Standalone conversations that are not attached to a specific repository or project folder."
                  >
                    {unassignedSessions.length === 0 ? (
                      <div className="px-4 py-4 text-[12.5px] text-ink-3">
                        All active conversations are organized inside a Project.
                      </div>
                    ) : (
                      unassignedSessions.map((s) => (
                        <div key={s.id} className="flex items-center justify-between gap-4 px-4 py-3">
                          <button
                            type="button"
                            onClick={() => {
                              setActiveModal(null);
                              void selectSession(s.id);
                            }}
                            className="min-w-0 flex-1 text-left"
                          >
                            <div className="truncate text-[13px] font-medium text-ink-1 hover:underline">{s.title}</div>
                            <div className="mt-0.5 text-[11.5px] text-ink-3">Updated {formatRelativeTime(s.updatedAt)} ago</div>
                          </button>
                          {projects.length > 0 && (
                            <PillDropdown
                              value="__none__"
                              options={[
                                { value: "__none__", label: "Move to project..." },
                                ...projects.map((p) => ({ value: p.id, label: p.name }))
                              ]}
                              onChange={(pid) => {
                                if (pid !== "__none__") void moveSessionToProject(s.id, pid);
                              }}
                              minWidth={150}
                              ariaLabel={`Assign ${s.title} to project`}
                            />
                          )}
                        </div>
                      ))
                    )}
                  </SettingGroup>

                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => void handleAddProjectFromRail()}
                      className="inline-flex h-8.5 items-center gap-2 rounded-full border border-strong bg-surface-2 px-4 text-[12.5px] font-medium text-ink-1 hover:bg-surface-3"
                    >
                      <FolderPlus className="h-3.5 w-3.5" />
                      <span>Add New Project</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
