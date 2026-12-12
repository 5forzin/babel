/**
 * High-quality Web Audio engine for Babel Dictation (Opus capture) and
 * full-duplex Live Voice conversations (16kHz PCM capture via off-thread
 * AudioWorklet with automatic ScriptProcessor fallback + gapless 24kHz PCM
 * playback resampled onto the native hardware AudioContext + instant barge-in).
 */

export interface DictationClip {
  audioBase64: string;
  mimeType: string;
  durationMs: number;
}

export interface DictationSession {
  stop: () => Promise<DictationClip>;
  cancel: () => void;
}

function arrayBufferToBase64(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunkSize, bytes.length)));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function formatMicrophoneError(err: unknown): string {
  if (err && typeof err === "object" && "name" in err) {
    const name = String((err as { name?: string }).name || "");
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      return "Microphone permission denied. Allow microphone access in system settings and try again.";
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      return "No microphone found. Connect a microphone and try again.";
    }
    if (name === "NotReadableError" || name === "TrackStartError") {
      return "Microphone is busy in another application. Close the other app and retry.";
    }
  }
  return err instanceof Error ? err.message : "Could not access microphone.";
}

function pickDictationMimeType(): string {
  if (typeof MediaRecorder === "undefined") return "audio/webm";
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return "audio/webm";
}

export async function startDictationRecording(): Promise<DictationSession> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("Microphone capture is unavailable in this environment.");
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1
      }
    });
  } catch (err) {
    throw new Error(formatMicrophoneError(err));
  }

  const mimeType = pickDictationMimeType();
  const recorder = new MediaRecorder(stream, {
    ...(MediaRecorder.isTypeSupported(mimeType) ? { mimeType } : {}),
    audioBitsPerSecond: 64_000
  });

  const chunks: Blob[] = [];
  const startedAt = Date.now();
  let released = false;

  const releaseStream = () => {
    if (released) return;
    released = true;
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        /* ignore */
      }
    }
  };

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  recorder.start(120);

  return {
    stop: () =>
      new Promise<DictationClip>((resolve, reject) => {
        if (recorder.state === "inactive") {
          releaseStream();
          reject(new Error("Recording already stopped."));
          return;
        }
        recorder.onerror = () => {
          releaseStream();
          reject(new Error("Microphone recording failed."));
        };
        recorder.onstop = async () => {
          releaseStream();
          try {
            const actualMime = recorder.mimeType || mimeType;
            const blob = new Blob(chunks, { type: actualMime });
            const arrayBuf = await blob.arrayBuffer();
            resolve({
              audioBase64: arrayBufferToBase64(arrayBuf),
              mimeType: actualMime,
              durationMs: Date.now() - startedAt
            });
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        };
        recorder.stop();
      }),
    cancel: () => {
      recorder.onstop = null;
      recorder.ondataavailable = null;
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch {
        /* ignore */
      }
      releaseStream();
    }
  };
}

/**
 * Off-main-thread AudioWorklet that resamples hardware mic audio
 * (typically 48kHz on Windows) to 16kHz 16-bit mono PCM in low-latency 80ms
 * frames while computing RMS level for smooth waveform feedback.
 */
const PCM16_CAPTURE_WORKLET = `
class BabelPcm16Processor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.chunkSamples = 1280; // 80ms at 16kHz
    this.outBuf = new Int16Array(this.chunkSamples);
    this.outIdx = 0;
    this.srcCarry = new Float32Array(0);
    this.srcPos = 0;
    this.energySum = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;
    const ch = input[0];

    const combined = new Float32Array(this.srcCarry.length + ch.length);
    combined.set(this.srcCarry, 0);
    combined.set(ch, this.srcCarry.length);

    const ratio = sampleRate / this.targetRate;
    let pos = this.srcPos;

    while (pos + 1 < combined.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const sample = combined[idx] + (combined[idx + 1] - combined[idx]) * frac;
      const clamped = Math.max(-1, Math.min(1, sample));
      this.energySum += clamped * clamped;
      this.outBuf[this.outIdx++] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      pos += ratio;

      if (this.outIdx >= this.chunkSamples) {
        const rms = Math.sqrt(this.energySum / this.chunkSamples);
        const copy = this.outBuf.slice(0);
        this.port.postMessage({ pcm: copy.buffer, rms }, [copy.buffer]);
        this.outIdx = 0;
        this.energySum = 0;
      }
    }

    const keepFrom = Math.floor(pos);
    this.srcCarry = combined.slice(keepFrom);
    this.srcPos = pos - keepFrom;
    return true;
  }
}
registerProcessor('babel-pcm16-processor', BabelPcm16Processor);
`;

