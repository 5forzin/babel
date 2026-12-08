import { Check, ChevronDown, Plus, RefreshCw, Search, Settings2, Star, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatModelShortName, formatTokens } from "../lib/api";
import { inferModelFamily, loadPinnedModelIds, MODEL_FAMILIES, savePinnedModelIds, type ModelFamily } from "../lib/models";
import { useBabelStore } from "../store/useBabelStore";
import { AnchoredPopover } from "./AnchoredPopover";
import { ProviderLogo } from "./ProviderLogo";

export function ModelPicker({ onSelectDone }: { onSelectDone?: () => void }) {
  const manifest = useBabelStore((s) => s.manifest);
  const selectedModelId = useBabelStore((s) => s.selectedModelId);
  const hiddenModelIds = useBabelStore((s) => s.hiddenModelIds);
  const setSelectedModelId = useBabelStore((s) => s.setSelectedModelId);
  const refreshBootstrap = useBabelStore((s) => s.refreshBootstrap);
  const loadingBootstrap = useBabelStore((s) => s.loadingBootstrap);
  const composerPopover = useBabelStore((s) => s.composerPopover);
  const setComposerPopover = useBabelStore((s) => s.setComposerPopover);
  const openSettings = useBabelStore((s) => s.openSettings);

  const open = composerPopover === "models";
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [familyFilter, setFamilyFilter] = useState<ModelFamily | "ALL">("ALL");
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => loadPinnedModelIds());

  const models = useMemo(() => {
    const raw = manifest?.models ?? [];
    const hidden = new Set(hiddenModelIds);
    const vis = raw.filter((m) => !hidden.has(m.id));
    return vis.length > 0 ? vis : raw;
  }, [manifest?.models, hiddenModelIds]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models
      .filter((m) => {
        const fam = inferModelFamily(m);
        if (familyFilter !== "ALL" && fam !== familyFilter) return false;
        if (!q) return true;
        return m.label.toLowerCase().includes(q) || m.id.toLowerCase().includes(q) || m.provider.toLowerCase().includes(q);
      })
      .sort((a, b) => {
        const ap = pinnedIds.includes(a.id) ? 0 : 1;
        const bp = pinnedIds.includes(b.id) ? 0 : 1;
        if (ap !== bp) return ap - bp;
        return a.label.localeCompare(b.label);
      });
  }, [models, query, familyFilter, pinnedIds]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setFamilyFilter("ALL");
      requestAnimationFrame(() => searchRef.current?.focus());
    }
  }, [open]);

  const activeModel = models.find((m) => m.id === selectedModelId) ?? null;
  const activeFamily = activeModel ? inferModelFamily(activeModel) : "anthropic";
  const label = formatModelShortName(selectedModelId, models);

  const togglePin = (id: string) => {
    setPinnedIds((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [id, ...prev];
      savePinnedModelIds(next);
      return next;
    });
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={`Selected model: ${label}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setComposerPopover(open ? null : "models")}
        className={`flex h-8 min-w-0 max-w-[228px] items-center gap-2 rounded-ctl px-2 text-[13px] leading-none transition-[background-color,color] duration-120 ease-snappy ${
          open ? "bg-active text-ink-1" : "text-ink-2 hover:bg-hover hover:text-ink-1"
        }`}
      >
        <ProviderLogo family={activeFamily} modelId={selectedModelId} size={14} />
        <span className="truncate font-medium text-ink-1">{label}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-3" strokeWidth={1.6} />
      </button>

      <AnchoredPopover
        open={open}
        anchorRef={triggerRef}
        onClose={() => setComposerPopover(null)}
        width={400}
        maxHeight={440}
        minSpaceAbove={240}
        ariaLabel="Select model"
      >
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex h-11 shrink-0 items-center gap-2 border-b border-hairline px-3">
            <Search className="h-4 w-4 shrink-0 text-ink-3" strokeWidth={1.6} />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ${models.length} models...`}
              className="min-w-0 flex-1 bg-transparent text-[13px] text-ink-1 placeholder:text-ink-3 focus:outline-none"
            />
            {query && (
              <button type="button" onClick={() => setQuery("")} className="flex h-6 w-6 items-center justify-center rounded-tiny text-ink-3 hover:bg-hover">
                <X className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              title="Refresh models"
              onClick={() => void refreshBootstrap()}
              className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingBootstrap ? "animate-spin" : ""}`} />
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-hairline px-2 py-2">
            <button
              type="button"
              onClick={() => setFamilyFilter("ALL")}
              className={`flex h-7 shrink-0 items-center rounded-ctl px-2 text-[12px] ${
                familyFilter === "ALL" ? "bg-active font-medium text-ink-1" : "text-ink-3 hover:bg-hover hover:text-ink-1"
              }`}
            >
              All
            </button>
            {MODEL_FAMILIES.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFamilyFilter(f.id)}
                className={`flex h-7 shrink-0 items-center gap-1 rounded-ctl px-2 text-[12px] ${
                  familyFilter === f.id ? "bg-active font-medium text-ink-1" : "text-ink-3 hover:bg-hover hover:text-ink-1"
                }`}
              >
                <ProviderLogo family={f.id} size={12} />
                <span>{f.shortLabel}</span>
              </button>
            ))}
          </div>

          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
            {filtered.length === 0 ? (
              <div className="space-y-3 py-8 text-center text-[13px] text-ink-3">
                <div>No models configured yet.</div>
                <button
                  type="button"
                  onClick={() => {
                    setComposerPopover(null);
                    openSettings("providers");
                  }}
                  className="inline-flex h-8 items-center gap-1.5 rounded-ctl bg-cta-bg px-3 text-[12px] font-medium text-cta-fg"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add Provider</span>
                </button>
              </div>
            ) : (
              filtered.map((m) => {
                const fam = inferModelFamily(m);
                const selected = m.id === selectedModelId;
                const pinned = pinnedIds.includes(m.id);
                return (
                  <div key={m.id} className="group flex items-center rounded-ctl pr-1 hover:bg-hover">
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedModelId(m.id);
                        setComposerPopover(null);
                        onSelectDone?.();
                      }}
                      className="flex min-w-0 flex-1 items-center justify-between gap-2 px-2 py-2 text-left"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <ProviderLogo family={fam} modelId={m.id} size={14} />
                        <div className="min-w-0">
                          <div className="truncate text-[13px] font-medium text-ink-1">{m.label}</div>
                          <div className="truncate text-[11px] text-ink-3">{m.provider}</div>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {m.contextTokens && <span className="text-[11px] text-ink-3 tabular-nums">{formatTokens(m.contextTokens)}</span>}
                        <span className="flex w-4 justify-center">{selected && <Check className="h-4 w-4 text-ink-1" />}</span>
                      </div>
                    </button>
                    <button
                      type="button"
                      aria-label={pinned ? "Unpin" : "Pin"}
                      onClick={() => togglePin(m.id)}
                      className={`flex h-6 w-6 items-center justify-center rounded-tiny ${
                        pinned ? "text-warning opacity-100" : "text-ink-3 opacity-0 group-hover:opacity-100"
                      }`}
                    >
                      <Star className={`h-3.5 w-3.5 ${pinned ? "fill-current" : ""}`} />
                    </button>
                  </div>
                );
              })
            )}
          </div>

          <div className="flex h-9 shrink-0 items-center justify-between border-t border-hairline px-3 text-[11px] text-ink-3">
            <button
              type="button"
              onClick={() => {
                setComposerPopover(null);
                openSettings("providers");
              }}
              className="flex items-center gap-1 rounded-tiny px-1 hover:text-ink-1"
            >
              <Settings2 className="h-3.5 w-3.5" />
              <span>Manage Providers</span>
            </button>
            <span>BYOK · Local</span>
          </div>
        </div>
      </AnchoredPopover>
    </>
  );
}
