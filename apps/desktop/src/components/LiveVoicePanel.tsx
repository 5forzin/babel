import { ChevronDown, Mic, MicOff, PhoneOff, Settings, Volume2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { getWsBase } from "../lib/api";
import { LiveVoiceClient, type LiveVoiceUsage } from "../lib/voice-audio";
import { useBabelStore } from "../store/useBabelStore";

function formatElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function estimateLiveUsd(usage: LiveVoiceUsage): number {
  const textIn = Math.max(0, usage.promptTokens - usage.audioInputTokens);
  const textOut = Math.max(0, usage.responseTokens - usage.audioOutputTokens);
  return (
    (usage.audioInputTokens * 3.0 +
      textIn * 0.75 +
      usage.audioOutputTokens * 12.0 +
      textOut * 4.5) /
    1_000_000
  );
}

const BAR_WEIGHTS = [0.42, 0.75, 1.0, 0.85, 0.56, 0.92, 0.68, 0.45];

export function LiveVoicePanel() {
  const liveVoiceOpen = useBabelStore((s) => s.liveVoiceOpen);
  const setLiveVoiceOpen = useBabelStore((s) => s.setLiveVoiceOpen);
  const voiceConfig = useBabelStore((s) => s.voiceConfig);
  const updateVoiceConfig = useBabelStore((s) => s.updateVoiceConfig);
  const activeSessionId = useBabelStore((s) => s.activeSessionId);
  const appendVoiceTranscript = useBabelStore((s) => s.appendVoiceTranscript);
  const openSettings = useBabelStore((s) => s.openSettings);
  const showToast = useBabelStore((s) => s.showToast);

  const [status, setStatus] = useState<"connecting" | "listening" | "speaking" | "error">("connecting");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [saveToChat, setSaveToChat] = useState(true);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [activeVoice, setActiveVoice] = useState(voiceConfig?.liveVoice || "Aoede");
  const [activeModel, setActiveModel] = useState(voiceConfig?.liveModel || "gemini-4-live");
  const [userCaption, setUserCaption] = useState("");
  const [aiCaption, setAiCaption] = useState("");
  const [levels, setLevels] = useState({ mic: 0, ai: 0 });
  const [totalUsage, setTotalUsage] = useState<LiveVoiceUsage>({
    promptTokens: 0,
    responseTokens: 0,
    totalTokens: 0,
    audioInputTokens: 0,
    audioOutputTokens: 0
  });
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const clientRef = useRef<LiveVoiceClient | null>(null);
  const saveToChatRef = useRef(saveToChat);
  saveToChatRef.current = saveToChat;
  const turnUserRef = useRef("");
  const turnAiRef = useRef("");
  const activeModelRef = useRef(activeModel);
  activeModelRef.current = activeModel;

  useEffect(() => {
    if (voiceConfig?.liveVoice) setActiveVoice(voiceConfig.liveVoice);
    if (voiceConfig?.liveModel) setActiveModel(voiceConfig.liveModel);
  }, [voiceConfig?.liveVoice, voiceConfig?.liveModel]);

  useEffect(() => {
    if (!liveVoiceOpen) return undefined;

    let cancelled = false;
    setStatus("connecting");
    setErrorText(null);
    setMuted(false);
    setUserCaption("");
    setAiCaption("");
    turnUserRef.current = "";
    turnAiRef.current = "";
    setElapsedSec(0);
    setTotalUsage({ promptTokens: 0, responseTokens: 0, totalTokens: 0, audioInputTokens: 0, audioOutputTokens: 0 });

    const clock = setInterval(() => {
      setElapsedSec((s) => s + 1);
    }, 1000);

    const token = window.babelDesktop?.apiToken;
    const params = new URLSearchParams();
    if (token) params.set("token", token);
    if (activeVoice) params.set("voice", activeVoice);
    if (activeModel) params.set("model", activeModel);
    if (activeSessionId) params.set("sessionId", activeSessionId);
    const wsUrl = `${getWsBase()}/ws/voice-live?${params.toString()}`;

    const client = new LiveVoiceClient({
      onReady: (info) => {
        if (cancelled) return;
        setStatus("listening");
        if (info.model) setActiveModel(info.model);
        if (info.voice) setActiveVoice(info.voice);
      },
      onInputTranscript: (delta) => {
        if (cancelled) return;
        turnUserRef.current += delta;
        setUserCaption(turnUserRef.current.trim());
      },
      onOutputTranscript: (delta) => {
        if (cancelled) return;
        turnAiRef.current += delta;
        setAiCaption(turnAiRef.current.trim());
      },
      onSpeakingChange: (speaking) => {
        if (cancelled) return;
        setStatus((prev) => (prev === "error" ? prev : speaking ? "speaking" : "listening"));
      },
      onInterrupted: () => {
        if (cancelled) return;
        setStatus("listening");
      },
      onTurnComplete: () => {
        if (cancelled) return;
        const u = turnUserRef.current.trim();
        const a = turnAiRef.current.trim();
        turnUserRef.current = "";
        turnAiRef.current = "";
        if (saveToChatRef.current && (u || a)) {
          void appendVoiceTranscript(u, a, activeModelRef.current).catch(() => {});
        }
      },
      onUsage: (u) => {
        if (cancelled) return;
        setTotalUsage((prev) => ({
          promptTokens: prev.promptTokens + u.promptTokens,
          responseTokens: prev.responseTokens + u.responseTokens,
          totalTokens: prev.totalTokens + u.totalTokens,
          audioInputTokens: prev.audioInputTokens + u.audioInputTokens,
          audioOutputTokens: prev.audioOutputTokens + u.audioOutputTokens
        }));
      },
      onLevel: (lvl) => {
        if (!cancelled) setLevels(lvl);
      },
      onError: (msg) => {
        if (cancelled) return;
        setStatus("error");
        setErrorText(msg);
      },
      onClose: () => {
        if (!cancelled) {
          setStatus((prev) => (prev === "error" ? prev : "listening"));
        }
      }
    });

    clientRef.current = client;
    client.connect(wsUrl).catch((err) => {
      if (cancelled) return;
      setStatus("error");
      setErrorText(err instanceof Error ? err.message : String(err));
    });

    return () => {
      cancelled = true;
      clearInterval(clock);
      client.disconnect();
      clientRef.current = null;
    };
  }, [liveVoiceOpen, reconnectNonce]);

  if (!liveVoiceOpen) return null;

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    clientRef.current?.setMuted(next);
  };

  const handleVoiceChange = async (nextVoice: string) => {
    setActiveVoice(nextVoice);
    try {
      await updateVoiceConfig({ liveVoice: nextVoice });
    } catch {
      /* keep local */
    }
    setReconnectNonce((n) => n + 1);
    showToast(`Switched voice to ${nextVoice}`);
  };

  const endCall = () => {
    clientRef.current?.disconnect();
    setLiveVoiceOpen(false);
  };

  const activeLevel = status === "speaking" ? levels.ai : muted ? 0 : levels.mic;
  const estUsd = estimateLiveUsd(totalUsage);
  const voices = voiceConfig?.availableVoices ?? [
    { id: "Aoede", label: "Aoede", description: "Warm, natural" },
    { id: "Zephyr", label: "Zephyr", description: "Bright, crisp" },
    { id: "Kore", label: "Kore", description: "Clear, steady" },
    { id: "Puck", label: "Puck", description: "Lively, upbeat" },
    { id: "Charon", label: "Charon", description: "Deep, relaxed" },
    { id: "Fenrir", label: "Fenrir", description: "Rich, grounded" }
  ];

  return (
    <div
      role="region"
      aria-label="Live Voice Conversation"
      className="anim-msg-in rounded-[14px] border border-strong bg-surface-2/95 p-3.5 shadow-capsule"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          {/* Live audio equalizer orb */}
          <div
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full border transition-colors ${
              status === "error"
                ? "border-danger/50 bg-danger/10 text-danger"
                : status === "speaking"
                  ? "border-spark/60 bg-spark/15 text-spark"
                  : muted
                    ? "border-hairline bg-surface-3 text-ink-3"
                    : "border-success/50 bg-success/12 text-success"
            }`}
          >
            <div className="flex h-4 items-center gap-[2px]">
              {BAR_WEIGHTS.slice(0, 5).map((w, i) => {
                const h = Math.max(3, Math.min(16, 3 + activeLevel * 18 * w));
                return (
                  <span
                    key={i}
                    style={{ height: `${h}px` }}
                    className="w-[2.5px] rounded-full bg-current transition-[height] duration-75"
                  />
                );
              })}
            </div>
          </div>

          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-medium text-ink-1">
                {status === "connecting"
                  ? "Connecting Live Voice..."
                  : status === "speaking"
                    ? "Babel is speaking"
                    : status === "error"
                      ? "Voice disconnected"
                      : muted
                        ? "Microphone muted"
                        : "Listening — speak naturally"}
              </span>
              <span className="rounded-full bg-surface-3 px-2 py-0.5 font-mono text-[10.5px] text-ink-3">
                {formatElapsed(elapsedSec)}
                {totalUsage.totalTokens > 0 ? ` · ~$${estUsd.toFixed(3)}` : ""}
              </span>
            </div>
            <div className="mt-0.5 flex items-center gap-2 text-[11.5px] text-ink-3">
              <span>{activeModel}</span>
              <span>·</span>
              <span className="inline-flex items-center gap-1">
                <Volume2 className="h-3 w-3" strokeWidth={1.7} />
                <span className="relative inline-flex items-center">
                  <select
                    aria-label="Live voice preset"
                    value={activeVoice}
                    onChange={(e) => void handleVoiceChange(e.target.value)}
                    className="cursor-pointer appearance-none bg-transparent pr-4 text-[11.5px] font-medium text-ink-2 focus:outline-none"
                  >
                    {voices.map((v) => (
                      <option key={v.id} value={v.id} className="bg-surface-2 text-ink-1">
                        {v.label}
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="pointer-events-none -ml-3.5 h-3 w-3 text-ink-3" />
                </span>
              </span>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <label className="mr-1 flex cursor-pointer items-center gap-1.5 text-[11.5px] text-ink-3 select-none hover:text-ink-2">
            <input
              type="checkbox"
              checked={saveToChat}
              onChange={(e) => setSaveToChat(e.target.checked)}
              className="h-3.5 w-3.5 accent-cta-bg"
            />
            <span>Save to chat</span>
          </label>

          <button
            type="button"
            title={muted ? "Unmute microphone" : "Mute microphone"}
            aria-label={muted ? "Unmute microphone" : "Mute microphone"}
            onClick={toggleMute}
            className={`flex h-8 w-8 items-center justify-center rounded-ctl transition-colors ${
              muted
                ? "bg-danger/15 text-danger hover:bg-danger/25"
                : "bg-surface-3 text-ink-1 hover:bg-hover"
            }`}
          >
            {muted ? <MicOff className="h-4 w-4" strokeWidth={1.8} /> : <Mic className="h-4 w-4" strokeWidth={1.8} />}
          </button>

          <button
            type="button"
            title="Voice settings"
            aria-label="Voice settings"
            onClick={() => openSettings("voice")}
            className="flex h-8 w-8 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
          >
            <Settings className="h-3.5 w-3.5" strokeWidth={1.7} />
          </button>

          <button
            type="button"
            title="End live conversation"
            aria-label="End live conversation"
            onClick={endCall}
            className="flex h-8 items-center gap-1.5 rounded-ctl bg-danger px-2.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90"
          >
            <PhoneOff className="h-3.5 w-3.5" strokeWidth={1.9} />
            <span>End</span>
          </button>
        </div>
      </div>

      {errorText && (
        <div className="mt-2.5 flex items-center justify-between gap-2 rounded-ctl border border-danger/35 bg-danger/10 px-3 py-2 text-[12px] text-danger">
          <span className="min-w-0 truncate">{errorText}</span>
          <button
            type="button"
            onClick={() => setReconnectNonce((n) => n + 1)}
            className="shrink-0 rounded-ctl bg-danger/20 px-2 py-0.5 text-[11.5px] font-medium hover:bg-danger/30"
          >
            Retry
          </button>
        </div>
      )}

      {(userCaption || aiCaption) && (
        <div className="mt-2.5 space-y-1.5 rounded-ctl border border-hairline bg-canvas/70 px-3 py-2 text-[12.5px] leading-[18px]">
          {userCaption && (
            <div className="text-ink-2">
              <span className="mr-1.5 text-[11px] font-medium text-ink-3">You:</span>
              {userCaption}
            </div>
          )}
          {aiCaption && (
            <div className="text-ink-1">
              <span className="mr-1.5 text-[11px] font-medium text-spark">Babel:</span>
              {aiCaption}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
