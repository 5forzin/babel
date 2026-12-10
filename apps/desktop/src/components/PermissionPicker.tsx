import type { PermissionMode } from "@babel-harness/contracts";
import { Check, ChevronDown, Eye, Lock, Shield, ShieldAlert } from "lucide-react";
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
  { id: "review", label: "Review", triggerLabel: "Review", description: "Read-only · no edits or commands", icon: Eye },
  { id: "ask", label: "Standard", triggerLabel: "Standard", description: "Asks before edits and commands", icon: Lock },
  { id: "auto", label: "Auto", triggerLabel: "Auto", description: "Edits freely · asks for commands", icon: Shield },
  { id: "full", label: "Turbo", triggerLabel: "Turbo", description: "Edits and runs without asking", icon: ShieldAlert }
];

export function PermissionPicker({
  onSelectDone,
  align = "left"
}: {
  onSelectDone?: () => void;
  align?: "left" | "right";
}) {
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
        className={`flex h-8 min-w-0 shrink items-center gap-1.5 rounded-ctl px-2 text-[12.5px] leading-none transition-[background-color,color] duration-120 ease-snappy ${
          open ? "bg-active text-ink-1" : "text-ink-2 hover:bg-hover hover:text-ink-1"
        }`}
      >
        <TriggerIcon className="h-3.5 w-3.5 shrink-0 text-ink-2" strokeWidth={1.65} />
        <span className="truncate font-medium">{current.triggerLabel}</span>
        <ChevronDown className="h-3 w-3 shrink-0 text-ink-3" strokeWidth={1.7} />
      </button>

      <AnchoredPopover
        open={open}
        anchorRef={triggerRef}
        onClose={() => setComposerPopover(null)}
        width={248}
        align={align}
        maxHeight={260}
        minSpaceAbove={200}
        ariaLabel="Agent permission mode"
      >
        <div role="listbox" className="p-1.5 select-none">
          <div className="px-2 pb-1.5 pt-1 text-[11px] font-medium text-ink-3">Agent Mode</div>
          <div className="space-y-0.5">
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
                  className={`flex w-full items-center justify-between gap-2 rounded-ctl px-2 py-1.5 text-left transition-colors ${
                    selected ? "bg-surface-2" : "hover:bg-hover"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Icon
                      className={`h-3.5 w-3.5 shrink-0 ${selected ? "text-ink-1" : "text-ink-3"}`}
                      strokeWidth={1.7}
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className={`text-[12.5px] leading-[16px] ${selected ? "font-medium text-ink-1" : "text-ink-1/85"}`}>
                          {opt.label}
                        </span>
                        {isDefault && (
                          <span className="rounded-full bg-surface-3 px-1.5 py-0.5 text-[9.5px] leading-none text-ink-3">
                            Default
                          </span>
                        )}
                      </div>
                      <div className="truncate text-[11px] leading-[15px] text-ink-3">{opt.description}</div>
                    </div>
                  </div>
                  {selected && <Check className="h-3.5 w-3.5 shrink-0 text-ink-1" strokeWidth={2} />}
                </button>
              );
            })}
          </div>
        </div>
      </AnchoredPopover>
    </>
  );
}
