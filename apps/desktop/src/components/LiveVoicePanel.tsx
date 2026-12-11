import { Check, ChevronDown, Loader2, MessageSquareText, Mic, MicOff, PhoneOff, RotateCw, Volume2 } from "lucide-react";
import { useRef, useState } from "react";
import { liveVoiceController, useLiveVoiceState } from "../lib/live-voice-controller";
import { useBabelStore } from "../store/useBabelStore";
import { AnchoredPopover } from "./AnchoredPopover";

function formatElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const WAVE_BARS = [0.28, 0.45, 0.68, 0.88, 1.0, 0.92, 0.78, 0.96, 1.0, 0.84, 0.62, 0.42, 0.28];

export function LiveVoicePanel() {
  const voice = useLiveVoiceState();
  const voiceConfig = useBabelStore((s) => s.voiceConfig);
  const openSettings = useBabelStore((s) => s.openSettings);

  const [voiceMenuOpen, setVoiceMenuOpen] = useState(false);
  const voiceTriggerRef = useRef<HTMLButtonElement>(null);

  if (!voice.open) return null;

  const isConnecting = voice.status === "connecting";
  const isSpeaking = voice.status === "speaking";
  const isError = voice.status === "error";
  const isListening = voice.status === "listening" && !voice.muted;

  const activeLevel = isSpeaking ? voice.aiLevel : voice.muted || isError ? 0 : voice.micLevel;
  const planBadge = voiceConfig?.plan === "pro" ? "Pro" : voiceConfig?.plan === "plus" ? "Plus" : null;
  const needsUpgrade = Boolean(voice.errorText && /plus|pro|sign in/i.test(voice.errorText));

  const voices = voiceConfig?.availableVoices ?? [
    { id: "Aoede", label: "Aoede", description: "Warm, expressive and natural" },
    { id: "Zephyr", label: "Zephyr", description: "Bright, conversational and crisp" },
    { id: "Kore", label: "Kore", description: "Clear, steady and confident" },
    { id: "Leda", label: "Leda", description: "Smooth, calm and articulate" },
    { id: "Puck", label: "Puck", description: "Lively, upbeat and friendly" },
    { id: "Charon", label: "Charon", description: "Deep, informative and relaxed" },
    { id: "Fenrir", label: "Fenrir", description: "Rich, grounded and authoritative" },
    { id: "Orus", label: "Orus", description: "Direct, focused and concise" }
  ];

  const statusLabel = isConnecting
    ? "Connecting Live Voice..."
    : isError
      ? "Voice disconnected"
      : isSpeaking
        ? "Babel is speaking"
        : voice.muted
          ? "Microphone muted"
          : "Listening";

  return (
    <div
      role="region"
      aria-label="Live Voice Conversation"
      data-state={isError ? "error" : isSpeaking ? "speaking" : voice.muted ? "muted" : isConnecting ? "connecting" : "listening"}
      className="live-voice-card anim-msg-in rounded-[16px] border border-strong bg-surface-2/95 p-3 shadow-capsule backdrop-blur-md"
    >
      <div className="flex items-center justify-between gap-3">
        {/* Left: Reactive waveform + live status */}
        <div className="flex min-w-0 items-center gap-3">
          <div
            className={`flex h-9 items-center gap-[2.5px] rounded-[11px] border px-2.5 transition-colors ${
              isError
                ? "border-danger/40 bg-danger/10 text-danger"
                : isSpeaking
                  ? "border-spark/45 bg-spark/12 text-spark"
                  : voice.muted
                    ? "border-hairline bg-surface-3/80 text-ink-3"
                    : isConnecting
                      ? "border-hairline bg-surface-3/70 text-ink-2"
                      : "border-success/40 bg-success/10 text-success"
            }`}
          >
            {isConnecting ? (
              <Loader2 className="h-4 w-4 animate-spin text-ink-2" strokeWidth={1.9} />
            ) : (
              WAVE_BARS.map((weight, i) => {
                const idleBase = isListening ? 3.5 + (i % 3 === 1 ? 1.5 : 0) : 3;
                const h = Math.max(3, Math.min(20, idleBase + activeLevel * 18 * weight));
                return (
                  <span
                    key={i}
                    style={{ height: `${h.toFixed(1)}px` }}
                    className={`w-[2px] rounded-full bg-current transition-[height] duration-75 ${
                      isListening && activeLevel < 0.03 ? "live-voice-idle-bar" : ""
                    }`}
                  />
                );
              })
            )}
          </div>

          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  isError
                    ? "bg-danger"
                    : isSpeaking
                      ? "bg-spark"
                      : voice.muted
                        ? "bg-ink-3"
                        : isConnecting
                          ? "animate-pulse bg-ink-2"
                          : "bg-success"
                }`}
              />
              <span className="truncate text-[13px] font-medium text-ink-1">{statusLabel}</span>
              <span className="rounded-full bg-surface-3/90 px-2 py-0.5 font-mono text-[10.5px] tabular-nums text-ink-3">
                {formatElapsed(voice.elapsedSec)}
                {planBadge ? ` · ${planBadge}` : ""}
              </span>
            </div>
            <div className="mt-0.5 text-[11.5px] text-ink-3">
              {isSpeaking
                ? "Speak anytime to interrupt"
                : isConnecting
                  ? "Opening 24 kHz audio channel..."
                  : voice.muted
                    ? "Click the mic button to resume speaking"
                    : "Speak naturally — hands-free full duplex"}
            </div>
          </div>
        </div>

        {/* Right: Clean studio controls */}
        <div className="flex shrink-0 items-center gap-1.5">
          {/* Voice preset selector (native AnchoredPopover) */}
          <button
            ref={voiceTriggerRef}
            type="button"
            aria-label="Choose voice preset"
            aria-haspopup="listbox"
            aria-expanded={voiceMenuOpen}
            onClick={() => setVoiceMenuOpen((v) => !v)}
            className="flex h-8 items-center gap-1.5 rounded-full border border-hairline bg-surface-3/70 px-2.5 text-[12px] font-medium text-ink-2 transition-colors hover:border-strong hover:text-ink-1"
          >
            <Volume2 className="h-3.5 w-3.5 shrink-0 text-ink-3" strokeWidth={1.7} />
            <span>{voice.voice}</span>
            <ChevronDown className="h-3 w-3 shrink-0 text-ink-3" strokeWidth={1.8} />
          </button>

          <AnchoredPopover
            open={voiceMenuOpen}
            anchorRef={voiceTriggerRef}
            onClose={() => setVoiceMenuOpen(false)}
            align="right"
            width={236}
            maxHeight={280}
            ariaLabel="Voice presets"
          >
            <div role="listbox" className="space-y-0.5 p-1.5">
              {voices.map((v) => {
                const selected = v.id === voice.voice;
                return (
                  <button
                    key={v.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => {
                      setVoiceMenuOpen(false);
                      void liveVoiceController.switchVoice(v.id);
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-ctl px-2.5 py-2 text-left transition-colors ${
                      selected ? "bg-surface-2 text-ink-1" : "text-ink-2 hover:bg-hover hover:text-ink-1"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-medium text-ink-1">{v.label}</div>
                      <div className="truncate text-[11px] text-ink-3">{v.description}</div>
                    </div>
                    {selected && <Check className="h-3.5 w-3.5 shrink-0 text-ink-1" />}
                  </button>
                );
              })}
            </div>
          </AnchoredPopover>

          {/* Save to chat toggle pill */}
          <button
            type="button"
            aria-pressed={voice.saveToChat}
            title={voice.saveToChat ? "Saving voice transcripts to chat" : "Not saving transcripts to chat"}
            onClick={() => liveVoiceController.setSaveToChat(!voice.saveToChat)}
            className={`flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition-colors ${
              voice.saveToChat
                ? "border-strong bg-surface-3 text-ink-1"
                : "border-hairline bg-transparent text-ink-3 hover:border-strong hover:text-ink-2"
            }`}
          >
            <MessageSquareText className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} />
            <span className="hidden sm:inline">Save</span>
          </button>

          {/* Mute / Unmute */}
          <button
            type="button"
            title={voice.muted ? "Unmute microphone" : "Mute microphone"}
            aria-label={voice.muted ? "Unmute microphone" : "Mute microphone"}
            aria-pressed={voice.muted}
            onClick={() => liveVoiceController.toggleMute()}
            className={`flex h-8 w-8 items-center justify-center rounded-full border transition-colors ${
              voice.muted
                ? "border-danger/40 bg-danger/15 text-danger hover:bg-danger/25"
                : "border-hairline bg-surface-3/80 text-ink-1 hover:border-strong hover:bg-surface-3"
            }`}
          >
            {voice.muted ? <MicOff className="h-3.5 w-3.5" strokeWidth={1.85} /> : <Mic className="h-3.5 w-3.5" strokeWidth={1.85} />}
          </button>

          {/* End Live Voice */}
          <button
            type="button"
            title="End Live Voice"
            aria-label="End Live Voice"
            onClick={() => liveVoiceController.stop()}
            className="flex h-8 items-center gap-1.5 rounded-full bg-danger px-3 text-[12px] font-medium text-white transition-opacity hover:opacity-90 active:scale-[0.97]"
          >
            <PhoneOff className="h-3.5 w-3.5" strokeWidth={1.9} />
            <span>End</span>
          </button>
        </div>
      </div>

      {/* Actionable error bar */}
      {voice.errorText && (
        <div className="mt-2.5 flex items-center justify-between gap-2 rounded-[10px] border border-danger/35 bg-danger/10 px-3 py-2 text-[12px] text-danger">
          <span className="min-w-0 truncate">{voice.errorText}</span>
          <div className="flex shrink-0 items-center gap-1.5">
            {needsUpgrade && (
              <button
                type="button"
                onClick={() => openSettings("account")}
                className="rounded-full bg-cta-bg px-2.5 py-1 text-[11.5px] font-medium text-cta-fg"
              >
                Account &amp; Plans
              </button>
            )}
            <button
              type="button"
              onClick={() => liveVoiceController.reconnect()}
              className="inline-flex items-center gap-1 rounded-full bg-danger/20 px-2.5 py-1 text-[11.5px] font-medium hover:bg-danger/30"
            >
              <RotateCw className="h-3 w-3" />
              <span>Reconnect</span>
            </button>
          </div>
        </div>
      )}

      {/* Live captions */}
      {(voice.userCaption || voice.aiCaption) && (
        <div className="mt-2.5 space-y-1.5 rounded-[10px] border border-hairline bg-canvas/75 px-3 py-2 text-[12.5px] leading-[18px]">
          {voice.userCaption && (
            <div className="text-ink-2">
              <span className="mr-1.5 text-[11px] font-medium text-ink-3">You</span>
              {voice.userCaption}
            </div>
          )}
          {voice.aiCaption && (
            <div className="text-ink-1">
              <span className="mr-1.5 text-[11px] font-medium text-spark">Babel</span>
              {voice.aiCaption}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
