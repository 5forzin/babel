import { Blocks, FolderOpen, RefreshCw, Save } from "lucide-react";
import { useState } from "react";
import { babelApi } from "../lib/api";
import { useBabelStore } from "../store/useBabelStore";
import { Switch } from "./Switch";

export function ModulesView() {
  const modules = useBabelStore((s) => s.modules);
  const userModulesDir = useBabelStore((s) => s.userModulesDir);
  const refreshModules = useBabelStore((s) => s.refreshModules);
  const refreshLibrary = useBabelStore((s) => s.refreshLibrary);
  const showToast = useBabelStore((s) => s.showToast);

  const [draftSettings, setDraftSettings] = useState<Record<string, Record<string, string | boolean | number>>>({});
  const [reloading, setReloading] = useState(false);

  const getFieldValue = (modId: string, key: string, fallback: string | boolean | number) => {
    if (draftSettings[modId]?.[key] !== undefined) return draftSettings[modId][key];
    return fallback;
  };

  const setFieldValue = (modId: string, key: string, value: string | boolean | number) => {
    setDraftSettings((prev) => ({
      ...prev,
      [modId]: { ...(prev[modId] ?? {}), [key]: value }
    }));
  };

  const handleReload = async () => {
    setReloading(true);
    try {
      await babelApi.reloadModules();
      await Promise.all([refreshModules(), refreshLibrary()]);
      showToast("Reloaded local Babel modules");
    } finally {
      setReloading(false);
    }
  };

  const handleSaveSettings = async (modId: string) => {
    const patch = draftSettings[modId];
    if (!patch) return;
    await babelApi.updateModule(modId, { settings: patch });
    await refreshModules();
    showToast("Module settings saved securely");
  };

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-5xl space-y-6">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-ink-1">Modules & Plugins (@babel-harness/sdk)</h2>
            <p className="mt-0.5 text-[13px] text-ink-3">
              Drop community or personal modules into your modules folder—providers, tools, knowledge sources, library packs, or automation sinks.
            </p>
          </div>
          <button
            type="button"
            disabled={reloading}
            onClick={() => void handleReload()}
            className="flex h-9 shrink-0 items-center gap-1.5 rounded-ctl border border-hairline px-3.5 text-[13px] text-ink-1 hover:bg-hover"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${reloading ? "animate-spin" : ""}`} />
            <span>Reload Modules</span>
          </button>
        </div>

        <div className="flex items-center gap-2 rounded-card border border-hairline bg-surface-2/50 px-4 py-3 text-[12px] text-ink-2">
          <FolderOpen className="h-4 w-4 shrink-0 text-ink-3" />
          <span className="shrink-0 whitespace-nowrap">Local user modules folder:</span>
          <span className="min-w-0 truncate font-medium text-ink-1">{userModulesDir || "~/.babel/modules"}</span>
        </div>

        <div className="space-y-4">
          {modules.map((mod) => (
            <div key={mod.id} className="space-y-4 rounded-card border border-hairline bg-surface-2/60 p-4">
              <div className="flex items-start justify-between gap-4">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Blocks className="h-4 w-4 text-ink-2" />
                    <span className="text-[14px] font-medium text-ink-1">{mod.name}</span>
                    <span className="rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-ink-3">v{mod.version}</span>
                    <span className="rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-ink-3">{mod.source}</span>
                  </div>
                  <p className="text-[13px] text-ink-2">{mod.description}</p>
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {mod.capabilities.map((cap) => (
                      <span key={cap} className="rounded-full border border-hairline bg-canvas/60 px-2 py-0.5 text-[10px] text-ink-3">
                        {cap}
                      </span>
                    ))}
                    {mod.packItemCount > 0 && (
                      <span className="rounded-full bg-surface-3 px-2 py-0.5 text-[10px] text-ink-2">
                        {mod.packItemCount} library items
                      </span>
                    )}
                    {mod.sourceCount > 0 && (
                      <span className="rounded-full bg-surface-3 px-2 py-0.5 text-[10px] text-ink-2">
                        {mod.sourceCount} knowledge sources
                      </span>
                    )}
                  </div>
                </div>

                <Switch
                  checked={mod.enabled}
                  onChange={async (next) => {
                    await babelApi.updateModule(mod.id, { enabled: next });
                    await Promise.all([refreshModules(), refreshLibrary()]);
                    showToast(`${mod.name} ${next ? "enabled" : "disabled"}`);
                  }}
                  ariaLabel={`Toggle module ${mod.name}`}
                />
              </div>

              {mod.error && <div className="text-[12px] text-danger">Error: {mod.error}</div>}

              {mod.settingsSchema.length > 0 && (
                <div className="space-y-3 border-t border-hairline pt-3">
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    {mod.settingsSchema.map((field) => {
                      const val = getFieldValue(mod.id, field.key, mod.settingsValues[field.key] ?? "");
                      return (
                        <label key={field.key} className="space-y-1 text-[12px] text-ink-2">
                          <span>{field.label}</span>
                          <input
                            type={field.type === "secret" ? "password" : "text"}
                            value={String(val)}
                            onChange={(e) => setFieldValue(mod.id, field.key, e.target.value)}
                            placeholder={field.description}
                            className="babel-input h-8 w-full px-2.5 text-[12px]"
                          />
                        </label>
                      );
                    })}
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => void handleSaveSettings(mod.id)}
                      className="flex h-7 items-center gap-1.5 rounded-ctl bg-cta-bg px-3 text-[12px] font-medium text-cta-fg"
                    >
                      <Save className="h-3.5 w-3.5" />
                      <span>Save Settings</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
