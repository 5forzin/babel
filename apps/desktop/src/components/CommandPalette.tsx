import { ArrowRightLeft, Blocks, BookOpen, Clock, Globe, Plus, Server, Settings, Terminal, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useBabelStore } from "../store/useBabelStore";

export function CommandPalette() {
  const activeModal = useBabelStore((s) => s.activeModal);
  const setActiveModal = useBabelStore((s) => s.setActiveModal);
  const setActiveView = useBabelStore((s) => s.setActiveView);
  const createNewSession = useBabelStore((s) => s.createNewSession);
  const toggleBrowserPane = useBabelStore((s) => s.toggleBrowserPane);
  const toggleTerminalPane = useBabelStore((s) => s.toggleTerminalPane);
  const openSettings = useBabelStore((s) => s.openSettings);
  const manifest = useBabelStore((s) => s.manifest);
  const handoffToModel = useBabelStore((s) => s.handoffToModel);

  const [query, setQuery] = useState("");
  const [targetModel, setTargetModel] = useState("");

  useEffect(() => {
    setQuery("");
    if (manifest?.models[0] && !targetModel) setTargetModel(manifest.models[0].id);
  }, [activeModal, manifest?.models]);

  if (activeModal === "handoff") {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-scrim p-4" onClick={() => setActiveModal(null)}>
        <div className="anim-modal-in w-full max-w-md rounded-float bg-surface-3 p-5 shadow-overlay" onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ArrowRightLeft className="h-4 w-4 text-ink-2" />
              <h2 className="text-[15px] font-medium text-ink-1">Model Handoff</h2>
            </div>
            <button type="button" onClick={() => setActiveModal(null)} className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover">
              <X className="h-4 w-4" />
            </button>
          </div>
          <p className="mt-2 text-[13px] text-ink-2">
            Transfer this session's context packet and git state seamlessly to another provider or model.
          </p>
          <select value={targetModel} onChange={(e) => setTargetModel(e.target.value)} className="babel-input mt-4 h-9 w-full px-3 text-[13px]">
            {(manifest?.models ?? []).map((m) => (
              <option key={m.id} value={m.id} className="bg-surface-3 text-ink-1">
                {m.label} ({m.provider})
              </option>
            ))}
          </select>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" onClick={() => setActiveModal(null)} className="h-8 rounded-ctl px-3 text-[13px] text-ink-2 hover:bg-hover">
              Cancel
            </button>
            <button
              type="button"
              disabled={!targetModel}
              onClick={() => void handoffToModel(targetModel)}
              className="h-8 rounded-ctl bg-cta-bg px-3 text-[13px] font-medium text-cta-fg disabled:opacity-40"
            >
              Transfer
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (activeModal !== "commands") return null;

  const actions = [
    { label: "New chat", icon: Plus, run: () => void createNewSession() },
    { label: "Toggle Embedded Browser", icon: Globe, run: () => toggleBrowserPane() },
    { label: "Toggle Integrated Terminal", icon: Terminal, run: () => toggleTerminalPane() },
    { label: "Open Living Library & Playbooks", icon: BookOpen, run: () => setActiveView("library") },
    { label: "Open Automations", icon: Clock, run: () => setActiveView("automations") },
    { label: "Open Babel Nodes (Remote Machines)", icon: Server, run: () => setActiveView("nodes") },
    { label: "Open Modules & Plugins", icon: Blocks, run: () => setActiveView("modules") },
    { label: "Manage BYOK Providers", icon: Settings, run: () => openSettings("providers") }
  ].filter((a) => !query.trim() || a.label.toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-scrim pt-24 p-4" onClick={() => setActiveModal(null)}>
      <div className="anim-modal-in w-full max-w-lg overflow-hidden rounded-float bg-surface-3 shadow-overlay" onClick={(e) => e.stopPropagation()}>
        <div className="flex h-12 items-center border-b border-hairline px-4">
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setActiveModal(null);
              if (e.key === "Enter" && actions[0]) {
                setActiveModal(null);
                actions[0].run();
              }
            }}
            placeholder="Type a command..."
            className="w-full bg-transparent text-[14px] text-ink-1 placeholder:text-ink-3 focus:outline-none"
          />
        </div>
        <div className="max-h-80 overflow-y-auto p-2 space-y-0.5">
          {actions.map((a) => {
            const Icon = a.icon;
            return (
              <button
                key={a.label}
                type="button"
                onClick={() => {
                  setActiveModal(null);
                  a.run();
                }}
                className="flex h-9 w-full items-center gap-3 rounded-ctl px-3 text-[13px] text-ink-1 hover:bg-hover"
              >
                <Icon className="h-4 w-4 text-ink-2" strokeWidth={1.6} />
                <span>{a.label}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
