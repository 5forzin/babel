import type { CatalogModel, EffortLevel } from "@babel-harness/contracts";
import { ChevronDown, ChevronRight, RotateCcw } from "lucide-react";
import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { formatModelShortName } from "../lib/api";
import { inferModelFamily } from "../lib/models";
import { useBabelStore } from "../store/useBabelStore";
import { AnchoredPopover } from "./AnchoredPopover";

interface EffortOption {
  id: EffortLevel;
  label: string;
  tickLabel: string;
  hint: string;
  description: string;
}

const ALL_EFFORT_MAP: Record<EffortLevel, EffortOption> = {
  low: { id: "low", label: "Low", tickLabel: "Low", hint: "Fast", description: "Direct and lightweight." },
  medium: { id: "medium", label: "Medium", tickLabel: "Med", hint: "Balanced", description: "Balance of speed and depth." },
  high: { id: "high", label: "High", tickLabel: "High", hint: "Deep", description: "Deep reasoning for coding and debugging." },
  xhigh: { id: "xhigh", label: "Extra High", tickLabel: "X-High", hint: "Extended", description: "Extended reasoning budget." },
  max: { id: "max", label: "Max", tickLabel: "Max", hint: "Maximum", description: "Maximum reasoning capability." }
};

function getEffortOptionsForModel(model: CatalogModel | null | undefined): EffortOption[] {
  const supportsXHigh =
    Boolean(model?.reasoningLevels?.some((r) => r.toLowerCase() === "xhigh")) ||
    (model ? inferModelFamily(model) === "openai" : false);
  const ids: EffortLevel[] = supportsXHigh ? ["low", "medium", "high", "xhigh", "max"] : ["low", "medium", "high", "max"];
  return ids.map((id) => ALL_EFFORT_MAP[id]);
}

function solidFillForLevel(level: EffortLevel): string {
  switch (level) {
    case "low": return "var(--effort-low)";
    case "medium": return "var(--effort-medium)";
    case "high": return "var(--effort-high)";
    default: return "var(--effort-xhigh)";
  }
}

function EffortBars({ level, size = 14, className = "" }: { level: EffortLevel; size?: number; className?: string }) {
  const gradId = useId();
  const activeCount = level === "low" ? 1 : level === "medium" ? 2 : level === "high" ? 3 : 4;
  const heights = [4.2, 7.2, 10.2, 13.2];
  const isMax = level === "max";
  const solidFill = solidFillForLevel(level);

  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={`shrink-0 ${className}`.trim()}>
      {isMax && (
        <defs>
          <linearGradient id={gradId} x1="1" y1="8" x2="15" y2="8" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="oklch(0.64 0.090 262)" />
            <stop offset="35%" stopColor="oklch(0.70 0.080 148)" />
            <stop offset="70%" stopColor="oklch(0.72 0.082 82)" />
            <stop offset="100%" stopColor="oklch(0.65 0.092 315)" />
          </linearGradient>
        </defs>
      )}
      {heights.map((h, i) => {
        const lit = i < activeCount;
        return (
          <rect
            key={h}
            x={1.4 + i * 3.7}
            y={14.5 - h}
            width="2.2"
            height={h}
            rx="1.1"
            fill={lit ? (isMax ? `url(#${gradId})` : solidFill) : "currentColor"}
            style={{ opacity: lit ? 1 : 0.22 }}
          />
        );
      })}
    </svg>
  );
}

const TRACK_INSET = 2;
const THUMB_SIZE = 16;
const THUMB_CENTER_OFFSET = TRACK_INSET + THUMB_SIZE / 2;

