import type { ProviderKind } from "@babel-harness/contracts";
import { ArrowRight, KeyRound, Server, Sparkles } from "lucide-react";
import { useState } from "react";
import { babelApi } from "../lib/api";
import { useBabelStore } from "../store/useBabelStore";
import { BabelLogo } from "./BabelLogo";

const QUICK_PROVIDERS: Array<{ kind: ProviderKind; label: string; baseUrl: string; protocol: "anthropic" | "openai"; needsKey: boolean }> = [
  { kind: "anthropic", label: "Anthropic (Claude)", baseUrl: "https://api.anthropic.com", protocol: "anthropic", needsKey: true },
  { kind: "openai", label: "OpenAI (GPT-5 / o3)", baseUrl: "https://api.openai.com/v1", protocol: "openai", needsKey: true },
  { kind: "openrouter", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", protocol: "openai", needsKey: true },
  { kind: "ollama", label: "Ollama (Local Models)", baseUrl: "http://127.0.0.1:11434/v1", protocol: "openai", needsKey: false },
  { kind: "custom-gateway", label: "Custom Gateway (CCR / LiteLLM)", baseUrl: "http://127.0.0.1:4000", protocol: "anthropic", needsKey: true }
];

export function ProviderOnboarding() {
  const activeModal = useBabelStore((s) => s.activeModal);
  const setActiveModal = useBabelStore((s) => s.setActiveModal);
  const refreshBootstrap = useBabelStore((s) => s.refreshBootstrap);
  const showToast = useBabelStore((s) => s.showToast);

  const [selected, setSelected] = useState(QUICK_PROVIDERS[0]);
  const [baseUrl, setBaseUrl] = useState(QUICK_PROVIDERS[0].baseUrl);
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);

  if (activeModal !== "onboarding") return null;

  const finishOnboarding = async () => {
    await babelApi.updateProfile({ onboarded: true });
    await refreshBootstrap();
    setActiveModal(null);
  };

  const handleConnect = async () => {
    setSaving(true);
    try {
      await babelApi.upsertProvider({
        name: selected.label,
        kind: selected.kind,
        protocol: selected.protocol,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim()
      });
      await finishOnboarding();
      showToast(`Connected ${selected.label}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-scrim p-6">
      <div className="anim-modal-in w-full max-w-xl rounded-float bg-surface-3 p-6 shadow-overlay">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-card bg-surface-2 shadow-capsule">
            <BabelLogo size={22} />
          </div>
          <div>
            <h1 className="text-[18px] font-semibold tracking-[-0.02em] text-ink-1">Welcome to Babel</h1>
            <p className="text-[13px] text-ink-3">Your modular, local-first AI agent harness. Connect any provider to begin.</p>
          </div>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-2 sm:grid-cols-2">
          {QUICK_PROVIDERS.map((p) => {
            const active = selected.kind === p.kind;
            return (
              <button
                key={p.kind}
                type="button"
                onClick={() => {
                  setSelected(p);
                  setBaseUrl(p.baseUrl);
                }}
                className={`flex items-center justify-between rounded-card border px-3.5 py-2.5 text-left transition-colors ${
                  active ? "border-strong bg-surface-2 text-ink-1" : "border-hairline bg-surface-1 text-ink-2 hover:bg-hover"
                }`}
              >
                <span className="text-[13px] font-medium">{p.label}</span>
                {p.needsKey ? <KeyRound className="h-3.5 w-3.5 text-ink-3" /> : <Server className="h-3.5 w-3.5 text-ink-3" />}
              </button>
            );
          })}
        </div>

        <div className="mt-4 space-y-3">
          <label className="block space-y-1 text-[12px] text-ink-2">
            <span>Endpoint URL</span>
            <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} className="babel-input h-9 w-full px-3 text-[13px]" />
          </label>
          {selected.needsKey && (
            <label className="block space-y-1 text-[12px] text-ink-2">
              <span>API Key (encrypted locally in SQLite)</span>
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="Paste your API key..."
                className="babel-input h-9 w-full px-3 text-[13px]"
              />
            </label>
          )}
        </div>

        <div className="mt-6 flex items-center justify-between">
          <button
            type="button"
            onClick={() => void finishOnboarding()}
            className="flex h-9 items-center gap-1.5 rounded-ctl px-3 text-[13px] text-ink-3 hover:bg-hover hover:text-ink-1"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>Explore Babel first</span>
          </button>

          <button
            type="button"
            disabled={saving || (selected.needsKey && !apiKey.trim())}
            onClick={() => void handleConnect()}
            className="flex h-9 items-center gap-2 rounded-ctl bg-cta-bg px-4 text-[13px] font-medium text-cta-fg hover:bg-cta-hover disabled:opacity-40"
          >
            <span>{saving ? "Connecting..." : "Connect Provider"}</span>
            <ArrowRight className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
