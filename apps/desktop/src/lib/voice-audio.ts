/**
 * High-quality Web Audio engine for Babel Dictation (Opus capture) and
 * Gemini Live full-duplex voice conversations (16kHz PCM capture via off-thread
 * AudioWorklet + gapless 24kHz PCM playback with instant barge-in flush).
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
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1
    }
  });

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
 * Off-main-thread AudioWorklet that smoothly resamples hardware mic audio
 * (typically 48kHz on Windows) to 16kHz 16-bit mono PCM in low-latency ~80ms
 * frames while computing RMS level for live waveform feedback.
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
  onInterrupted: () => void;
  onTurnComplete: () => void;
  onUsage?: (usage: LiveVoiceUsage) => void;
  onLevel: (levels: { mic: number; ai: number }) => void;
  onError: (message: string) => void;
  onClose: () => void;
}

export class LiveVoiceClient {
  private ws: WebSocket | null = null;
  private stream: MediaStream | null = null;
  private captureCtx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private fallbackNode: ScriptProcessorNode | null = null;
  private workletBlobUrl: string | null = null;

  private playCtx: AudioContext | null = null;
  private playAnalyser: AnalyserNode | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextPlayTime = 0;

  private muted = false;
  private closed = false;
  private speaking = false;
  private micLevel = 0;
  private levelRaf = 0;

  constructor(private readonly callbacks: LiveVoiceCallbacks) {}

  async connect(wsUrl: string): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Microphone capture is unavailable in this environment.");
    }

    // 1. Acquire microphone with hardware AEC + noise suppression for speaker-safe barge-in
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1
      }
    });

    // 2. Initialize dedicated 24kHz playback context (native Gemini Live output sample rate)
    this.playCtx = new AudioContext({ sampleRate: 24_000 });
    this.playAnalyser = this.playCtx.createAnalyser();
    this.playAnalyser.fftSize = 256;
    this.playAnalyser.smoothingTimeConstant = 0.72;
    this.playAnalyser.connect(this.playCtx.destination);
    if (this.playCtx.state === "suspended") {
      await this.playCtx.resume();
    }

    // 3. Connect WebSocket to Babel daemon relay (/ws/voice-live)
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      let settled = false;

      ws.onopen = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      ws.onerror = () => {
        if (!settled) {
          settled = true;
          reject(new Error("Could not connect to Babel Live Voice relay."));
        } else {
          this.callbacks.onError("Voice connection interrupted.");
        }
      };
      ws.onclose = () => {
        if (!settled) {
          settled = true;
          reject(new Error("Voice session closed before connecting."));
          return;
        }
        if (!this.closed) {
          this.disconnect();
        }
      };
      ws.onmessage = (ev) => {
        this.handleServerMessage(String(ev.data));
      };
    });

    // 4. Start off-thread PCM16 capture graph
    await this.startCaptureGraph();
    this.startLevelLoop();
  }

  private async startCaptureGraph(): Promise<void> {
    if (!this.stream) return;
    this.captureCtx = new AudioContext();
    if (this.captureCtx.state === "suspended") {
      await this.captureCtx.resume();
    }
    const source = this.captureCtx.createMediaStreamSource(this.stream);

    if (this.captureCtx.audioWorklet) {
      const blob = new Blob([PCM16_CAPTURE_WORKLET], { type: "application/javascript" });
      this.workletBlobUrl = URL.createObjectURL(blob);
      await this.captureCtx.audioWorklet.addModule(this.workletBlobUrl);
      this.workletNode = new AudioWorkletNode(this.captureCtx, "babel-pcm16-processor");
      this.workletNode.port.onmessage = (ev: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
        if (this.closed) return;
        const { pcm, rms } = ev.data;
        this.micLevel = this.muted ? 0 : Math.min(1, rms * 4.5);
        if (!this.muted && this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: "audio", data: arrayBufferToBase64(pcm) }));
        }
      };
      source.connect(this.workletNode);
      // Connect through a silent gain node so Chromium always pulls frames without echoing mic audio
      const muteSink = this.captureCtx.createGain();
      muteSink.gain.value = 0;
      this.workletNode.connect(muteSink);
      muteSink.connect(this.captureCtx.destination);
      return;
    }

    // Fallback for environments without AudioWorklet
    const proc = this.captureCtx.createScriptProcessor(4096, 1, 1);
    this.fallbackNode = proc;
    const ratio = this.captureCtx.sampleRate / 16_000;
    proc.onaudioprocess = (ev) => {
      if (this.closed) return;
      const input = ev.inputBuffer.getChannelData(0);
      const outLen = Math.floor(input.length / ratio);
      const pcm = new Int16Array(outLen);
      let sum = 0;
      for (let i = 0; i < outLen; i += 1) {
        const s = Math.max(-1, Math.min(1, input[Math.floor(i * ratio)] ?? 0));
        sum += s * s;
        pcm[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
      }
      this.micLevel = this.muted ? 0 : Math.min(1, Math.sqrt(sum / Math.max(1, outLen)) * 4.5);
      if (!this.muted && this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: "audio", data: arrayBufferToBase64(pcm.buffer) }));
      }
    };
    const muteSink = this.captureCtx.createGain();
    muteSink.gain.value = 0;
    source.connect(proc);
    proc.connect(muteSink);
    muteSink.connect(this.captureCtx.destination);
  }

  private startLevelLoop(): void {
    const freqBuf = new Uint8Array(this.playAnalyser?.frequencyBinCount ?? 64);
    const tick = () => {
      if (this.closed) return;
      let aiLevel = 0;
      if (this.playAnalyser && this.activeSources.size > 0) {
        this.playAnalyser.getByteTimeDomainData(freqBuf);
        let sum = 0;
        for (let i = 0; i < freqBuf.length; i += 1) {
          const v = (freqBuf[i] - 128) / 128;
          sum += v * v;
        }
        aiLevel = Math.min(1, Math.sqrt(sum / freqBuf.length) * 3.8);
      }
      this.callbacks.onLevel({ mic: this.micLevel, ai: aiLevel });
      this.levelRaf = requestAnimationFrame(tick);
    };
    this.levelRaf = requestAnimationFrame(tick);
  }

  private handleServerMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    switch (msg.type) {
      case "ready":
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
        this.callbacks.onError(String(msg.message || "Live Voice error."));
        break;
      default:
        break;
    }
  }

  private enqueuePcmAudio(base64Pcm: string, sampleRate: number): void {
    const ctx = this.playCtx;
    const target = this.playAnalyser;
    if (!ctx || !target || this.closed) return;
    if (ctx.state === "suspended") void ctx.resume();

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
    if (this.nextPlayTime < now + 0.01) {
      // Slight 35ms cushion on first chunk prevents start-of-turn pops/underruns
      this.nextPlayTime = now + 0.035;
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

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.micLevel = 0;
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: "audio_end" }));
      }
    }
  }

  sendText(text: string): void {
    if (this.ws?.readyState === WebSocket.OPEN && text.trim()) {
      this.ws.send(JSON.stringify({ type: "text", text: text.trim() }));
    }
  }

  disconnect(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.levelRaf) cancelAnimationFrame(this.levelRaf);
    this.flushPlayback();

    try {
      this.workletNode?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      this.fallbackNode?.disconnect();
    } catch {
      /* ignore */
    }
    if (this.workletBlobUrl) {
      URL.revokeObjectURL(this.workletBlobUrl);
      this.workletBlobUrl = null;
    }
    if (this.captureCtx) {
      void this.captureCtx.close().catch(() => {});
      this.captureCtx = null;
    }
    if (this.playCtx) {
      void this.playCtx.close().catch(() => {});
      this.playCtx = null;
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
        if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
          this.ws.close();
        }
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
    this.callbacks.onClose();
  }
}
