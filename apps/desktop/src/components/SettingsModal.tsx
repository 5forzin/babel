import type { PermissionMode, ProviderKind, ProviderProtocol } from "@babel-harness/contracts";
import { Check, ChevronDown, Cloud, KeyRound, LogOut, Plug, Plus, RefreshCw, Sparkles, Trash2, X } from "lucide-react";
import { useRef, useState } from "react";
import { babelApi } from "../lib/api";
import { useBabelStore, type SettingsTab } from "../store/useBabelStore";
import { AnchoredPopover } from "./AnchoredPopover";
import { PERMISSION_OPTIONS } from "./PermissionPicker";
import { Switch } from "./Switch";

const PROVIDER_KIND_OPTIONS: Array<{ kind: ProviderKind; label: string; protocol: ProviderProtocol; defaultBaseUrl: string; hint: string }> = [
  { kind: "anthropic", label: "Anthropic", protocol: "anthropic", defaultBaseUrl: "https://api.anthropic.com", hint: "Claude Sonnet / Opus / Haiku" },
  { kind: "openai", label: "OpenAI", protocol: "openai", defaultBaseUrl: "https://api.openai.com/v1", hint: "GPT-5, GPT-4.1, o3" },
  { kind: "openrouter", label: "OpenRouter", protocol: "openai", defaultBaseUrl: "https://openrouter.ai/api/v1", hint: "Multi-provider routing" },
  { kind: "xai", label: "xAI (Grok)", protocol: "openai", defaultBaseUrl: "https://api.x.ai/v1", hint: "Grok 4 & Grok 3 Mini" },
  { kind: "moonshot", label: "Moonshot (Kimi)", protocol: "openai", defaultBaseUrl: "https://api.moonshot.cn/v1", hint: "Kimi K2" },
  { kind: "ollama", label: "Ollama (Local)", protocol: "openai", defaultBaseUrl: "http://127.0.0.1:11434/v1", hint: "Zero API key, auto-discovers local models" },
  { kind: "custom-gateway", label: "Custom Gateway", protocol: "anthropic", defaultBaseUrl: "http://127.0.0.1:4000", hint: "CCR, LiteLLM, vLLM, or self-hosted proxy" },
  { kind: "claude-code", label: "Claude Code CLI", protocol: "cli", defaultBaseUrl: "", hint: "Uses installed `claude` CLI binary" }
];

