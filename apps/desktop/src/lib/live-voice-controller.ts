import { useSyncExternalStore } from "react";
import { useBabelStore } from "../store/useBabelStore";
import { getWsBase } from "./api";
import { LiveVoiceClient } from "./voice-audio";

export type LiveVoiceStatus = "idle" | "connecting" | "listening" | "speaking" | "error";

export interface LiveVoiceSnapshot {
  open: boolean;
  status: LiveVoiceStatus;
  errorText: string | null;
  muted: boolean;
  saveToChat: boolean;
  elapsedSec: number;
  voice: string;
  model: string;
  userCaption: string;
  aiCaption: string;
  micLevel: number;
  aiLevel: number;
}

const INITIAL_SNAPSHOT: LiveVoiceSnapshot = {
  open: false,
  status: "idle",
  errorText: null,
  muted: false,
  saveToChat: true,
  elapsedSec: 0,
  voice: "Aoede",
  model: "gemini-4-live",
  userCaption: "",
  aiCaption: "",
  micLevel: 0,
  aiLevel: 0
};

/**
 * Persistent app-level singleton controller for Babel Live Voice.
 *
 * Keeping the WebSocket + Web Audio graph outside Composer/ChatCanvas prevents
 * React StrictMode double-mounts and empty-chat -> active-chat tree swaps from
 * ever dropping an active voice conversation mid-turn.
 */
class LiveVoiceController {
  private state: LiveVoiceSnapshot = { ...INITIAL_SNAPSHOT };
  private listeners = new Set<() => void>();
  private client: LiveVoiceClient | null = null;
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  private sessionSeq = 0;

