import type { EffortLevel } from "@babel-harness/contracts";
import { HelpCircle, Sparkles } from "lucide-react";
import { useEffect, useRef } from "react";
import { useBabelStore } from "../store/useBabelStore";
import { AnchoredPopover } from "./AnchoredPopover";

interface EffortStep {
  id: EffortLevel;
  label: string;
}

const EFFORT_STEPS: EffortStep[] = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra" },
  { id: "max", label: "Max" }
];

const EDGE = 11;

export function EffortPicker({ onSelectDone }: { onSelectDone?: () => void }) {
  const effort = useBabelStore((s) => s.effort);
  const setEffort = useBabelStore((s) => s.setEffort);
  const composerPopover = useBabelStore((s) => s.composerPopover);
  const setComposerPopover = useBabelStore((s) => s.setComposerPopover);

  const open = composerPopover === "effort";
  const triggerRef = useRef<HTMLButtonElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);

  const rawIdx = EFFORT_STEPS.findIndex((s) => s.id === effort);
  const effortIndex = rawIdx >= 0 ? rawIdx : 2;
  const current = EFFORT_STEPS[effortIndex] ?? EFFORT_STEPS[2];
  const isMax = effortIndex === EFFORT_STEPS.length - 1;

  useEffect(() => {
    if (open) {
      requestAnimationFrame(() => trackRef.current?.focus({ preventScroll: true }));
    }
  }, [open]);

  const setByIndex = (idx: number) => {
    const nextIdx = Math.max(0, Math.min(EFFORT_STEPS.length - 1, idx));
    const step = EFFORT_STEPS[nextIdx];
    if (step && step.id !== effort) {
      setEffort(step.id);
    }
  };

  const effortFromPointer = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = (e.clientX - rect.left - EDGE) / Math.max(1, rect.width - 2 * EDGE);
    setByIndex(Math.round(ratio * (EFFORT_STEPS.length - 1)));
  };

  const onTrackKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const delta =
      e.key === "ArrowRight" || e.key === "ArrowUp"
        ? 1
        : e.key === "ArrowLeft" || e.key === "ArrowDown"
          ? -1
          : 0;
    if (delta) {
      e.preventDefault();
      setByIndex(effortIndex + delta);
    } else if (e.key === "Home") {
      e.preventDefault();
      setByIndex(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setByIndex(EFFORT_STEPS.length - 1);
    } else if (e.key === "Escape" || e.key === "Enter") {
      e.preventDefault();
      setComposerPopover(null);
      onSelectDone?.();
    }
  };

  const stepAt = (i: number) =>
    `calc(${EDGE}px + (100% - ${EDGE * 2}px) * ${i / Math.max(1, EFFORT_STEPS.length - 1)})`;
  const fillAt = (i: number) =>
    i === EFFORT_STEPS.length - 1 ? "100%" : `calc(${stepAt(i)} + 7px)`;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={`Reasoning effort: ${current.label}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-max={isMax ? "" : undefined}
        onClick={() => setComposerPopover(open ? null : "effort")}
        className={`flex h-8 shrink-0 items-center gap-1.5 rounded-ctl px-2 text-[12.5px] font-medium leading-none transition-colors ${
          isMax
            ? open
              ? "bg-spark/15 text-spark"
              : "text-spark hover:bg-spark/12"
            : open
              ? "bg-active text-ink-1"
              : "text-ink-2 hover:bg-hover hover:text-ink-1"
        }`}
      >
        <Sparkles className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />
        <span>{current.label}</span>
      </button>

      <AnchoredPopover
        open={open}
        anchorRef={triggerRef}
        onClose={() => setComposerPopover(null)}
        width={252}
        maxHeight={148}
        minSpaceAbove={118}
        ariaLabel="Effort"
      >
        <div className="px-3.5 pt-3 pb-3.5 select-none">
          {/* Header: Effort · Active Level · Help */}
          <div className="flex items-center gap-2 text-[13px] leading-[18px]">
            <span className="text-ink-3">Effort</span>
            <span className={`font-medium transition-colors ${isMax ? "text-spark" : "text-ink-1"}`}>
              {current.label}
            </span>
            <span
              className="ml-auto inline-flex text-ink-3"
              title="Higher effort thinks longer before answering. Max activates extended reasoning."
            >
              <HelpCircle className="h-3.5 w-3.5" strokeWidth={1.7} />
            </span>
          </div>

          {/* Axis labels */}
          <div className="mt-3 flex items-center justify-between text-[12px] leading-[16px] text-ink-3">
            <span>Faster</span>
            <span>Smarter</span>
          </div>

          {/* Continuous Tactile Pill Slider */}
          <div
            ref={trackRef}
            role="slider"
            tabIndex={0}
            aria-label="Effort"
            aria-valuemin={0}
            aria-valuemax={EFFORT_STEPS.length - 1}
            aria-valuenow={effortIndex}
            aria-valuetext={current.label}
            data-max={isMax ? "" : undefined}
            className="babel-effort-track mt-2"
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                /* ignore */
              }
              e.currentTarget.focus({ preventScroll: true });
              effortFromPointer(e);
            }}
            onPointerMove={(e) => {
              if (e.buttons & 1) effortFromPointer(e);
            }}
            onKeyDown={onTrackKeyDown}
          >
            <span className="babel-effort-fill" style={{ width: fillAt(effortIndex) }} />
            {EFFORT_STEPS.map((step, i) => (
              <i key={step.id} className="babel-effort-dot" style={{ left: stepAt(i) }} />
            ))}
            <span className="babel-effort-thumb" style={{ left: stepAt(effortIndex) }} />
          </div>
        </div>
      </AnchoredPopover>
    </>
  );
}