export function EffortPicker({ onSelectDone }: { onSelectDone?: () => void }) {
  const manifest = useBabelStore((s) => s.manifest);
  const selectedModelId = useBabelStore((s) => s.selectedModelId);
  const effort = useBabelStore((s) => s.effort);
  const setEffort = useBabelStore((s) => s.setEffort);
  const composerPopover = useBabelStore((s) => s.composerPopover);
  const setComposerPopover = useBabelStore((s) => s.setComposerPopover);

  const open = composerPopover === "effort";
  const triggerRef = useRef<HTMLButtonElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const panelFocusRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const [dragRatio, setDragRatio] = useState<number | null>(null);

  const activeModel = useMemo(
    () => manifest?.models.find((m) => m.id === selectedModelId) ?? null,
    [manifest?.models, selectedModelId]
  );
  const modelName = useMemo(() => formatModelShortName(selectedModelId, manifest?.models), [selectedModelId, manifest?.models]);
  const options = useMemo(() => getEffortOptionsForModel(activeModel), [activeModel]);

  const activeIdx = useMemo(() => {
    const exact = options.findIndex((o) => o.id === effort);
    if (exact >= 0) return exact;
    const highIdx = options.findIndex((o) => o.id === "high");
    return highIdx >= 0 ? highIdx : options.length - 1;
  }, [options, effort]);

  const current = options[activeIdx] ?? options[0];
  const isMax = current.id === "max";

  useEffect(() => {
    if (open) requestAnimationFrame(() => panelFocusRef.current?.focus());
    else {
      setDragging(false);
      setDragRatio(null);
    }
  }, [open]);

  const selectIndex = (idx: number) => {
    const clamped = Math.max(0, Math.min(options.length - 1, idx));
    const next = options[clamped];
    if (next && next.id !== effort) setEffort(next.id);
  };

  const computeRatio = (clientX: number) => {
    const el = railRef.current;
    if (!el) return activeIdx / Math.max(1, options.length - 1);
    const rect = el.getBoundingClientRect();
    const usable = Math.max(1, rect.width - THUMB_CENTER_OFFSET * 2);
    return Math.max(0, Math.min(1, (clientX - (rect.left + THUMB_CENTER_OFFSET)) / usable));
  };

  const snappedRatio = activeIdx / Math.max(1, options.length - 1);
  const visualRatio = dragging && dragRatio !== null ? dragRatio : snappedRatio;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={`Reasoning effort: ${current.label}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setComposerPopover(open ? null : "effort")}
        className={`flex h-8 shrink-0 items-center gap-2 rounded-ctl px-2 text-[13px] leading-none transition-[background-color,color] duration-120 ease-snappy ${
          open ? "bg-active text-ink-1" : "text-ink-2 hover:bg-hover hover:text-ink-1"
        }`}
      >
        <EffortBars level={current.id} size={14} className="text-ink-2" />
        <span className={isMax || current.id === "high" || current.id === "xhigh" ? "font-medium text-ink-1" : ""}>
          {current.label}
        </span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-3" strokeWidth={1.6} />
      </button>

      <AnchoredPopover
        open={open}
        anchorRef={triggerRef}
        onClose={() => setComposerPopover(null)}
        width={260}
        maxHeight={160}
        minSpaceAbove={124}
        ariaLabel="Select reasoning effort"
      >
        <div
          ref={panelFocusRef}
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "Escape" || e.key === "Enter") {
              e.preventDefault();
              setComposerPopover(null);
              onSelectDone?.();
            } else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
              e.preventDefault();
              selectIndex(activeIdx + 1);
            } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
              e.preventDefault();
              selectIndex(activeIdx - 1);
            }
          }}
          className="p-3 focus:outline-none"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-1.5">
                <span className="text-[13px] font-semibold leading-[18px] tracking-[-0.01em] text-ink-1">
                  {current.label}
                </span>
                <span className="text-[11px] leading-[16px] text-ink-3">· {current.hint}</span>
              </div>
              <button
                type="button"
                onClick={() => setComposerPopover("models")}
                className="mt-0.5 inline-flex max-w-full items-center gap-0.5 text-[11px] leading-[14px] text-ink-3 hover:text-ink-1"
              >
                <span className="truncate">{modelName}</span>
                <ChevronRight className="h-3 w-3 shrink-0" strokeWidth={1.7} />
              </button>
            </div>
            <button
              type="button"
              onClick={() => setEffort("high")}
              disabled={current.id === "high"}
              aria-label="Reset effort to High"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1 disabled:opacity-30"
            >
              <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.6} />
            </button>
          </div>

          <div className="mt-3">
            <div
              ref={railRef}
              role="slider"
              aria-label="Reasoning effort"
              aria-valuemin={0}
              aria-valuemax={options.length - 1}
              aria-valuenow={activeIdx}
              aria-valuetext={current.label}
              onPointerDown={(e) => {
                e.preventDefault();
                e.currentTarget.setPointerCapture(e.pointerId);
                const r = computeRatio(e.clientX);
                setDragging(true);
                setDragRatio(r);
                selectIndex(Math.round(r * (options.length - 1)));
              }}
              onPointerMove={(e) => {
                if (!dragging) return;
                const r = computeRatio(e.clientX);
                setDragRatio(r);
                selectIndex(Math.round(r * (options.length - 1)));
              }}
              onPointerUp={(e) => {
                if (!dragging) return;
                const r = computeRatio(e.clientX);
                selectIndex(Math.round(r * (options.length - 1)));
                setDragging(false);
                setDragRatio(null);
                if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
              }}
              className={`relative flex h-6 w-full touch-none select-none items-center ${dragging ? "cursor-grabbing" : "cursor-pointer"}`}
            >
              <div
                className="relative h-5 w-full rounded-full bg-canvas/75"
                style={{ boxShadow: "inset 0 1px 2px oklch(0.08 0.01 260 / 0.65), inset 0 0 0 1px oklch(1 0 0 / 0.08)" }}
              >
                <div className="absolute inset-[2px] overflow-hidden rounded-full">
                  <div
                    aria-hidden="true"
                    className="absolute inset-y-0 left-0 overflow-hidden rounded-full"
                    style={{
                      width: `calc(${THUMB_SIZE}px + (100% - ${THUMB_SIZE}px) * ${visualRatio})`,
                      opacity: visualRatio <= 0.005 ? 0 : 1,
                      backgroundColor: solidFillForLevel(current.id),
                      transition: dragging ? "background-color 180ms ease" : "width 190ms cubic-bezier(0.23, 1, 0.32, 1), background-color 180ms ease"
                    }}
                  >
                    <div className="effort-rainbow-bar absolute inset-0" style={{ opacity: isMax ? 1 : 0, transition: "opacity 220ms ease" }} />
                  </div>
                  {options.map((opt, idx) => {
                    const stopRatio = idx / Math.max(1, options.length - 1);
                    return (
                      <span
                        key={opt.id}
                        aria-hidden="true"
                        style={{ left: `calc(${THUMB_SIZE / 2}px + (100% - ${THUMB_SIZE}px) * ${stopRatio})` }}
                        className="pointer-events-none absolute top-1/2 z-10 h-[3px] w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-ink-3/45"
                      />
                    );
                  })}
                </div>
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute top-[2px] z-20 h-4 w-4 rounded-full bg-cta-bg"
                  style={{
                    left: `calc(${TRACK_INSET}px + (100% - ${THUMB_CENTER_OFFSET * 2}px) * ${visualRatio})`,
                    boxShadow: "0 1px 3px oklch(0.08 0.01 260 / 0.55)",
                    transition: dragging ? "none" : "left 190ms cubic-bezier(0.23, 1, 0.32, 1)"
                  }}
                />
              </div>
            </div>

            <div className="relative mt-2 h-3.5 w-full select-none">
              {options.map((opt, idx) => {
                const stopRatio = idx / Math.max(1, options.length - 1);
                const selected = idx === activeIdx;
                const isFirst = idx === 0;
                const isLast = idx === options.length - 1;
                const style: React.CSSProperties = isFirst
                  ? { left: 0 }
                  : isLast
                    ? { right: 0 }
                    : { left: `calc(${THUMB_CENTER_OFFSET}px + (100% - ${THUMB_CENTER_OFFSET * 2}px) * ${stopRatio})` };
                return (
                  <button
                    key={opt.id}
                    type="button"
                    tabIndex={-1}
                    onClick={() => selectIndex(idx)}
                    style={style}
                    className={`absolute top-0 text-[11px] leading-none ${!isFirst && !isLast ? "-translate-x-1/2" : ""} ${
                      selected ? "font-medium text-ink-1" : "text-ink-3 hover:text-ink-2"
                    }`}
                  >
                    {opt.tickLabel}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </AnchoredPopover>
    </>
  );
}
