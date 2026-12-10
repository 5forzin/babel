import type { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import type { LocalSecretVault } from "./crypto-vault.js";

export interface VoiceOption {
  id: string;
  label: string;
  description: string;
}

export interface VoiceModelOption {
  id: string;
  label: string;
  description: string;
}

export const VOICE_OPTIONS: readonly VoiceOption[] = [
  { id: "Aoede", label: "Aoede", description: "Warm, expressive and natural" },
  { id: "Zephyr", label: "Zephyr", description: "Bright, conversational and crisp" },
  { id: "Kore", label: "Kore", description: "Clear, steady and confident" },
  { id: "Leda", label: "Leda", description: "Smooth, calm and articulate" },
  { id: "Puck", label: "Puck", description: "Lively, upbeat and friendly" },
  { id: "Charon", label: "Charon", description: "Deep, informative and relaxed" },
  { id: "Fenrir", label: "Fenrir", description: "Rich, grounded and authoritative" },
  { id: "Orus", label: "Orus", description: "Direct, focused and concise" }
];

export const DICTATION_MODEL_OPTIONS: readonly VoiceModelOption[] = [
  { id: "gemini-flash-lite-latest", label: "Gemini Flash-Lite (Recommended)", description: "Fastest (~0.9s), ultra-low cost, zero silence hallucinations" },
  { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite", description: "Fast and economical general dictation" },
  { id: "gemini-3.1-flash-lite", label: "Gemini 3.1 Flash-Lite", description: "Lightweight fallback dictation model" }
];

export const LIVE_VOICE_MODEL_OPTIONS: readonly VoiceModelOption[] = [
  { id: "gemini-4-live", label: "Gemini 4 Live (Recommended)", description: "Highest voice naturalness and lowest token usage" },
  { id: "gemini-3.8-live", label: "Gemini 3.8 Live", description: "Expressive native-audio live conversation" },
  { id: "gemini-3.1-flash-live-preview", label: "Gemini 3.1 Flash Live", description: "Fast low-latency preview model" },
  { id: "gemini-2.5-flash-native-audio-latest", label: "Gemini 2.5 Flash Native Audio", description: "Proven native audio baseline" }
];

export const DEFAULT_DICTATION_MODEL = "gemini-flash-lite-latest";
export const DEFAULT_LIVE_MODEL = "gemini-4-live";
export const DEFAULT_LIVE_VOICE = "Aoede";

const MAX_AUDIO_BASE64_BYTES = 16 * 1024 * 1024;
const ALLOWED_AUDIO_MIMES = new Set([
  "audio/webm",
  "audio/wav",
  "audio/x-wav",
  "audio/ogg",
  "audio/mp4",
  "audio/m4a",
  "audio/mpeg",
  "audio/mp3",
  "audio/flac",
  "audio/aac"
]);

export interface PublicVoiceConfig {
  hasApiKey: boolean;
  keySource: "vault" | "env" | "none";
  keyHint: string;
  dictationModel: string;
  liveModel: string;
  liveVoice: string;
  dictationClean: boolean;
  availableVoices: readonly VoiceOption[];
  availableDictationModels: readonly VoiceModelOption[];
  availableLiveModels: readonly VoiceModelOption[];
}

export interface VoiceConfigPatch {
  apiKey?: string;
  clearApiKey?: boolean;
  dictationModel?: string;
  liveModel?: string;
  liveVoice?: string;
  dictationClean?: boolean;
}

export interface TranscribeResult {
  ok: true;
  text: string;
  model: string;
  durationMs: number;
  usage: {
    promptTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
}

interface VoiceSettingsRow {
  gemini_api_key_enc: string;
  dictation_model: string;
  live_model: string;
  live_voice: string;
  dictation_clean: number;
}

function maskKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "••••••••";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

function normalizeAudioMime(rawMime: string): string {
  const base = rawMime.split(";")[0]?.trim().toLowerCase() || "audio/webm";
  if (base === "audio/x-wav") return "audio/wav";
  if (base === "audio/mp3") return "audio/mpeg";
  if (base === "audio/m4a") return "audio/mp4";
  if (!ALLOWED_AUDIO_MIMES.has(base)) {
    throw new Error(`Unsupported audio MIME type: "${rawMime}".`);
  }
  return base;
}

function cleanTranscriptText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^\[?\s*(SILENCE|SILENT|NO\s+SPEECH|INAUDIBLE)\s*\]?\.?$/i.test(trimmed)) return "";
  // Strip wrapping quotes if the model added them around the entire transcription
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export class VoiceService {
  private readonly liveUpstreamSockets = new Set<WebSocket>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly vault: LocalSecretVault
  ) {}

  private readRow(): VoiceSettingsRow {
    const row = this.db.prepare("SELECT * FROM voice_settings WHERE id = 1").get() as VoiceSettingsRow | undefined;
    return {
      gemini_api_key_enc: row?.gemini_api_key_enc ?? "",
      dictation_model: row?.dictation_model || DEFAULT_DICTATION_MODEL,
      live_model: row?.live_model || DEFAULT_LIVE_MODEL,
      live_voice: row?.live_voice || DEFAULT_LIVE_VOICE,
      dictation_clean: row?.dictation_clean ?? 1
    };
  }

  private resolveApiKey(): { apiKey: string; source: "vault" | "env" | "none" } {
    const row = this.readRow();
    if (row.gemini_api_key_enc) {
      try {
        const decrypted = this.vault.decrypt(row.gemini_api_key_enc).trim();
        if (decrypted) return { apiKey: decrypted, source: "vault" };
      } catch {
        /* fall through to env */
      }
    }
    const envKey = process.env.GEMINI_API_KEY?.trim() || "";
    if (envKey) return { apiKey: envKey, source: "env" };
    return { apiKey: "", source: "none" };
  }

  getPublicConfig(): PublicVoiceConfig {
    const row = this.readRow();
    const { apiKey, source } = this.resolveApiKey();
    return {
      hasApiKey: Boolean(apiKey),
      keySource: source,
      keyHint: maskKey(apiKey),
      dictationModel: row.dictation_model || DEFAULT_DICTATION_MODEL,
      liveModel: row.live_model || DEFAULT_LIVE_MODEL,
      liveVoice: row.live_voice || DEFAULT_LIVE_VOICE,
      dictationClean: Number(row.dictation_clean) !== 0,
      availableVoices: VOICE_OPTIONS,
      availableDictationModels: DICTATION_MODEL_OPTIONS,
      availableLiveModels: LIVE_VOICE_MODEL_OPTIONS
    };
  }

  updateConfig(patch: VoiceConfigPatch): PublicVoiceConfig {
    const current = this.readRow();
    let nextKeyEnc = current.gemini_api_key_enc;
    if (patch.clearApiKey === true) {
      nextKeyEnc = "";
    } else if (typeof patch.apiKey === "string" && patch.apiKey.trim()) {
      nextKeyEnc = this.vault.encrypt(patch.apiKey.trim());
    }

    const nextDictationModel =
      typeof patch.dictationModel === "string" && patch.dictationModel.trim()
        ? patch.dictationModel.trim()
        : current.dictation_model;
    const nextLiveModel =
      typeof patch.liveModel === "string" && patch.liveModel.trim()
        ? patch.liveModel.trim()
        : current.live_model;
    const nextLiveVoice =
      typeof patch.liveVoice === "string" && patch.liveVoice.trim()
        ? patch.liveVoice.trim()
        : current.live_voice;
    const nextClean =
      typeof patch.dictationClean === "boolean" ? (patch.dictationClean ? 1 : 0) : current.dictation_clean;

    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO voice_settings (id, gemini_api_key_enc, dictation_model, live_model, live_voice, dictation_clean, updated_at)
        VALUES (1, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          gemini_api_key_enc = excluded.gemini_api_key_enc,
          dictation_model = excluded.dictation_model,
          live_model = excluded.live_model,
          live_voice = excluded.live_voice,
          dictation_clean = excluded.dictation_clean,
          updated_at = excluded.updated_at
      `)
      .run(nextKeyEnc, nextDictationModel, nextLiveModel, nextLiveVoice, nextClean, now);

    return this.getPublicConfig();
  }

  async transcribeAudio(input: {
    audioBase64: string;
    mimeType?: string;
    model?: string;
    clean?: boolean;
  }): Promise<TranscribeResult> {
    const { apiKey } = this.resolveApiKey();
    if (!apiKey) {
      throw new Error("No Gemini API key is configured for Voice. Add your key in Settings -> Voice.");
    }

    const rawB64 = String(input.audioBase64 || "").replace(/^data:[^;]+;base64,/i, "").trim();
    if (!rawB64) throw new Error("Audio payload is empty.");
    if (rawB64.length > MAX_AUDIO_BASE64_BYTES) {
      throw new Error("Audio clip exceeds the 16 MB inline limit. Keep dictation clips shorter.");
    }

    const mimeType = normalizeAudioMime(input.mimeType || "audio/webm");
    const cfg = this.getPublicConfig();
    const model = input.model?.trim() || cfg.dictationModel || DEFAULT_DICTATION_MODEL;
    const clean = input.clean ?? cfg.dictationClean;

    const instruction = clean
      ? "You are a high-accuracy speech-to-text transcriber for a software engineer. Transcribe the spoken audio in its original language (typically Brazilian Portuguese or English), preserving exact English technical terms, identifiers, file paths, library names, and CLI commands. Add natural punctuation and omit filler hesitations without altering meaning. Output ONLY the transcribed text with no commentary or wrapping quotes. If there is no speech or only silence/noise, output exactly: [SILENCE]"
      : "Transcribe the spoken audio verbatim in its original language, preserving exact words and technical terms. Output ONLY the transcribed text with no commentary or wrapping quotes. If there is no speech or only silence/noise, output exactly: [SILENCE]";

    const startedAt = Date.now();
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: instruction },
              { inline_data: { mime_type: mimeType, data: rawB64 } }
            ]
          }
        ],
        generationConfig: {
          temperature: 0
        }
      }),
      signal: AbortSignal.timeout(45_000)
    });

    const data = (await res.json().catch(() => ({}))) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
      error?: { message?: string };
    };

    if (!res.ok) {
      throw new Error(data.error?.message || `Gemini transcription failed (HTTP ${res.status}).`);
    }

    const rawText = (data.candidates?.[0]?.content?.parts ?? [])
      .map((p) => (typeof p.text === "string" ? p.text : ""))
      .join("")
      .trim();

    return {
      ok: true,
      text: cleanTranscriptText(rawText),
      model,
      durationMs: Date.now() - startedAt,
      usage: {
        promptTokens: Number(data.usageMetadata?.promptTokenCount || 0),
        outputTokens: Number(data.usageMetadata?.candidatesTokenCount || 0),
        totalTokens: Number(data.usageMetadata?.totalTokenCount || 0)
      }
    };
  }

  attachLiveSession(
    clientWs: WebSocket,
    options?: { voice?: string; model?: string; contextSummary?: string }
  ): void {
    const sendClient = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        try {
          clientWs.send(JSON.stringify(payload));
        } catch {
          /* ignore broken client */
        }
      }
    };

    const { apiKey } = this.resolveApiKey();
    if (!apiKey) {
      sendClient({ type: "error", message: "No Gemini API key configured. Open Settings -> Voice to add one." });
      clientWs.close(1008, "Missing Gemini API key");
      return;
    }

    const cfg = this.getPublicConfig();
    const model = options?.model?.trim() || cfg.liveModel || DEFAULT_LIVE_MODEL;
    const voice = options?.voice?.trim() || cfg.liveVoice || DEFAULT_LIVE_VOICE;

    const systemParts = [
      "You are Babel, an intelligent, warm, direct voice assistant inside an AI software engineering workspace.",
      "Speak naturally in whatever language the user speaks (typically Brazilian Portuguese or English).",
      "Keep replies conversational, fluid, and concise for voice: avoid reading raw markdown syntax, bullet punctuation, or long code blocks aloud unless asked.",
      "Be practical, honest, and collaborative — like a sharp senior engineer brainstorming live with the user."
    ];
    if (options?.contextSummary?.trim()) {
      systemParts.push(`Active workspace context:\n${options.contextSummary.trim().slice(0, 2000)}`);
    }

    const upstreamUrl =
      `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent` +
      `?key=${encodeURIComponent(apiKey)}`;

    const upstream = new WebSocket(upstreamUrl);
    this.liveUpstreamSockets.add(upstream);

    let setupComplete = false;
    const pendingClientMessages: string[] = [];

    const cleanup = () => {
      this.liveUpstreamSockets.delete(upstream);
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
        try {
          upstream.close();
        } catch {
          /* ignore */
        }
      }
    };

    upstream.on("open", () => {
      upstream.send(
        JSON.stringify({
          setup: {
            model: model.startsWith("models/") ? model : `models/${model}`,
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: voice }
                }
              }
            },
            systemInstruction: {
              parts: [{ text: systemParts.join("\n\n") }]
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            contextWindowCompression: {
              slidingWindow: {}
            }
          }
        })
      );
    });

    upstream.on("message", (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.setupComplete !== undefined) {
        setupComplete = true;
        sendClient({ type: "ready", model, voice });
        while (pendingClientMessages.length > 0 && upstream.readyState === WebSocket.OPEN) {
          const queued = pendingClientMessages.shift();
          if (queued) upstream.send(queued);
        }
        return;
      }

      if (msg.usageMetadata && typeof msg.usageMetadata === "object") {
        const u = msg.usageMetadata as {
          promptTokenCount?: number;
          responseTokenCount?: number;
          totalTokenCount?: number;
          promptTokensDetails?: Array<{ modality?: string; tokenCount?: number }>;
          responseTokensDetails?: Array<{ modality?: string; tokenCount?: number }>;
        };
        const audioInputTokens =
          u.promptTokensDetails?.find((d) => d.modality === "AUDIO")?.tokenCount ?? 0;
        const audioOutputTokens =
          u.responseTokensDetails?.find((d) => d.modality === "AUDIO")?.tokenCount ?? 0;
        sendClient({
          type: "usage",
          promptTokens: Number(u.promptTokenCount || 0),
          responseTokens: Number(u.responseTokenCount || 0),
          totalTokens: Number(u.totalTokenCount || 0),
          audioInputTokens: Number(audioInputTokens || 0),
          audioOutputTokens: Number(audioOutputTokens || 0)
        });
      }

      const sc = msg.serverContent as
        | {
            interrupted?: boolean;
            turnComplete?: boolean;
            inputTranscription?: { text?: string };
            outputTranscription?: { text?: string };
            modelTurn?: {
              parts?: Array<{
                text?: string;
                inlineData?: { mimeType?: string; data?: string };
              }>;
            };
          }
        | undefined;

      if (!sc) return;

      if (sc.interrupted) {
        sendClient({ type: "interrupted" });
      }
      if (sc.inputTranscription?.text) {
        sendClient({ type: "transcript.input", text: sc.inputTranscription.text });
      }
      if (sc.outputTranscription?.text) {
        sendClient({ type: "transcript.output", text: sc.outputTranscription.text });
      }
      if (Array.isArray(sc.modelTurn?.parts)) {
        for (const part of sc.modelTurn.parts) {
          if (part.inlineData?.data && part.inlineData.mimeType?.startsWith("audio/")) {
            const rateMatch = /rate=(\d+)/i.exec(part.inlineData.mimeType);
            sendClient({
              type: "audio",
              data: part.inlineData.data,
              sampleRate: rateMatch ? Number(rateMatch[1]) : 24000
            });
          }
        }
      }
      if (sc.turnComplete) {
        sendClient({ type: "turn.complete" });
      }
    });

    upstream.on("error", (err) => {
      sendClient({ type: "error", message: `Gemini Live connection error: ${err.message}` });
      cleanup();
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close(1011, "Upstream error");
    });

    upstream.on("close", (code, reason) => {
      this.liveUpstreamSockets.delete(upstream);
      const reasonText = reason?.toString("utf8") || "";
      if (!setupComplete && reasonText) {
        sendClient({ type: "error", message: reasonText });
      }
      sendClient({ type: "closed", code, reason: reasonText });
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.close(1000, reasonText.slice(0, 120));
      }
    });

    const forwardToUpstream = (payload: string) => {
      if (upstream.readyState === WebSocket.OPEN && setupComplete) {
        upstream.send(payload);
      } else if (pendingClientMessages.length < 32) {
        pendingClientMessages.push(payload);
      }
    };

    clientWs.on("message", (raw) => {
      let msg: { type?: string; data?: string; text?: string };
      try {
        msg = JSON.parse(raw.toString("utf8")) as { type?: string; data?: string; text?: string };
      } catch {
        return;
      }

      if (msg.type === "audio" && typeof msg.data === "string" && msg.data.length > 0) {
        forwardToUpstream(
          JSON.stringify({
            realtimeInput: {
              audio: {
                mimeType: "audio/pcm;rate=16000",
                data: msg.data
              }
            }
          })
        );
      } else if (msg.type === "audio_end") {
        forwardToUpstream(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      } else if (msg.type === "text" && typeof msg.text === "string" && msg.text.trim()) {
        forwardToUpstream(
          JSON.stringify({
            clientContent: {
              turns: [{ role: "user", parts: [{ text: msg.text.trim() }] }],
              turnComplete: true
            }
          })
        );
      }
    });

    clientWs.on("close", cleanup);
    clientWs.on("error", cleanup);
  }

  closeAll(): void {
    for (const ws of this.liveUpstreamSockets) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
    this.liveUpstreamSockets.clear();
  }
}