export interface LiveVoiceUsage {
  promptTokens: number;
  responseTokens: number;
  totalTokens: number;
  audioInputTokens: number;
  audioOutputTokens: number;
}

export interface LiveVoiceCallbacks {
  onReady: (info: { model: string; voice: string }) => void;
  onInputTranscript: (delta: string) => void;
  onOutputTranscript: (delta: string) => void;
  onSpeakingChange: (speaking: boolean) => void;
  onToolState?: (running: boolean, toolNames: string[]) => void;
  onInterrupted: () => void;
  onTurnComplete: () => void;
  onUsage?: (usage: LiveVoiceUsage) => void;
  onLevel: (levels: { mic: number; ai: number }) => void;
  onError: (message: string) => void;
  onClose: (unexpected: boolean, reason?: string) => void;
}

const HANDSHAKE_TIMEOUT_MS = 16_000;

export class LiveVoiceClient {
  private ws: WebSocket | null = null;
  private stream: MediaStream | null = null;
  private captureCtx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private fallbackNode: ScriptProcessorNode | null = null;
  private workletBlobUrl: string | null = null;

  private playCtx: AudioContext | null = null;
  private playGain: GainNode | null = null;
  private outputMuted = false;
  private playAnalyser: AnalyserNode | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextPlayTime = 0;

