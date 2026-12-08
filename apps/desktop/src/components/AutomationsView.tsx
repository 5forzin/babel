import type { AutomationTriggerKind } from "@babel-harness/contracts";
import { Clock, Play, Plus, Sparkles, Trash2 } from "lucide-react";
import { useState } from "react";
import { babelApi, formatDuration } from "../lib/api";
import { useBabelStore } from "../store/useBabelStore";
import { Switch } from "./Switch";

const STARTER_TEMPLATES = [
  {
    name: "Morning CVE & Security Digest",
    description: "Queries NVD, GHSA, and CISA KEV every morning at 09:00 and summarizes critical updates.",
    triggerKind: "cron" as const,
    triggerConfig: { expression: "0 9 * * *" },
    prompt: "Use babel_research to check recent critical CVEs affecting Node.js, Electron, and React. Provide a concise prioritized briefing."
  },
  {
    name: "Watch Workspace & Audit Changes",
    description: "Triggers automatically when files change in the workspace and runs a security/quality review.",
    triggerKind: "file-watch" as const,
    triggerConfig: {},
    prompt: "Inspect recent changes in this workspace and flag any bugs, secrets, or regressions concisely."
  }
];

export function AutomationsView() {
  const automations = useBabelStore((s) => s.automations);
  const runs = useBabelStore((s) => s.automationRuns);
  const manifest = useBabelStore((s) => s.manifest);
  const nodes = useBabelStore((s) => s.nodes);
  const sinks = useBabelStore((s) => s.automationSinks);
  const selectedModelId = useBabelStore((s) => s.selectedModelId);
  const refreshAutomations = useBabelStore((s) => s.refreshAutomations);
  const showToast = useBabelStore((s) => s.showToast);

  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [triggerKind, setTriggerKind] = useState<AutomationTriggerKind>("cron");
  const [triggerValue, setTriggerValue] = useState("0 9 * * *");
  const [nodeId, setNodeId] = useState("local");
  const [modelId, setModelId] = useState(selectedModelId || manifest?.models[0]?.id || "");
  const [prompt, setPrompt] = useState("");
  const [selectedSinkId, setSelectedSinkId] = useState("");
  const [runningId, setRunningId] = useState<string | null>(null);

  const handleCreate = async () => {
    const resolvedModel = modelId || selectedModelId || manifest?.models[0]?.id || "default";
    if (!name.trim() || !prompt.trim()) return;
    const triggerConfig: Record<string, unknown> =
      triggerKind === "cron"
        ? { expression: triggerValue.trim() || "0 9 * * *" }
        : triggerKind === "interval"
          ? { intervalMinutes: Number(triggerValue) || 60 }
          : {};
    await babelApi.saveAutomation({
      name: name.trim(),
      triggerKind,
      triggerConfig,
      nodeId,
      modelId: resolvedModel,
      prompt: prompt.trim(),
      sinkIds: selectedSinkId ? [selectedSinkId] : []
    });
    await refreshAutomations();
    setAdding(false);
    setName("");
    setPrompt("");
    showToast("Automation created");
  };

  const handleInstallTemplate = async (tpl: (typeof STARTER_TEMPLATES)[number]) => {
    const resolvedModel = selectedModelId || manifest?.models[0]?.id || "default";
    await babelApi.saveAutomation({
      ...tpl,
      modelId: resolvedModel,
      nodeId: "local"
    });
    await refreshAutomations();
    showToast(`Added "${tpl.name}"`);
  };

  const handleRunNow = async (id: string) => {
    setRunningId(id);
    try {
      await babelApi.runAutomation(id);
      await refreshAutomations();
      showToast("Automation run completed");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningId(null);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-5xl space-y-6">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-ink-1">Modular Automations</h2>
            <p className="mt-0.5 text-[13px] text-ink-3">
              Schedule cron, interval, file-watch, or webhook agent tasks on any local or remote Babel Node.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setAdding((v) => !v)}
            className="flex h-9 items-center gap-1.5 rounded-ctl bg-cta-bg px-3.5 text-[13px] font-medium text-cta-fg"
          >
            <Plus className="h-4 w-4" />
            <span>New Automation</span>
          </button>
        </div>

        {/* Starter templates */}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {STARTER_TEMPLATES.map((tpl) => (
            <div key={tpl.name} className="flex items-start justify-between gap-3 rounded-card border border-hairline bg-surface-2/40 p-3.5">
              <div>
                <div className="flex items-center gap-1.5 text-[13px] font-medium text-ink-1">
                  <Sparkles className="h-3.5 w-3.5 text-ink-2" />
                  <span>{tpl.name}</span>
                </div>
                <p className="mt-1 text-[12px] text-ink-3">{tpl.description}</p>
              </div>
              <button
                type="button"
                onClick={() => void handleInstallTemplate(tpl)}
                className="h-7 shrink-0 rounded-ctl border border-hairline px-2.5 text-[12px] text-ink-1 hover:bg-hover"
              >
                Use
              </button>
            </div>
          ))}
        </div>

        {adding && (
          <div className="space-y-3 rounded-card border border-strong bg-surface-2 p-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Automation name" className="babel-input h-9 px-3 text-[13px]" />
              <select value={triggerKind} onChange={(e) => setTriggerKind(e.target.value as AutomationTriggerKind)} className="babel-input h-9 px-2.5 text-[13px]">
                <option value="cron" className="bg-surface-3">Cron schedule</option>
                <option value="interval" className="bg-surface-3">Interval (minutes)</option>
                <option value="file-watch" className="bg-surface-3">File watch</option>
                <option value="webhook" className="bg-surface-3">Webhook (POST /api/hooks/:id)</option>
                <option value="manual" className="bg-surface-3">Manual trigger</option>
              </select>
              <input
                value={triggerValue}
                onChange={(e) => setTriggerValue(e.target.value)}
                placeholder={triggerKind === "cron" ? "0 9 * * *" : triggerKind === "interval" ? "60" : "Optional config"}
                className="babel-input h-9 px-3 text-[13px]"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <select value={nodeId} onChange={(e) => setNodeId(e.target.value)} className="babel-input h-9 px-2.5 text-[13px]">
                {nodes.map((n) => (
                  <option key={n.id} value={n.id} className="bg-surface-3">
                    Node: {n.name}
                  </option>
                ))}
              </select>
              <select value={modelId} onChange={(e) => setModelId(e.target.value)} className="babel-input h-9 px-2.5 text-[13px]">
                {(manifest?.models ?? []).map((m) => (
                  <option key={m.id} value={m.id} className="bg-surface-3">
                    {m.label}
                  </option>
                ))}
                {(manifest?.models ?? []).length === 0 && <option value="default">Default model</option>}
              </select>
              <select value={selectedSinkId} onChange={(e) => setSelectedSinkId(e.target.value)} className="babel-input h-9 px-2.5 text-[13px]">
                <option value="" className="bg-surface-3">No notification sink</option>
                {sinks.map((s) => (
                  <option key={s.id} value={s.id} className="bg-surface-3">
                    Sink: {s.name}
                  </option>
                ))}
              </select>
            </div>

            <textarea
              rows={3}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Agent prompt executed when triggered..."
              className="babel-input w-full p-3 text-[13px]"
            />

            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setAdding(false)} className="h-8 rounded-ctl px-3 text-[12px] text-ink-2 hover:bg-hover">
                Cancel
              </button>
              <button type="button" onClick={() => void handleCreate()} className="h-8 rounded-ctl bg-cta-bg px-3.5 text-[12px] font-medium text-cta-fg">
                Create
              </button>
            </div>
          </div>
        )}

        <div className="space-y-3">
          {automations.map((auto) => (
            <div key={auto.id} className="flex items-start justify-between gap-4 rounded-card border border-hairline bg-surface-2/60 p-4">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Clock className="h-4 w-4 text-ink-2" />
                  <span className="text-[14px] font-medium text-ink-1">{auto.name}</span>
                  <span className="rounded bg-surface-3 px-2 py-0.5 text-[11px] text-ink-3">{auto.triggerKind}</span>
                  <span className="rounded bg-surface-3 px-2 py-0.5 text-[11px] text-ink-3">node: {auto.nodeId}</span>
                  <span
                    className={`rounded px-2 py-0.5 text-[11px] ${
                      auto.lastRunStatus === "succeeded"
                        ? "bg-success/15 text-success"
                        : auto.lastRunStatus === "failed"
                          ? "bg-danger/15 text-danger"
                          : "bg-surface-3 text-ink-3"
                    }`}
                  >
                    {auto.lastRunStatus}
                  </span>
                </div>
                <p className="mt-1.5 text-[13px] text-ink-2">{auto.prompt}</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  disabled={runningId === auto.id}
                  onClick={() => void handleRunNow(auto.id)}
                  className="flex h-8 items-center gap-1 rounded-ctl border border-hairline px-2.5 text-[12px] text-ink-1 hover:bg-hover disabled:opacity-40"
                >
                  <Play className="h-3.5 w-3.5" />
                  <span>{runningId === auto.id ? "Running..." : "Run Now"}</span>
                </button>
                <Switch
                  checked={auto.enabled}
                  onChange={async (next) => {
                    await babelApi.updateAutomation(auto.id, { enabled: next });
                    await refreshAutomations();
                  }}
                  ariaLabel={`Toggle automation ${auto.name}`}
                />
                <button
                  type="button"
                  onClick={async () => {
                    await babelApi.deleteAutomation(auto.id);
                    await refreshAutomations();
                  }}
                  className="flex h-8 w-8 items-center justify-center rounded-ctl text-ink-3 hover:text-danger"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>

        {runs.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-[13px] font-medium text-ink-2">Recent Run Logs</h3>
            {runs.slice(0, 10).map((run) => (
              <div key={run.id} className="rounded-card border border-hairline bg-surface-2/40 p-3.5 text-[12px]">
                <div className="flex items-center justify-between text-ink-3">
                  <span>
                    <strong className={run.status === "succeeded" ? "text-success" : "text-danger"}>{run.status}</strong> · {run.triggerReason} · {run.nodeId}
                  </span>
                  <span className="tabular-nums">{formatDuration(run.durationMs)}</span>
                </div>
                <div className="mt-1.5 whitespace-pre-wrap text-ink-2">
                  {run.errorText || run.outputText.slice(0, 500) || "(no output)"}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
