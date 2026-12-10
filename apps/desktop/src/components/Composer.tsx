import { ArrowUp, Check, ChevronDown, Plus, ShieldAlert, Square } from "lucide-react";
import { useEffect, useRef } from "react";
import { useBabelStore } from "../store/useBabelStore";
import { AnchoredPopover } from "./AnchoredPopover";
import { IconNodes } from "./BabelIcons";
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
        <IconNodes size={14} className="shrink-0" />
        <span className="max-w-[96px] truncate">{active?.isLocal ? "Local" : active?.name ?? "Local"}</span>
        <ChevronDown className="h-3 w-3 text-ink-3" />
      </button>

      <AnchoredPopover
        open={open}
        anchorRef={triggerRef}
        onClose={() => setComposerPopover(null)}
        width={260}
        maxHeight={260}
        ariaLabel="Select execution machine"
      >
        <div className="space-y-1 p-2">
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

interface SparkParticle {
  x: number;
  y: number;
  r: number;
  vy: number;
  sway: number;
  phase: number;
  life: number;
  span: number;
}

export function Composer({ autoFocus = false }: { autoFocus?: boolean }) {
  const composerDraft = useBabelStore((s) => s.composerDraft);
  const composerFocusRequests = useBabelStore((s) => s.composerFocusRequests);
  const guardResult = useBabelStore((s) => s.guardResult);
  const streamingActive = useBabelStore((s) => s.streaming.active);
  const effort = useBabelStore((s) => s.effort);
  const theme = useBabelStore((s) => s.theme);
  const sendKey = useBabelStore((s) => s.uiPrefs.sendKey);
  const setComposerDraft = useBabelStore((s) => s.setComposerDraft);
  const setActiveModal = useBabelStore((s) => s.setActiveModal);
  const setComposerPopover = useBabelStore((s) => s.setComposerPopover);
  const sendPrompt = useBabelStore((s) => s.sendPrompt);
  const cancelActiveTurn = useBabelStore((s) => s.cancelActiveTurn);
  const redactDraftSecrets = useBabelStore((s) => s.redactDraftSecrets);
  const dismissGuard = useBabelStore((s) => s.dismissGuard);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const sparkRef = useRef<HTMLCanvasElement>(null);
  const typingRef = useRef({ energy: 0, strokes: 0 });
  const isMax = effort === "max";

  useEffect(() => {
    if (autoFocus) textareaRef.current?.focus();
  }, [autoFocus]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(208, Math.max(40, el.scrollHeight))}px`;
  }, [composerDraft]);

  // Puts the caret behind a draft that was set from outside, such as the prompt of an undone turn.
  // A request made before this composer was mounted is not meant for it.
  const answeredFocusRequests = useRef(composerFocusRequests);
  useEffect(() => {
    if (answeredFocusRequests.current === composerFocusRequests) return;
    answeredFocusRequests.current = composerFocusRequests;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    el.scrollTop = el.scrollHeight;
  }, [composerFocusRequests]);

  // Typing-reactive drifting sparks on Max effort (inspired by React Bits PromptBar)
  useEffect(() => {
    const canvas = sparkRef.current;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (!isMax || reduced || !canvas) return undefined;
    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;

    const sparkColor = theme === "light" ? "#7C5CFF" : "#b39dff";
    typingRef.current.strokes = 0;

    let raf = 0;
    let last = performance.now();
    let w = 0;
    let h = 0;
    let due = 0;
    let speed = 1;
    let pulse = 0;
    let resizePending = false;
    const parts: SparkParticle[] = [];

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      w = rect.width;
      h = rect.height;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const spawn = (burst: boolean) => {
      parts.push({
        x: Math.random() * w,
        y: burst ? h * (0.2 + Math.random() * 0.8) : h + 3,
        r: 0.9 + Math.random() * 1.1,
        vy: -(7 + Math.random() * 9),
        sway: (Math.random() - 0.5) * 10,
        phase: Math.random() * Math.PI * 2,
        life: burst ? Math.random() * 1.2 : 0,
        span: 2.4 + Math.random() * 2.4
      });
    };

    const tick = (now: number) => {
      if (resizePending) {
        resizePending = false;
        resize();
      }
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const typed = typingRef.current;
      typed.energy *= Math.exp(-dt / 0.8);
      pulse *= Math.exp(-dt / 0.16);
      if (typed.strokes > 0) {
        typed.strokes = 0;
        pulse = 1;
      }
      const energy = typed.energy;
      speed += (1 + energy * 5.5 - speed) * (1 - Math.exp(-dt / 0.15));
      due += dt;
      while (due > 0.14) {
        due -= 0.14;
        if (parts.length < 30) spawn(false);
      }

      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = sparkColor;
      ctx.shadowColor = sparkColor;
      ctx.shadowBlur = 6 + energy * 10 + pulse * 6;

      for (let i = parts.length - 1; i >= 0; i -= 1) {
        const p = parts[i];
        p.life += dt;
        if (p.life > p.span) {
          parts.splice(i, 1);
          continue;
        }
        const k = p.life / p.span;
        const twinkle = 0.7 + 0.3 * Math.sin((now / 160) * (1 + energy) + p.phase);
        p.y += p.vy * dt * speed;
        if (p.y < -4) {
          p.y = h + 3;
          p.x = Math.random() * w;
        }
        const edge = Math.min(1, Math.max(0, p.y / 14), Math.max(0, (h - p.y) / 14));
        ctx.globalAlpha = Math.min(1, Math.sin(k * Math.PI) * (0.88 + energy * 0.25) * twinkle) * edge;
        ctx.beginPath();
        ctx.arc(
          p.x + Math.sin((now / 900) * (1 + energy * 0.8) + p.phase) * p.sway,
          p.y,
          p.r * twinkle * (1 + energy * 0.35),
          0,
          Math.PI * 2
        );
        ctx.fill();
      }
      raf = requestAnimationFrame(tick);
    };

    resize();
    for (let i = 0; i < 24; i += 1) spawn(true);
    const ro = new ResizeObserver(() => {
      resizePending = true;
    });
    ro.observe(canvas);
    raf = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      ctx.clearRect(0, 0, w, h);
    };
  }, [isMax, theme]);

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

      <div className="composer" data-max={isMax ? "" : undefined}>
        <canvas ref={sparkRef} className="composer__sparks" aria-hidden="true" />

        <textarea
          ref={textareaRef}
          aria-label="Message Babel"
          rows={1}
          value={composerDraft}
          onChange={(e) => {
            setComposerDraft(e.target.value);
            if (isMax) {
              typingRef.current.energy = Math.min(1.6, typingRef.current.energy + 0.22);
              typingRef.current.strokes = Math.min(4, typingRef.current.strokes + 1);
            }
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            const shouldSend =
              sendKey === "ctrl-enter"
                ? e.key === "Enter" && (e.ctrlKey || e.metaKey)
                : e.key === "Enter" && !e.shiftKey;
            if (shouldSend) {
              e.preventDefault();
              handleSubmit();
            }
          }}
          placeholder={sendKey === "ctrl-enter" ? "Ask Babel anything... (Ctrl+Enter to send)" : "Ask Babel anything..."}
          className="relative z-10 block max-h-[208px] w-full resize-none overflow-y-auto bg-transparent px-2 py-2 text-[15px] leading-[24px] text-ink-1 placeholder:text-ink-3"
        />

        <div className="relative z-10 mt-2 flex h-8 min-w-0 items-center justify-between gap-2">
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