  private muted = false;
  private closed = false;
  private userEnded = false;
  private serverReady = false;
  private receivedError = false;
  private speaking = false;
  private rawMicLevel = 0;
  private smoothMicLevel = 0;
  private smoothAiLevel = 0;
  private levelRaf = 0;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly callbacks: LiveVoiceCallbacks) {}

  /**
   * Initialize and unlock the playback AudioContext synchronously inside a user
   * click handler before awaiting getUserMedia or WebSocket handshakes.
   */
  unlockPlayback(): void {
    if (this.playCtx || this.closed) return;
    try {
      // Always use hardware native sample rate so Windows WASAPI/Bluetooth drivers
      // never fail or stall; 24kHz PCM buffers are cleanly resampled by Web Audio.
      this.playCtx = new AudioContext();
      this.playAnalyser = this.playCtx.createAnalyser();
      this.playAnalyser.fftSize = 256;
      this.playAnalyser.smoothingTimeConstant = 0.72;
      this.playGain = this.playCtx.createGain();
      this.playGain.gain.value = this.outputMuted ? 0 : 1;
      this.playAnalyser.connect(this.playGain);
      this.playGain.connect(this.playCtx.destination);
      if (this.playCtx.state === "suspended") {
        void this.playCtx.resume().catch(() => {});
      }
    } catch {
      /* will retry inside connect */
    }
  }

  async connect(wsUrl: string): Promise<void> {
    if (this.closed) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Microphone capture is unavailable in this environment.");
    }

    // 1. Ensure playback AudioContext is initialized and resumed
    this.unlockPlayback();
    if (this.playCtx?.state === "suspended") {
      await this.playCtx.resume().catch(() => {});
    }
    if (this.closed) {
      this.cleanupResources();
      return;
    }

    // 2. Acquire microphone with hardware AEC + NS + AGC for speaker-safe barge-in
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1
        }
      });
    } catch (err) {
      this.cleanupResources();
      throw new Error(formatMicrophoneError(err));
    }
    if (this.closed) {
      this.cleanupResources();
      return;
    }

    // 3. Connect WebSocket to Babel daemon relay (/ws/voice-live)
    await new Promise<void>((resolve, reject) => {
      if (this.closed) {
        reject(new Error("Voice session cancelled."));
        return;
      }
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      let settled = false;

      const openTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          reject(new Error("Timed out connecting to local Babel daemon."));
        }
      }, 10_000);

      ws.onopen = () => {
        clearTimeout(openTimer);
        if (this.closed) {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          if (!settled) {
            settled = true;
            reject(new Error("Voice session cancelled."));
          }
          return;
        }
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      ws.onerror = () => {
        clearTimeout(openTimer);
        if (!settled) {
          settled = true;
          reject(new Error("Could not connect to Babel Live Voice relay."));
        } else if (!this.userEnded && !this.receivedError) {
          this.receivedError = true;
          this.callbacks.onError("Voice connection interrupted.");
        }
      };
      ws.onclose = (ev) => {
        clearTimeout(openTimer);
        const reason = ev.reason || "";
        if (!settled) {
          settled = true;
          reject(new Error(reason || "Voice session closed before connecting."));
          return;
        }
        if (!this.closed) {
          const unexpected = !this.userEnded;
          if (unexpected && !this.receivedError) {
            this.receivedError = true;
            this.callbacks.onError(
              reason || (this.serverReady ? "Live Voice connection closed." : "Could not establish Live Voice session.")
            );
          }
          this.finalizeClose(unexpected, reason);
        }
      };
      ws.onmessage = (ev) => {
        this.handleServerMessage(String(ev.data));
      };
    });

    if (this.closed) {
      this.cleanupResources();
      return;
    }

    // 4. Guard against stalled upstream handshake (if { type: "ready" } never arrives)
    this.readyTimer = setTimeout(() => {
      if (!this.closed && !this.serverReady) {
        this.receivedError = true;
        this.callbacks.onError("Live Voice timed out waiting for server ready. Try reconnecting.");
        this.finalizeClose(true, "Handshake timeout");
      }
    }, HANDSHAKE_TIMEOUT_MS);

    // 5. Start low-latency PCM16 capture (AudioWorklet with resilient fallback)
    await this.startCaptureGraph();
    if (this.closed) {
      this.cleanupResources();
      return;
    }
    this.startLevelLoop();
  }

  private async startCaptureGraph(): Promise<void> {
    if (!this.stream || this.closed) return;
    this.captureCtx = new AudioContext();
    if (this.captureCtx.state === "suspended") {
      await this.captureCtx.resume().catch(() => {});
    }
    if (this.closed || !this.stream || !this.captureCtx) return;

    const source = this.captureCtx.createMediaStreamSource(this.stream);
    const muteSink = this.captureCtx.createGain();
    muteSink.gain.value = 0;

    // Prefer off-main-thread AudioWorklet, but seamlessly fall back if sandbox/driver rejects Blob module
    if (this.captureCtx.audioWorklet) {
      try {
        const blob = new Blob([PCM16_CAPTURE_WORKLET], { type: "application/javascript" });
        this.workletBlobUrl = URL.createObjectURL(blob);
        await this.captureCtx.audioWorklet.addModule(this.workletBlobUrl);
        if (this.closed || !this.captureCtx) return;

        this.workletNode = new AudioWorkletNode(this.captureCtx, "babel-pcm16-processor");
        this.workletNode.port.onmessage = (ev: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
          if (this.closed) return;
          const { pcm, rms } = ev.data;
          this.rawMicLevel = this.muted ? 0 : Math.min(1, rms * 5.2);
          // Only stream PCM frames once upstream Gemini Live setupComplete ("ready") has arrived
          if (!this.muted && this.serverReady && this.ws?.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ type: "audio", data: arrayBufferToBase64(pcm) }));
          }
        };
        source.connect(this.workletNode);
        this.workletNode.connect(muteSink);
        muteSink.connect(this.captureCtx.destination);
        return;
      } catch {
        if (this.workletBlobUrl) {
          URL.revokeObjectURL(this.workletBlobUrl);
          this.workletBlobUrl = null;
        }
        try {
          this.workletNode?.disconnect();
        } catch {
          /* ignore */
        }
        this.workletNode = null;
      }
    }

    if (this.closed || !this.captureCtx) return;

    // Resilient fallback using ScriptProcessorNode with linear interpolation resampling to 16kHz
    const proc = this.captureCtx.createScriptProcessor(4096, 1, 1);
    this.fallbackNode = proc;
    const ratio = this.captureCtx.sampleRate / 16_000;
    proc.onaudioprocess = (ev) => {
      if (this.closed) return;
      const input = ev.inputBuffer.getChannelData(0);
      const outLen = Math.max(1, Math.floor((input.length - 1) / ratio));
      const pcm = new Int16Array(outLen);
      let sum = 0;
      for (let i = 0; i < outLen; i += 1) {
        const pos = i * ratio;
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const a = input[idx] ?? 0;
        const b = input[idx + 1] ?? a;
        const s = Math.max(-1, Math.min(1, a + (b - a) * frac));
        sum += s * s;
        pcm[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
      }
      this.rawMicLevel = this.muted ? 0 : Math.min(1, Math.sqrt(sum / outLen) * 5.2);
      if (!this.muted && this.serverReady && this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: "audio", data: arrayBufferToBase64(pcm.buffer) }));
      }
    };
    source.connect(proc);
    proc.connect(muteSink);
    muteSink.connect(this.captureCtx.destination);
  }

  private startLevelLoop(): void {
    const freqBuf = new Uint8Array(this.playAnalyser?.frequencyBinCount ?? 64);
    const tick = () => {
      if (this.closed) return;
      let rawAi = 0;
      if (this.playAnalyser && this.activeSources.size > 0) {
        this.playAnalyser.getByteTimeDomainData(freqBuf);
        let sum = 0;
        for (let i = 0; i < freqBuf.length; i += 1) {
          const v = (freqBuf[i] - 128) / 128;
          sum += v * v;
        }
        rawAi = Math.min(1, Math.sqrt(sum / freqBuf.length) * 4.4);
      }
      // Smooth attack/release envelope for natural reactive motion
      const micTarget = this.muted ? 0 : this.rawMicLevel;
      this.smoothMicLevel += (micTarget - this.smoothMicLevel) * (micTarget > this.smoothMicLevel ? 0.42 : 0.16);
      this.smoothAiLevel += (rawAi - this.smoothAiLevel) * (rawAi > this.smoothAiLevel ? 0.45 : 0.18);

      this.callbacks.onLevel({
        mic: this.smoothMicLevel < 0.005 ? 0 : this.smoothMicLevel,
        ai: this.smoothAiLevel < 0.005 ? 0 : this.smoothAiLevel
      });
      this.levelRaf = requestAnimationFrame(tick);
    };
    this.levelRaf = requestAnimationFrame(tick);
  }

  private handleServerMessage(raw: string): void {
    if (this.closed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    switch (msg.type) {
      case "ready":
        this.serverReady = true;
        if (this.readyTimer) {
          clearTimeout(this.readyTimer);
          this.readyTimer = null;
        }
        this.callbacks.onReady({
          model: String(msg.model || ""),
          voice: String(msg.voice || "")
        });
        break;
      case "audio":
        if (typeof msg.data === "string") {
          this.enqueuePcmAudio(msg.data, typeof msg.sampleRate === "number" ? msg.sampleRate : 24_000);
        }
        break;
      case "transcript.input":
        if (typeof msg.text === "string") this.callbacks.onInputTranscript(msg.text);
        break;
      case "transcript.output":
        if (typeof msg.text === "string") this.callbacks.onOutputTranscript(msg.text);
        break;
      case "interrupted":
        this.flushPlayback();
        this.callbacks.onInterrupted();
        break;
      case "turn.complete":
        this.callbacks.onTurnComplete();
        break;
      case "tool.start": {
        const calls = Array.isArray(msg.calls) ? (msg.calls as Array<{ name?: string }>) : [];
        this.callbacks.onToolState?.(
          true,
          calls.map((c) => String(c.name || "")).filter(Boolean)
        );
        break;
      }
      case "tool.done":
        this.callbacks.onToolState?.(false, []);
        break;
      case "usage":
        this.callbacks.onUsage?.({
          promptTokens: Number(msg.promptTokens || 0),
          responseTokens: Number(msg.responseTokens || 0),
          totalTokens: Number(msg.totalTokens || 0),
          audioInputTokens: Number(msg.audioInputTokens || 0),
          audioOutputTokens: Number(msg.audioOutputTokens || 0)
        });
        break;
      case "error":
        this.receivedError = true;
        if (this.readyTimer) {
          clearTimeout(this.readyTimer);
          this.readyTimer = null;
        }
        this.callbacks.onError(String(msg.message || "Live Voice error."));
        break;
      case "closed":
        if (!this.userEnded && !this.receivedError) {
          const reason = typeof msg.reason === "string" && msg.reason.trim() ? msg.reason.trim() : "";
          this.receivedError = true;
          this.callbacks.onError(reason || "Live Voice session ended unexpectedly.");
        }
        break;
      default:
        break;
    }
  }

  private enqueuePcmAudio(base64Pcm: string, sampleRate: number): void {
    const ctx = this.playCtx;
    const target = this.playAnalyser;
    if (!ctx || !target || this.closed) return;
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});

    const bytes = base64ToBytes(base64Pcm);
    const sampleCount = Math.floor(bytes.byteLength / 2);
    if (sampleCount === 0) return;

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const floats = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i += 1) {
      floats[i] = view.getInt16(i * 2, true) / 32768;
    }

    const audioBuffer = ctx.createBuffer(1, sampleCount, sampleRate);
    audioBuffer.copyToChannel(floats, 0);

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(target);

    const now = ctx.currentTime;
    if (this.nextPlayTime < now + 0.012) {
      // Small 40ms jitter buffer on turn start prevents audible pops/underruns
      this.nextPlayTime = now + 0.04;
    }
    const startAt = this.nextPlayTime;
    this.nextPlayTime += audioBuffer.duration;

    this.activeSources.add(source);
    if (!this.speaking) {
      this.speaking = true;
      this.callbacks.onSpeakingChange(true);
    }

    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0 && this.speaking) {
        this.speaking = false;
        this.callbacks.onSpeakingChange(false);
      }
    };

    source.start(startAt);
  }

  flushPlayback(): void {
    for (const src of this.activeSources) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.activeSources.clear();
    this.nextPlayTime = 0;
    if (this.speaking) {
      this.speaking = false;
      this.callbacks.onSpeakingChange(false);
    }
  }

  setOutputMuted(muted: boolean): void {
    this.outputMuted = muted;
    const gain = this.playGain?.gain;
    if (!gain || !this.playCtx) return;
    const target = muted ? 0 : 1;
    try {
      const now = this.playCtx.currentTime;
      gain.cancelScheduledValues(now);
      gain.setTargetAtTime(target, now, 0.015);
    } catch {
      gain.value = target;
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.rawMicLevel = 0;
      if (this.serverReady && this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: "audio_end" }));
      }
    }
  }

  sendText(text: string): void {
    if (this.serverReady && this.ws?.readyState === WebSocket.OPEN && text.trim()) {
      this.ws.send(JSON.stringify({ type: "text", text: text.trim() }));
    }
  }

  private cleanupResources(): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    if (this.levelRaf) {
      cancelAnimationFrame(this.levelRaf);
      this.levelRaf = 0;
    }
    this.flushPlayback();

    try {
      this.workletNode?.disconnect();
    } catch {
      /* ignore */
    }
    this.workletNode = null;

    try {
      this.fallbackNode?.disconnect();
    } catch {
      /* ignore */
    }
    this.fallbackNode = null;

    if (this.workletBlobUrl) {
      URL.revokeObjectURL(this.workletBlobUrl);
      this.workletBlobUrl = null;
    }
    if (this.captureCtx) {
      void this.captureCtx.close().catch(() => {});
      this.captureCtx = null;
    }
    try {
      this.playGain?.disconnect();
    } catch {
      /* ignore */
    }
    this.playGain = null;
    if (this.playCtx) {
      void this.playCtx.close().catch(() => {});
      this.playCtx = null;
      this.playAnalyser = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          /* ignore */
        }
      }
      this.stream = null;
    }
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
          this.ws.close(1000, "Ended by user");
        }
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
  }

  private finalizeClose(unexpected: boolean, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.cleanupResources();
    this.callbacks.onClose(unexpected, reason);
  }

  disconnect(): void {
    this.userEnded = true;
    this.finalizeClose(false);
  }
}
