import { ArrowUp, Check, ChevronDown, Plus, Server, ShieldAlert, Square } from "lucide-react";
import { useEffect, useRef } from "react";
import { useBabelStore } from "../store/useBabelStore";
import { AnchoredPopover } from "./AnchoredPopover";
import { EffortPicker } from "./EffortPicker";
import { ModelPicker } from "./ModelPicker";
import { PermissionPicker } from "./PermissionPicker";

function NodePicker({ onSelectDone }: { onSelectDone?: () => void }) {
  const nodes = useBabelStore((s) => s.nodes);
  const selectedNodeId = useBabelStore((s) => s.selectedNodeId);
  const setSelectedNodeId = useBabelStore((s) => s.setSelectedNodeId);
  const composerPopover = useBabelStore((s) => s.composerPopover);
  const setComposerPopover = useBabelStore((s) => s.setComposerPopover);

  const open = composerPopover === "node";
  const triggerRef = useRef<HTMLButtonElement>(null);
  const active = nodes.find((n) => n.id === selectedNodeId) ?? nodes[0];

  if (nodes.length <= 1) return null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setComposerPopover(open ? null : "node")}
        className={`flex h-8 shrink-0 items-center gap-1.5 rounded-ctl px-2 text-[12px] leading-none transition-colors ${
          open ? "bg-active text-ink-1" : "text-ink-2 hover:bg-hover hover:text-ink-1"
        }`}
      >
        <Server className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
        <span className="max-w-[96px] truncate">{active?.isLocal ? "Local" : active?.name ?? "Local"}</span>
        <ChevronDown className="h-3 w-3 text-ink-3" />
      </button>

      <AnchoredPopover open={open} anchorRef={triggerRef} onClose={() => setComposerPopover(null)} width={260} maxHeight={260} ariaLabel="Select execution machine">
        <div className="p-2 space-y-1">
          <div className="px-2 pb-1 text-[11px] font-medium text-ink-3">Execution Machine (Babel Node)</div>
          {nodes.map((n) => (
            <button
              key={n.id}
              type="button"
              onClick={() => {
                setSelectedNodeId(n.id);
                setComposerPopover(null);
                onSelectDone?.();
              }}
              className="flex w-full items-center justify-between gap-2 rounded-ctl px-2.5 py-2 text-left hover:bg-hover"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className={`h-2 w-2 rounded-full ${n.status === "online" ? "bg-success" : "bg-ink-3/50"}`} />
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-medium text-ink-1">{n.name}</div>
                  <div className="truncate text-[11px] text-ink-3">{n.isLocal ? "This machine" : n.endpoint}</div>
                </div>
              </div>
              {selectedNodeId === n.id && <Check className="h-3.5 w-3.5 text-ink-1" />}
            </button>
          ))}
        </div>
      </AnchoredPopover>
    </>
  );
}

export function Composer({ autoFocus = false }: { autoFocus?: boolean }) {
  const composerDraft = useBabelStore((s) => s.composerDraft);
  const guardResult = useBabelStore((s) => s.guardResult);
  const streamingActive = useBabelStore((s) => s.streaming.active);
  const setComposerDraft = useBabelStore((s) => s.setComposerDraft);
  const setActiveModal = useBabelStore((s) => s.setActiveModal);
  const setComposerPopover = useBabelStore((s) => s.setComposerPopover);
  const sendPrompt = useBabelStore((s) => s.sendPrompt);
  const cancelActiveTurn = useBabelStore((s) => s.cancelActiveTurn);
  const redactDraftSecrets = useBabelStore((s) => s.redactDraftSecrets);
  const dismissGuard = useBabelStore((s) => s.dismissGuard);

  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (autoFocus) textareaRef.current?.focus();
  }, [autoFocus]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(208, Math.max(40, el.scrollHeight))}px`;
  }, [composerDraft]);

  const focusInput = () => requestAnimationFrame(() => textareaRef.current?.focus());

  const handleSubmit = () => {
    if (streamingActive || !composerDraft.trim()) return;
    setComposerPopover(null);
    void sendPrompt();
  };

  return (
    <div className="w-full space-y-2">
      {guardResult && (
        <div role="alert" className="anim-msg-in rounded-float bg-surface-2 p-4 text-[13px] leading-[20px] shadow-capsule">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2">
              <ShieldAlert className="mt-[2px] h-4 w-4 shrink-0 text-danger" strokeWidth={1.6} />
              <div>
                <div className="font-medium text-ink-1">
                  {!guardResult.allowed ? "Blocked by Secret Guard" : "Potential credential detected in prompt"}
                </div>
                <p className="mt-1 text-ink-2">
                  {guardResult.reason || guardResult.findings.map((f) => `${f.label} (${f.matchPreview})`).join(" · ")}
                </p>
              </div>
            </div>
            <button type="button" onClick={dismissGuard} className="flex h-7 items-center rounded-ctl px-2 text-[12px] text-ink-3 hover:bg-hover hover:text-ink-1">
              Dismiss
            </button>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2 pl-6">
            {guardResult.findings.length > 0 && (
              <button type="button" onClick={redactDraftSecrets} className="flex h-8 items-center rounded-ctl bg-cta-bg px-3 text-[13px] font-medium text-cta-fg hover:bg-cta-hover">
                Redact automatically
              </button>
            )}
            {guardResult.allowed && (
              <button type="button" onClick={() => void sendPrompt(undefined, { allowWithFindings: true })} className="flex h-8 items-center rounded-ctl px-3 text-[13px] text-ink-2 hover:bg-hover hover:text-ink-1">
                Send anyway
              </button>
            )}
          </div>
        </div>
      )}

      <div className="composer">
        <textarea
          ref={textareaRef}
          aria-label="Message Babel"
          rows={1}
          value={composerDraft}
          onChange={(e) => setComposerDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              handleSubmit();
            }
          }}
          placeholder="Ask Babel anything..."
          className="block max-h-[208px] w-full resize-none overflow-y-auto bg-transparent px-2 py-2 text-[15px] leading-[24px] text-ink-1 placeholder:text-ink-3"
        />

        <div className="mt-2 flex h-8 min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
            <button
              type="button"
              aria-label="Command palette"
              onClick={() => setActiveModal("commands")}
              title="Commands (Ctrl+K)"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-ctl text-ink-2 hover:bg-hover hover:text-ink-1"
            >
              <Plus className="h-4 w-4 shrink-0" strokeWidth={1.6} />
            </button>

            <ModelPicker onSelectDone={focusInput} />
            <EffortPicker onSelectDone={focusInput} />
            <PermissionPicker onSelectDone={focusInput} />
            <NodePicker onSelectDone={focusInput} />
          </div>

          {streamingActive ? (
            <button
              type="button"
              aria-label="Stop execution"
              onClick={() => void cancelActiveTurn()}
              className="anim-icon-swap flex h-8 w-8 shrink-0 items-center justify-center rounded-ctl bg-cta-bg text-cta-fg hover:bg-cta-hover"
            >
              <Square className="h-3 w-3 shrink-0 fill-current" />
            </button>
          ) : (
            <button
              type="button"
              aria-label="Send message"
              disabled={!composerDraft.trim()}
              onClick={handleSubmit}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-ctl bg-cta-bg text-cta-fg hover:bg-cta-hover disabled:cursor-not-allowed disabled:bg-active disabled:text-ink-3"
            >
              <ArrowUp className="h-4 w-4 shrink-0" strokeWidth={2} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
