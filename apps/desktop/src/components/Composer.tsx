import { ArrowUp, Loader2, Mic, MicOff, Plus, ShieldAlert, Square, Volume2, VolumeX, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { babelApi } from "../lib/api";
import { liveVoiceController, useLiveVoiceState } from "../lib/live-voice-controller";
import { startDictationRecording, type DictationSession } from "../lib/voice-audio";
import { useBabelStore } from "../store/useBabelStore";
import { IconLiveVoice } from "./BabelIcons";
import { EffortPicker } from "./EffortPicker";
import { ModelPicker } from "./ModelPicker";
import { PermissionPicker } from "./PermissionPicker";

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
  const voiceConfig = useBabelStore((s) => s.voiceConfig);
  const openSettings = useBabelStore((s) => s.openSettings);
  const showToast = useBabelStore((s) => s.showToast);
  const liveVoice = useLiveVoiceState();

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const sparkRef = useRef<HTMLCanvasElement>(null);
  const typingRef = useRef({ energy: 0, strokes: 0 });
  const dictationRef = useRef<DictationSession | null>(null);
  const [dictationState, setDictationState] = useState<"idle" | "recording" | "transcribing">("idle");
  const isMax = effort === "max";

  useEffect(() => {
    return () => {
      dictationRef.current?.cancel();
      dictationRef.current = null;
    };
  }, []);

  const toggleDictation = useCallback(async () => {
    if (dictationState === "transcribing") return;

    if (dictationState === "recording") {
      const active = dictationRef.current;
      dictationRef.current = null;
      if (!active) {
        setDictationState("idle");
        return;
      }
      setDictationState("transcribing");
      try {
        const clip = await active.stop();
        if (clip.durationMs < 250) {
          setDictationState("idle");
          return;
        }
        const res = await babelApi.transcribeAudio({
          audioBase64: clip.audioBase64,
          mimeType: clip.mimeType
        });
        if (res.text) {
          const cur = useBabelStore.getState().composerDraft;
          const next = cur.trim() ? `${cur.trimEnd()} ${res.text}` : res.text;
          setComposerDraft(next);
          requestAnimationFrame(() => {
            const el = textareaRef.current;
            if (el) {
              el.focus();
              el.setSelectionRange(el.value.length, el.value.length);
            }
          });
        } else {
          showToast("No speech detected");
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      } finally {
        setDictationState("idle");
      }
      return;
    }

    if (voiceConfig && !voiceConfig.included) {
      showToast(
        voiceConfig.signedIn
          ? "Voice Dictation is included with Babel Plus & Pro"
          : "Sign in to Babel Cloud (Plus or Pro) to use Voice Dictation"
      );
      openSettings("account");
      return;
    }
    if (liveVoice.open) {
      liveVoiceController.stop();
    }

    try {
      const session = await startDictationRecording();
      dictationRef.current = session;
      setDictationState("recording");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Could not access microphone");
      setDictationState("idle");
    }
  }, [dictationState, liveVoice.open, openSettings, setComposerDraft, showToast, voiceConfig]);

  // Global shortcut Ctrl+Shift+M to toggle dictation cleanly, Escape to cancel active recording
  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "m") {
        e.preventDefault();
        void toggleDictation();
      } else if (e.key === "Escape" && dictationState === "recording") {
        e.preventDefault();
        dictationRef.current?.cancel();
        dictationRef.current = null;
        setDictationState("idle");
        showToast("Dictation cancelled");
      }
    };
    window.addEventListener("keydown", onGlobalKey);
    return () => window.removeEventListener("keydown", onGlobalKey);
  }, [dictationState, showToast, toggleDictation]);

  const toggleLiveVoice = () => {
    if (dictationState === "recording") {
      dictationRef.current?.cancel();
      dictationRef.current = null;
      setDictationState("idle");
    }
    liveVoiceController.toggle();
  };

  const hasDraft = composerDraft.trim().length > 0;
  const voiceMode: "user" | "ai" | "muted" | undefined = liveVoice.open
    ? liveVoice.status === "speaking" || liveVoice.status === "acting"
      ? "ai"
      : liveVoice.muted
        ? "muted"
        : "user"
    : undefined;
  const voiceLevel =
    voiceMode === "ai"
      ? Math.max(liveVoice.status === "acting" ? 0.45 : 0, liveVoice.aiLevel)
      : voiceMode === "user"
        ? liveVoice.micLevel
        : 0;
  const voiceStyle = liveVoice.open
    ? ({ "--voice-level": voiceLevel.toFixed(3) } as CSSProperties)
    : undefined;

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
    <div className="w-full">
      {guardResult && (
        <div role="alert" className="mb-2 anim-msg-in rounded-float bg-surface-2 p-4 text-[13px] leading-[20px] shadow-capsule">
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

      <div className="composer-live-slot" inert={!liveVoice.open} data-open={liveVoice.open}>
        <div className="composer-live-tab" role="group" aria-label="Live Voice">
          <div className="flex items-center gap-2">
            <span
              className="composer-live-wave"
              aria-hidden="true"
              data-voice={liveVoice.status === "connecting" ? "connecting" : voiceMode}
              style={voiceStyle}
            >
              <i /><i /><i /><i /><i />
            </span>
            <span className="text-[14px] font-semibold">Babel</span>
            <span className="text-[13px] tabular-nums text-ink-2" role="timer">
              {Math.floor(liveVoice.elapsedSec / 60)}:{String(liveVoice.elapsedSec % 60).padStart(2, "0")}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              aria-label="Mute microphone"
              aria-pressed={liveVoice.muted}
              title={liveVoice.muted ? "Unmute microphone" : "Mute microphone"}
              onClick={() => liveVoiceController.toggleMute()}
            >
              {liveVoice.muted ? <MicOff size={15} /> : <Mic size={15} />}
            </button>
            <button
              type="button"
              aria-label="Mute model audio"
              aria-pressed={liveVoice.outputMuted}
              title={liveVoice.outputMuted ? "Unmute model audio" : "Mute model audio"}
              onClick={() => liveVoiceController.toggleOutputMute()}
            >
              {liveVoice.outputMuted ? <VolumeX size={15} /> : <Volume2 size={15} />}
            </button>
            <span aria-hidden="true" className="mx-1 h-[18px] w-px bg-current/12" />
            <button type="button" className="composer-live-end" aria-label="End Live Voice" onClick={() => liveVoiceController.stop()}>
              <X size={14} strokeWidth={2.4} /> End
            </button>
          </div>
        </div>
      </div>

      <div className="composer-voice-stage" data-voice={voiceMode} style={voiceStyle}>
        <div className="composer-voice-aura composer-voice-aura--user" aria-hidden="true">
          <div className="composer-voice-rim" />
        </div>
        <div className="composer-voice-aura composer-voice-aura--ai" aria-hidden="true">
          <div className="composer-voice-rim" />
        </div>

        <div className="composer" data-max={isMax && !liveVoice.open ? "" : undefined} data-voice={voiceMode}>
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
            placeholder={
              liveVoice.open
                ? liveVoice.status === "connecting"
                  ? "Connecting Live Voice..."
                  : liveVoice.status === "acting"
                    ? `Working (${liveVoice.activeTool || "tool"})...`
                    : liveVoice.status === "speaking"
                      ? "Babel is speaking..."
                      : liveVoice.muted
                        ? "Microphone muted — click mic to unmute"
                        : "Listening..."
                : dictationState === "recording"
                  ? "Listening... click mic or press Ctrl+Shift+M to transcribe"
                  : dictationState === "transcribing"
                    ? "Transcribing..."
                    : sendKey === "ctrl-enter"
                      ? "Ask Babel anything... (Ctrl+Enter to send)"
                      : "Ask Babel anything..."
            }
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
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <PermissionPicker align="right" onSelectDone={focusInput} />

              {!liveVoice.open && (
                <button
                  type="button"
                  aria-label={
                    dictationState === "recording"
                      ? "Stop dictation and transcribe"
                      : dictationState === "transcribing"
                        ? "Transcribing audio"
                        : "Dictate (Ctrl+Shift+M)"
                  }
                  aria-pressed={dictationState === "recording"}
                  disabled={dictationState === "transcribing"}
                  onClick={() => void toggleDictation()}
                  title={
                    dictationState === "recording"
                      ? "Stop dictation (Esc to cancel)"
                      : dictationState === "transcribing"
                        ? "Transcribing..."
                        : "Dictate (Ctrl+Shift+M)"
                  }
                  className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-ctl transition-colors ${
                    dictationState === "recording"
                      ? "bg-danger/15 text-danger hover:bg-danger/25"
                      : "text-ink-2 hover:bg-hover hover:text-ink-1 disabled:opacity-60"
                  }`}
                >
                  {dictationState === "recording" ? (
                    <span className="composer-eq" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                  ) : dictationState === "transcribing" ? (
                    <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.8} />
                  ) : (
                    <Mic className="h-4 w-4 shrink-0" strokeWidth={1.7} />
                  )}
                </button>
              )}

              {streamingActive ? (
                <button
                  type="button"
                  aria-label="Stop execution"
                  title="Stop execution"
                  onClick={() => void cancelActiveTurn()}
                  className="composer-action-btn composer-action-btn--stop anim-icon-swap flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
                >
                  <Square className="h-3 w-3 shrink-0 fill-current" />
                </button>
              ) : hasDraft ? (
                <button
                  type="button"
                  aria-label="Send message"
                  title={sendKey === "ctrl-enter" ? "Send (Ctrl+Enter)" : "Send (Enter)"}
                  onClick={handleSubmit}
                  className="composer-action-btn composer-action-btn--send anim-icon-swap flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
                >
                  <ArrowUp className="h-4 w-4 shrink-0" strokeWidth={2.2} />
                </button>
              ) : !liveVoice.open && (
                <button
                  type="button"
                  aria-label="Start Live Voice"
                  title="Start Live Voice"
                  onClick={toggleLiveVoice}
                  className="composer-action-btn composer-action-btn--voice anim-icon-swap flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
                >
                  <IconLiveVoice size={17} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
