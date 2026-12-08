import type { PermissionMode } from "@babel-harness/contracts";
import { Check, ChevronDown, Eye, Info, Lock, Shield, ShieldAlert } from "lucide-react";
import React, { useRef } from "react";
import { useBabelStore } from "../store/useBabelStore";
import { AnchoredPopover } from "./AnchoredPopover";

export interface PermissionOption {
  id: PermissionMode;
  label: string;
  triggerLabel: string;
  description: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
}

export const PERMISSION_OPTIONS: PermissionOption[] = [
  { id: "review", label: "Review", triggerLabel: "Review", description: "Read-only; every edit or command asks first.", icon: Eye },
  { id: "ask", label: "Standard", triggerLabel: "Standard", description: "Asks before sensitive writes or shell actions.", icon: Lock },
  { id: "auto", label: "Auto", triggerLabel: "Auto", description: "Edits files and invokes safe tools automatically.", icon: Shield },
  { id: "full", label: "Turbo", triggerLabel: "Turbo", description: "Full autonomy across workspace tools and nodes.", icon: ShieldAlert }
];

export function PermissionPicker({ onSelectDone }: { onSelectDone?: () => void }) {
  const permissionMode = useBabelStore((s) => s.permissionMode);
  const setPermissionMode = useBabelStore((s) => s.setPermissionMode);
  const userDefaultMode = useBabelStore((s) => s.profile?.permissionMode ?? "ask");
  const composerPopover = useBabelStore((s) => s.composerPopover);
  const setComposerPopover = useBabelStore((s) => s.setComposerPopover);

  const open = composerPopover === "mode";
  const triggerRef = useRef<HTMLButtonElement>(null);
  const current = PERMISSION_OPTIONS.find((opt) => opt.id === permissionMode) ?? PERMISSION_OPTIONS[1];
  const TriggerIcon = current.icon;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={`Agent permission mode: ${current.label}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setComposerPopover(open ? null : "mode")}
        className={`flex h-8 min-w-0 shrink items-center gap-2 rounded-ctl px-2 text-[13px] leading-none transition-[background-color,color] duration-120 ease-snappy ${
          open ? "bg-active text-ink-1" : "text-ink-2 hover:bg-hover hover:text-ink-1"
        }`}
      >
        <TriggerIcon className="h-3.5 w-3.5 shrink-0 text-ink-2" strokeWidth={1.65} />
        <span className="truncate">{current.triggerLabel}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-3" strokeWidth={1.6} />
      </button>

      <AnchoredPopover
        open={open}
        anchorRef={triggerRef}
        onClose={() => setComposerPopover(null)}
        width={340}
        maxHeight={340}
        minSpaceAbove={240}
        ariaLabel="Session permission mode"
      >
        <div role="listbox" className="p-2">
          <div className="flex items-center gap-2 px-3 pb-2 pt-1 text-[12px] font-medium text-ink-3">
            <span>This conversation</span>
            <Info className="h-3.5 w-3.5" strokeWidth={1.6} />
          </div>
          <div className="space-y-1">
            {PERMISSION_OPTIONS.map((opt) => {
              const Icon = opt.icon;
              const selected = opt.id === permissionMode;
              const isDefault = opt.id === userDefaultMode;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onClick={() => {
                    setPermissionMode(opt.id);
                    setComposerPopover(null);
                    onSelectDone?.();
                  }}
                  className="flex w-full items-center justify-between gap-3 rounded-ctl px-3 py-2 text-left transition-colors hover:bg-hover"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <Icon className={`h-4 w-4 shrink-0 ${selected ? "text-ink-1" : "text-ink-2"}`} strokeWidth={1.65} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className={`text-[13px] leading-[18px] ${selected ? "font-semibold text-ink-1" : "font-medium text-ink-1/85"}`}>
                          {opt.label}
                        </span>
                        {isDefault && (
                          <span className="rounded-full border border-hairline bg-surface-2 px-2 py-0.5 text-[10px] leading-none text-ink-3">
                            Default
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 text-[12px] leading-[16px] text-ink-3">{opt.description}</div>
                    </div>
                  </div>
                  <span className="flex w-4 shrink-0 justify-center">
                    {selected && <Check className="h-4 w-4 text-ink-1" strokeWidth={1.8} />}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </AnchoredPopover>
    </>
  );
}