  private turnUser = "";
  private turnAi = "";
  private turnCompleted = false;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): LiveVoiceSnapshot => this.state;

  private emit(patch: Partial<LiveVoiceSnapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private clearClock(): void {
    if (this.clockTimer) {
      clearInterval(this.clockTimer);
      this.clockTimer = null;
    }
  }

  private teardownClient(): void {
    this.clearClock();
    const active = this.client;
    this.client = null;
    if (active) {
      active.disconnect();
    }
  }

  /** Starts (or restarts) a Live Voice session. Call directly from a click handler to unlock audio. */
  start(overrides?: { voice?: string; model?: string }): void {
    const store = useBabelStore.getState();
    const cfg = store.voiceConfig;

    if (cfg && !cfg.included) {
      store.showToast(
        cfg.signedIn
          ? "Live Voice is included with Babel Plus & Pro"
          : "Sign in to Babel Cloud (Plus or Pro) to use Live Voice"
      );
      store.openSettings("account");
      return;
    }

    this.teardownClient();
    const seq = ++this.sessionSeq;

    const voice = overrides?.voice || cfg?.liveVoice || this.state.voice || "Aoede";
    const model = overrides?.model || cfg?.liveModel || this.state.model || "gemini-4-live";

    this.turnUser = "";
    this.turnAi = "";
    this.turnCompleted = false;

    store.setLiveVoiceOpen(true);
    this.emit({
      open: true,
      status: "connecting",
      errorText: null,
      muted: false,
      elapsedSec: 0,
      voice,
      model,
      userCaption: "",
      aiCaption: "",
      micLevel: 0,
      aiLevel: 0
    });

    const token = window.babelDesktop?.apiToken;
    const params = new URLSearchParams();
    if (token) params.set("token", token);
    if (voice) params.set("voice", voice);
    if (model) params.set("model", model);
    if (store.activeSessionId) params.set("sessionId", store.activeSessionId);
    const wsUrl = `${getWsBase()}/ws/voice-live?${params.toString()}`;

    const client = new LiveVoiceClient({
      onReady: (info) => {
        if (seq !== this.sessionSeq) return;
        this.clearClock();
        this.clockTimer = setInterval(() => {
          if (seq === this.sessionSeq && this.state.open && this.state.status !== "error") {
            this.emit({ elapsedSec: this.state.elapsedSec + 1 });
          }
        }, 1000);
        this.emit({
          status: "listening",
          errorText: null,
          model: info.model || this.state.model,
          voice: info.voice || this.state.voice
        });
      },
      onInputTranscript: (delta) => {
        if (seq !== this.sessionSeq) return;
        if (this.turnCompleted) {
          this.turnCompleted = false;
          this.turnUser = "";
          this.turnAi = "";
        }
        this.turnUser += delta;
        this.emit({
          userCaption: this.turnUser.trim(),
          aiCaption: this.turnAi.trim()
        });
      },
      onOutputTranscript: (delta) => {
        if (seq !== this.sessionSeq) return;
        this.turnCompleted = false;
        this.turnAi += delta;
        this.emit({ aiCaption: this.turnAi.trim() });
      },
      onSpeakingChange: (speaking) => {
        if (seq !== this.sessionSeq || this.state.status === "error") return;
        this.emit({ status: speaking ? "speaking" : "listening" });
      },
      onInterrupted: () => {
        if (seq !== this.sessionSeq) return;
        this.turnAi = "";
        this.emit({ status: "listening", aiCaption: "" });
      },
      onTurnComplete: () => {
        if (seq !== this.sessionSeq) return;
        const u = this.turnUser.trim();
        const a = this.turnAi.trim();
        this.turnCompleted = true;
        if (this.state.saveToChat && (u || a)) {
          void useBabelStore
            .getState()
            .appendVoiceTranscript(u, a, this.state.model)
            .catch(() => {});
        }
      },
      onLevel: (lvl) => {
        if (seq !== this.sessionSeq) return;
        // Skip React notification when completely silent and already zeroed
        if (lvl.mic === 0 && lvl.ai === 0 && this.state.micLevel === 0 && this.state.aiLevel === 0) {
          return;
        }
        this.emit({ micLevel: lvl.mic, aiLevel: lvl.ai });
      },
      onError: (msg) => {
        if (seq !== this.sessionSeq) return;
        this.clearClock();
        this.emit({ status: "error", errorText: msg, micLevel: 0, aiLevel: 0 });
      },
      onClose: (unexpected, reason) => {
        if (seq !== this.sessionSeq) return;
        this.clearClock();
        if (this.client === client) this.client = null;
        if (unexpected && this.state.status !== "error") {
          this.emit({
            status: "error",
            errorText: reason || "Live Voice disconnected.",
            micLevel: 0,
            aiLevel: 0
          });
        }
      }
    });

    // Unlock Web Audio playback synchronously inside the user gesture before awaiting WS/mic
    client.unlockPlayback();
    this.client = client;

    client.connect(wsUrl).catch((err) => {
      if (seq !== this.sessionSeq) return;
      this.clearClock();
      if (this.client === client) this.client = null;
      this.emit({
        status: "error",
        errorText: err instanceof Error ? err.message : String(err),
        micLevel: 0,
        aiLevel: 0
      });
    });
  }

  stop(): void {
    this.sessionSeq += 1;
    this.teardownClient();
    this.turnUser = "";
    this.turnAi = "";
    this.turnCompleted = false;
    useBabelStore.getState().setLiveVoiceOpen(false);
    this.emit({
      open: false,
      status: "idle",
      errorText: null,
      muted: false,
      elapsedSec: 0,
      userCaption: "",
      aiCaption: "",
      micLevel: 0,
      aiLevel: 0
    });
  }

  toggle(): void {
    if (this.state.open) {
      this.stop();
    } else {
      this.start();
    }
  }

  toggleMute(): void {
    const next = !this.state.muted;
    this.client?.setMuted(next);
    this.emit({ muted: next, ...(next ? { micLevel: 0 } : {}) });
  }

  setSaveToChat(save: boolean): void {
    this.emit({ saveToChat: save });
  }

  async switchVoice(nextVoice: string): Promise<void> {
    if (!nextVoice || nextVoice === this.state.voice) return;
    this.emit({ voice: nextVoice });
    try {
      await useBabelStore.getState().updateVoiceConfig({ liveVoice: nextVoice });
    } catch {
      /* keep local */
    }
    if (this.state.open) {
      this.start({ voice: nextVoice });
      useBabelStore.getState().showToast(`Voice switched to ${nextVoice}`);
    }
  }

  reconnect(): void {
    this.start({ voice: this.state.voice, model: this.state.model });
  }
}

export const liveVoiceController = new LiveVoiceController();

export function useLiveVoiceState(): LiveVoiceSnapshot {
  return useSyncExternalStore(liveVoiceController.subscribe, liveVoiceController.getSnapshot);
}