export function SettingsModal() {
  const activeModal = useBabelStore((s) => s.activeModal);
  const settingsTab = useBabelStore((s) => s.settingsTab);
  const openSettings = useBabelStore((s) => s.openSettings);
  const setActiveModal = useBabelStore((s) => s.setActiveModal);
  const setActiveView = useBabelStore((s) => s.setActiveView);
  const profile = useBabelStore((s) => s.profile);
  const cloud = useBabelStore((s) => s.cloud);
  const setCloudStatus = useBabelStore((s) => s.setCloudStatus);
  const refreshLibrary = useBabelStore((s) => s.refreshLibrary);
  const refreshPlaybooks = useBabelStore((s) => s.refreshPlaybooks);
  const manifest = useBabelStore((s) => s.manifest);
  const theme = useBabelStore((s) => s.theme);
  const setTheme = useBabelStore((s) => s.setTheme);
  const showMetrics = useBabelStore((s) => s.showMetrics);
  const setShowMetrics = useBabelStore((s) => s.setShowMetrics);
  const hiddenModelIds = useBabelStore((s) => s.hiddenModelIds);
  const toggleModelHidden = useBabelStore((s) => s.toggleModelHidden);
  const refreshBootstrap = useBabelStore((s) => s.refreshBootstrap);
  const showToast = useBabelStore((s) => s.showToast);

  const [defaultModeOpen, setDefaultModeOpen] = useState(false);
  const modeTriggerRef = useRef<HTMLButtonElement>(null);

  const [addingProvider, setAddingProvider] = useState(false);
  const [provKind, setProvKind] = useState<ProviderKind>("anthropic");
  const [provName, setProvName] = useState("Anthropic");
  const [provProtocol, setProvProtocol] = useState<ProviderProtocol>("anthropic");
  const [provBaseUrl, setProvBaseUrl] = useState("https://api.anthropic.com");
  const [provApiKey, setProvApiKey] = useState("");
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

  if (activeModal !== "settings") return null;

  const currentMode = PERMISSION_OPTIONS.find((o) => o.id === (profile?.permissionMode ?? "ask")) ?? PERMISSION_OPTIONS[1];
  const CurrentModeIcon = currentMode.icon;

  const updateDefaultMode = async (mode: PermissionMode) => {
    setDefaultModeOpen(false);
    await babelApi.updateProfile({ permissionMode: mode });
    await refreshBootstrap();
    showToast(`Default agent mode set to ${mode}`);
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
        defaultModels: models.length > 0 ? models : undefined
      });
      await refreshBootstrap();
      setAddingProvider(false);
      setProvApiKey("");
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

  const tabs: Array<{ id: SettingsTab; label: string }> = [
    { id: "general", label: "General" },
    { id: "account", label: "Account & Plans" },
    { id: "providers", label: "Providers (BYOK)" },
    { id: "models", label: "Models" }
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-scrim p-6" onClick={() => setActiveModal(null)}>
      <div
        className="anim-modal-in flex h-[min(640px,86vh)] w-[min(780px,92vw)] overflow-hidden rounded-float bg-surface-3 shadow-overlay"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Left Settings Nav */}
        <div className="flex w-48 shrink-0 flex-col border-r border-hairline bg-surface-1/60 p-3">
          <div className="px-2 pb-3 text-[13px] font-semibold text-ink-1">Settings</div>
          <div className="space-y-1">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => openSettings(t.id)}
                className={`flex h-8 w-full items-center rounded-ctl px-2.5 text-[13px] transition-colors ${
                  settingsTab === t.id ? "bg-surface-2 font-medium text-ink-1 shadow-capsule" : "text-ink-2 hover:bg-hover hover:text-ink-1"
                }`}
              >
                {t.label}
              </button>
            ))}
            <button
              type="button"
              onClick={() => {
                setActiveModal(null);
                setActiveView("modules");
              }}
              className="flex h-8 w-full items-center rounded-ctl px-2.5 text-[13px] text-ink-2 hover:bg-hover hover:text-ink-1"
            >
              Modules & Plugins →
            </button>
          </div>
        </div>

        {/* Content */}
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-12 shrink-0 items-center justify-between border-b border-hairline px-5">
            <h2 className="text-[14px] font-medium text-ink-1">
              {settingsTab === "general"
                ? "General"
                : settingsTab === "account"
                  ? "Babel Account & Plans"
                  : settingsTab === "providers"
                    ? "Providers (BYOK)"
                    : "Model Visibility"}
            </h2>
            <button type="button" onClick={() => setActiveModal(null)} className="flex h-8 w-8 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1">
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 space-y-6 overflow-y-auto p-5">
            {settingsTab === "general" && (
              <>
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="text-[13px] font-medium text-ink-1">Theme</div>
                    <div className="text-[12px] text-ink-3">Switch between Obsidian Dark and Studio Light.</div>
                  </div>
                  <div className="flex items-center gap-1 rounded-ctl bg-surface-2 p-1">
                    {(["dark", "light"] as const).map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => void setTheme(t)}
                        className={`h-7 rounded-tiny px-3 text-[12px] capitalize ${
                          theme === t ? "bg-surface-3 font-medium text-ink-1 shadow-capsule" : "text-ink-3 hover:text-ink-1"
                        }`}
                      >
                        {t}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Aligned custom Default Agent Mode dropdown (replaces native <select>) */}
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="text-[13px] font-medium text-ink-1">Default agent mode</div>
                    <div className="text-[12px] text-ink-3">Initial permission level for new conversations.</div>
                  </div>
                  <button
                    ref={modeTriggerRef}
                    type="button"
                    aria-haspopup="listbox"
                    aria-expanded={defaultModeOpen}
                    onClick={() => setDefaultModeOpen((v) => !v)}
                    className="babel-input flex h-9 min-w-[200px] items-center justify-between gap-2 px-3 text-[13px] text-ink-1"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <CurrentModeIcon className="h-3.5 w-3.5 shrink-0 text-ink-2" strokeWidth={1.65} />
                      <span className="truncate leading-none">{currentMode.label}</span>
                    </span>
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-3" />
                  </button>
                  <AnchoredPopover
                    open={defaultModeOpen}
                    anchorRef={modeTriggerRef}
                    onClose={() => setDefaultModeOpen(false)}
                    width={280}
                    matchTriggerWidth
                    preferDownward
                    maxHeight={300}
                    ariaLabel="Select default agent mode"
                  >
                    <div role="listbox" className="p-1.5 space-y-0.5">
                      {PERMISSION_OPTIONS.map((opt) => {
                        const Icon = opt.icon;
                        const selected = opt.id === currentMode.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => void updateDefaultMode(opt.id)}
                            className="flex w-full items-center justify-between gap-2 rounded-ctl px-2.5 py-2 text-left hover:bg-hover"
                          >
                            <div className="flex items-center gap-2.5">
                              <Icon className="h-4 w-4 shrink-0 text-ink-2" />
                              <div>
                                <div className="text-[13px] font-medium text-ink-1">{opt.label}</div>
                                <div className="text-[11px] text-ink-3">{opt.description}</div>
                              </div>
                            </div>
                            {selected && <Check className="h-4 w-4 shrink-0 text-ink-1" />}
                          </button>
                        );
                      })}
                    </div>
                  </AnchoredPopover>
                </div>

                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="text-[13px] font-medium text-ink-1">Show execution metrics</div>
                    <div className="text-[12px] text-ink-3">Display model name, tokens, and latency below assistant replies.</div>
                  </div>
                  <Switch checked={showMetrics} onChange={setShowMetrics} ariaLabel="Toggle execution metrics" />
                </div>
              </>
            )}

            {settingsTab === "account" && (
              <div className="space-y-5">
                {cloud?.signedIn && cloud.account ? (
                  <div className="space-y-3 rounded-card border border-strong bg-surface-1 p-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-3">
                        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-surface-2 text-[13px] font-semibold text-ink-1">
                          {cloud.account.name.slice(0, 2).toUpperCase()}
                        </div>
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="text-[14px] font-medium text-ink-1">{cloud.account.name}</span>
                            <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[10px] font-semibold uppercase text-accent">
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
                            className="flex h-8 items-center gap-1.5 rounded-ctl bg-cta-bg px-3 text-[12px] font-medium text-cta-fg"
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
                          className="flex h-8 items-center gap-1 rounded-ctl border border-hairline px-2.5 text-[12px] text-ink-2 hover:bg-hover hover:text-ink-1"
                        >
                          <LogOut className="h-3.5 w-3.5" />
                          <span>Sign out</span>
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-3 gap-2 rounded-ctl bg-canvas/70 px-3 py-2 text-[11px] text-ink-3">
                      <div>Cloud Sync: <strong className="text-ink-1">{cloud.account.cloudSyncEnabled ? "Included" : "Plus/Pro"}</strong></div>
                      <div>Node Relay: <strong className="text-ink-1">{cloud.account.relayNodeLimit > 100 ? "Unlimited" : cloud.account.relayNodeLimit > 0 ? `Up to ${cloud.account.relayNodeLimit}` : "Plus/Pro"}</strong></div>
                      <div>24/7 Cloud Auto: <strong className="text-ink-1">{cloud.account.cloudAutomationsEnabled ? "Included" : "Pro"}</strong></div>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3 rounded-card border border-hairline bg-surface-1 p-4">
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="text-[13px] font-medium text-ink-1">
                          {authMode === "login" ? "Sign in to Babel Cloud" : "Create your Babel account"}
                        </div>
                        <div className="text-[12px] text-ink-3">
                          Unlock curated Component Packs, cross-machine Cloud Sync, and zero-config Babel Node Relay.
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
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {authMode === "register" && (
                        <input value={authName} onChange={(e) => setAuthName(e.target.value)} placeholder="Your name" className="babel-input h-9 px-3 text-[13px] sm:col-span-2" />
                      )}
                      <input type="email" value={authEmail} onChange={(e) => setAuthEmail(e.target.value)} placeholder="Email" className="babel-input h-9 px-3 text-[13px]" />
                      <input type="password" value={authPass} onChange={(e) => setAuthPass(e.target.value)} placeholder="Password (min 8 chars)" className="babel-input h-9 px-3 text-[13px]" />
                    </div>
                    <div className="flex justify-end">
                      <button
                        type="button"
                        disabled={cloudBusy}
                        onClick={() => void handleCloudAuth()}
                        className="h-8 rounded-ctl bg-cta-bg px-4 text-[12px] font-medium text-cta-fg"
                      >
                        {authMode === "login" ? "Sign in" : "Create Account"}
                      </button>
                    </div>
                  </div>
                )}

                {/* Obsidian-style Plus & Pro Plans */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col justify-between rounded-card border border-strong bg-surface-1 p-4">
                    <div>
                      <div className="flex items-center justify-between">
                        <span className="text-[14px] font-semibold text-ink-1">Babel Plus</span>
                        <span className="text-[14px] font-semibold text-ink-1 tabular-nums">$9/mo</span>
                      </div>
                      <ul className="mt-2.5 space-y-1 text-[12px] text-ink-2">
                        <li>• Cloud Sync (Living Library &amp; Playbooks)</li>
                        <li>• Plus Curated UI Component Registry packs</li>
                        <li>• Managed Babel Relay (up to 5 remote machines)</li>
                      </ul>
                    </div>
                    <button
                      type="button"
                      disabled={cloudBusy || cloud?.account?.plan === "plus" || cloud?.account?.plan === "pro"}
                      onClick={() => void handleUpgrade("plus")}
                      className="mt-4 h-8 w-full rounded-ctl bg-cta-bg text-[12px] font-medium text-cta-fg disabled:opacity-40"
                    >
                      {cloud?.account?.plan === "plus" ? "Current Plan" : cloud?.account?.plan === "pro" ? "Included in Pro" : "Upgrade to Plus"}
                    </button>
                  </div>

                  <div className="flex flex-col justify-between rounded-card border border-hairline bg-surface-1 p-4">
                    <div>
                      <div className="flex items-center justify-between">
                        <span className="flex items-center gap-1.5 text-[14px] font-semibold text-ink-1">
                          <Sparkles className="h-3.5 w-3.5 text-warning" />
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
                      className="mt-4 h-8 w-full rounded-ctl border border-strong text-[12px] font-medium text-ink-1 hover:bg-hover disabled:opacity-40"
                    >
                      {cloud?.account?.plan === "pro" ? "Current Plan" : "Upgrade to Pro"}
                    </button>
                  </div>
                </div>

                {/* Invite Code Redemption */}
                {cloud?.signedIn && (
                  <div className="flex items-center gap-2 rounded-card border border-hairline bg-surface-1 p-3">
                    <KeyRound className="h-4 w-4 shrink-0 text-ink-3" />
                    <input
                      value={inviteCode}
                      onChange={(e) => setInviteCode(e.target.value)}
                      placeholder="Have an invite code? (e.g. BABEL-PRO-...)"
                      className="min-w-0 flex-1 bg-transparent text-[12px] text-ink-1 placeholder:text-ink-3 focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={cloudBusy || !inviteCode.trim()}
                      onClick={() => void handleRedeemInvite()}
                      className="h-7 rounded-ctl bg-surface-2 px-3 text-[12px] font-medium text-ink-1 hover:bg-hover disabled:opacity-40"
                    >
                      Redeem
                    </button>
                  </div>
                )}

                {/* Collapsible Self-Host override (hidden cleanly by default) */}
                <div>
                  <button
                    type="button"
                    onClick={() => {
                      setHubUrlDraft(cloud?.hubUrl || "https://babel.sforzin.dev");
                      setShowAdvancedHub((v) => !v);
                    }}
                    className="text-[11px] text-ink-3 hover:text-ink-1"
                  >
                    {showAdvancedHub ? "Hide self-hosted hub settings" : "Advanced: Self-hosted Babel Hub"}
                  </button>
                  {showAdvancedHub && (
                    <div className="mt-2 flex items-center gap-2">
                      <input value={hubUrlDraft} onChange={(e) => setHubUrlDraft(e.target.value)} className="babel-input h-8 flex-1 px-2.5 text-[12px]" />
                      <button
                        type="button"
                        onClick={async () => {
                          const { cloud: next } = await babelApi.cloudSetHubUrl(hubUrlDraft);
                          setCloudStatus(next);
                          showToast("Updated Babel Hub URL");
                        }}
                        className="h-8 rounded-ctl border border-hairline px-3 text-[12px] text-ink-1 hover:bg-hover"
                      >
                        Save
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}

            {settingsTab === "providers" && (
              <div className="space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <p className="min-w-0 text-[12px] leading-[18px] text-ink-3">
                    All API keys are encrypted locally using AES-256-GCM before storage in SQLite. Zero keys leave your machine except to your chosen provider.
                  </p>
                  <button
                    type="button"
                    onClick={() => setAddingProvider((v) => !v)}
                    className="flex h-8 shrink-0 items-center gap-1.5 rounded-ctl bg-cta-bg px-3 text-[12px] font-medium text-cta-fg"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>Add Provider</span>
                  </button>
                </div>

                {addingProvider && (
                  <div className="space-y-3 rounded-card border border-strong bg-surface-1 p-4">
                    <div className="grid grid-cols-2 gap-3">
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
                          <option value="anthropic" className="bg-surface-3">Anthropic Messages (/v1/messages)</option>
                          <option value="openai" className="bg-surface-3">OpenAI Compatible (/v1/chat/completions)</option>
                        </select>
                      </label>
                    )}

                    {provProtocol !== "cli" && (
                      <div className="grid grid-cols-2 gap-3">
                        <label className="space-y-1 text-[12px] text-ink-2">
                          <span>Base URL</span>
                          <input value={provBaseUrl} onChange={(e) => setProvBaseUrl(e.target.value)} className="babel-input h-9 w-full px-3 text-[13px]" />
                        </label>
                        <label className="space-y-1 text-[12px] text-ink-2">
                          <span>API Key / Bearer Token {provKind === "ollama" ? "(optional)" : ""}</span>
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

                    <label className="block space-y-1 text-[12px] text-ink-2">
                      <span>Custom Model IDs (optional, comma-separated)</span>
                      <input
                        value={provModels}
                        onChange={(e) => setProvModels(e.target.value)}
                        placeholder="Leave blank for presets or automatic discovery"
                        className="babel-input h-9 w-full px-3 text-[13px]"
                      />
                    </label>

                    <div className="flex justify-end gap-2 pt-1">
                      <button type="button" onClick={() => setAddingProvider(false)} className="h-8 rounded-ctl px-3 text-[12px] text-ink-2 hover:bg-hover">
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={busyId === "new"}
                        onClick={() => void handleSaveProvider()}
                        className="h-8 rounded-ctl bg-cta-bg px-3 text-[12px] font-medium text-cta-fg"
                      >
                        Save Provider
                      </button>
                    </div>
                  </div>
                )}

                <div className="space-y-2">
                  {(manifest?.providers ?? []).length === 0 ? (
                    <div className="rounded-card border border-hairline bg-surface-1 p-6 text-center text-[13px] text-ink-3">
                      No providers configured yet. Add an Anthropic, OpenAI, OpenRouter, Ollama, or Custom Gateway provider above.
                    </div>
                  ) : (
                    (manifest?.providers ?? []).map((p) => {
                      const testRes = testResults[p.id];
                      return (
                        <div key={p.id} className="rounded-card border border-hairline bg-surface-1 p-3.5">
                          <div className="flex items-center justify-between gap-3">
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <Plug className="h-3.5 w-3.5 text-ink-2" />
                                <span className="text-[13px] font-medium text-ink-1">{p.name}</span>
                                <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[10px] text-ink-3">{p.kind}</span>
                                {p.apiKeyHint && <span className="text-[11px] text-ink-3">{p.apiKeyHint}</span>}
                              </div>
                              <div className="mt-1 truncate text-[12px] text-ink-3">{p.baseUrl || "Local CLI runtime"}</div>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={busyId === p.id}
                                onClick={() => void handleTestProvider(p.id)}
                                className="flex h-7 items-center gap-1 rounded-ctl border border-hairline px-2.5 text-[12px] text-ink-2 hover:bg-hover hover:text-ink-1"
                              >
                                <RefreshCw className={`h-3 w-3 ${busyId === p.id ? "animate-spin" : ""}`} />
                                <span>Test</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDeleteProvider(p.id)}
                                className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-danger"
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
                </div>
              </div>
            )}

            {settingsTab === "models" && (
              <div className="space-y-2">
                {(manifest?.models ?? []).map((m) => {
                  const visible = !hiddenModelIds.includes(m.id);
                  return (
                    <div key={m.id} className="flex items-center justify-between rounded-card border border-hairline bg-surface-1 px-3.5 py-2.5">
                      <div>
                        <div className="text-[13px] font-medium text-ink-1">{m.label}</div>
                        <div className="text-[11px] text-ink-3">{m.provider} · {m.defaultRuntime}</div>
                      </div>
                      <Switch checked={visible} onChange={() => toggleModelHidden(m.id)} ariaLabel={`Toggle ${m.label}`} />
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
