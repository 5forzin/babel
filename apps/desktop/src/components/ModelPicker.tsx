import { Check, ChevronDown, Plus, RefreshCw, Search, Settings2, Star, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatModelShortName, formatTokens, prettifyModelLabel } from "../lib/api";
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

  const availableFamilies = useMemo(() => {
    const present = new Set<ModelFamily>();
    for (const m of models) present.add(inferModelFamily(m));
    return MODEL_FAMILIES.filter((f) => present.has(f.id));
  }, [models]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models
      .filter((m) => {
        const fam = inferModelFamily(m);
        if (familyFilter !== "ALL" && fam !== familyFilter) return false;
        if (!q) return true;
        const pretty = prettifyModelLabel(m.label).toLowerCase();
        return (
          pretty.includes(q) ||
          m.label.toLowerCase().includes(q) ||
          m.id.toLowerCase().includes(q) ||
          m.provider.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        const ap = pinnedIds.includes(a.id) ? 0 : 1;
        const bp = pinnedIds.includes(b.id) ? 0 : 1;
        if (ap !== bp) return ap - bp;
        return prettifyModelLabel(a.label).localeCompare(prettifyModelLabel(b.label));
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
        className={`flex h-8 min-w-0 max-w-[196px] items-center gap-1.5 rounded-ctl px-2 text-[12.5px] leading-none transition-[background-color,color] duration-120 ease-snappy ${
          open ? "bg-active text-ink-1" : "text-ink-2 hover:bg-hover hover:text-ink-1"
        }`}
      >
        <ProviderLogo family={activeFamily} modelId={selectedModelId} size={14} />
        <span className="truncate font-medium text-ink-1">{label}</span>
        <ChevronDown className="h-3 w-3 shrink-0 text-ink-3" strokeWidth={1.7} />
      </button>

      <AnchoredPopover
        open={open}
        anchorRef={triggerRef}
        onClose={() => setComposerPopover(null)}
        width={304}
        maxHeight={340}
        minSpaceAbove={210}
        ariaLabel="Select model"
      >
        <div className="flex min-h-0 flex-1 flex-col select-none">
          {/* Compact Search Bar */}
          <div className="flex h-9 shrink-0 items-center gap-2 border-b border-hairline px-2.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-ink-3" strokeWidth={1.6} />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ${models.length} models...`}
              className="min-w-0 flex-1 bg-transparent text-[12.5px] text-ink-1 placeholder:text-ink-3 focus:outline-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="flex h-5 w-5 items-center justify-center rounded-tiny text-ink-3 hover:bg-hover hover:text-ink-1"
              >
                <X className="h-3 w-3" />
              </button>
            )}
            <button
              type="button"
              title="Refresh models"
              onClick={() => void refreshBootstrap()}
              className="flex h-6 w-6 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
            >
              <RefreshCw className={`h-3 w-3 ${loadingBootstrap ? "animate-spin" : ""}`} />
            </button>
          </div>

          {/* Only show families that actually exist in the catalog */}
          {availableFamilies.length > 1 && (
            <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-hairline px-2 py-1.5">
              <button
                type="button"
                onClick={() => setFamilyFilter("ALL")}
                className={`flex h-6 shrink-0 items-center rounded-full px-2 text-[11px] transition-colors ${
                  familyFilter === "ALL" ? "bg-active font-medium text-ink-1" : "text-ink-3 hover:bg-hover hover:text-ink-1"
                }`}
              >
                All
              </button>
              {availableFamilies.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setFamilyFilter(f.id)}
                  className={`flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] transition-colors ${
                    familyFilter === f.id ? "bg-active font-medium text-ink-1" : "text-ink-3 hover:bg-hover hover:text-ink-1"
                  }`}
                >
                  <ProviderLogo family={f.id} size={11} />
                  <span>{f.shortLabel}</span>
                </button>
              ))}
            </div>
          )}

          {/* Compact Single-Line Model List */}
          <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5">
            {filtered.length === 0 ? (
              <div className="space-y-2.5 py-6 text-center text-[12.5px] text-ink-3">
                <div>No matching models.</div>
                <button
                  type="button"
                  onClick={() => {
                    setComposerPopover(null);
                    openSettings("providers");
                  }}
                  className="inline-flex h-7 items-center gap-1 rounded-full bg-cta-bg px-3 text-[11.5px] font-medium text-cta-fg"
                >
                  <Plus className="h-3 w-3" />
                  <span>Add Provider</span>
                </button>
              </div>
            ) : (
              filtered.map((m) => {
                const fam = inferModelFamily(m);
                const selected = m.id === selectedModelId;
                const pinned = pinnedIds.includes(m.id);
                const displayName = prettifyModelLabel(m.label);
                return (
                  <div
                    key={m.id}
                    className={`group flex h-8 items-center rounded-ctl pr-1 transition-colors ${
                      selected ? "bg-surface-2" : "hover:bg-hover"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedModelId(m.id);
                        setComposerPopover(null);
                        onSelectDone?.();
                      }}
                      title={`${displayName} · ${m.provider}`}
                      className="flex min-w-0 flex-1 items-center justify-between gap-2 px-2 text-left"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <ProviderLogo family={fam} modelId={m.id} size={13} />
                        <span className={`truncate text-[12.5px] ${selected ? "font-medium text-ink-1" : "text-ink-1/85"}`}>
                          {displayName}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {m.contextTokens && (
                          <span className="text-[10.5px] text-ink-3 tabular-nums">{formatTokens(m.contextTokens)}</span>
                        )}
                        {selected && <Check className="h-3.5 w-3.5 text-ink-1" strokeWidth={2} />}
                      </div>
                    </button>
                    <button
                      type="button"
                      aria-label={pinned ? "Unpin" : "Pin"}
                      onClick={() => togglePin(m.id)}
                      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-tiny transition-opacity ${
                        pinned ? "text-warning opacity-100" : "text-ink-3 opacity-0 hover:text-ink-1 group-hover:opacity-100"
                      }`}
                    >
                      <Star className={`h-3 w-3 ${pinned ? "fill-current" : ""}`} />
                    </button>
                  </div>
                );
              })
            )}
          </div>

          {/* Compact Footer */}
          <div className="flex h-8 shrink-0 items-center justify-between border-t border-hairline px-2.5 text-[11px] text-ink-3">
            <button
              type="button"
              onClick={() => {
                setComposerPopover(null);
                openSettings("providers");
              }}
              className="flex items-center gap-1 rounded-tiny px-1 py-0.5 hover:text-ink-1"
            >
              <Settings2 className="h-3 w-3" />
              <span>Providers</span>
            </button>
            <span className="tabular-nums">{filtered.length} models</span>
          </div>
        </div>
      </AnchoredPopover>
    </>
  );
}
