import WebSocket from "ws";

export const DEFAULT_DICTATION_MODEL = "gemini-flash-lite-latest";
export const DEFAULT_LIVE_MODEL = "gemini-4-live";
export const DEFAULT_LIVE_VOICE = "Aoede";

const ALLOWED_DICTATION_MODELS = new Set([
  "gemini-flash-lite-latest",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite"
]);

const ALLOWED_LIVE_MODELS = new Set([
  "gemini-4-live",
  "gemini-3.8-live",
  "gemini-3.1-flash-live-preview",
  "gemini-2.5-flash-native-audio-latest"
]);

const ALLOWED_VOICES = new Set([
  "Aoede",
  "Zephyr",
  "Kore",
  "Leda",
  "Puck",
  "Charon",
  "Fenrir",
  "Orus"
]);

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

export interface CloudTranscribeResult {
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
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export class CloudVoiceGateway {
  private readonly upstreamSockets = new Set<WebSocket>();

  constructor(private readonly geminiApiKey: string) {}

  get configured(): boolean {
    return Boolean(this.geminiApiKey.trim());
  }

  async transcribeAudio(input: {
    audioBase64: string;
    mimeType?: string;
    model?: string;
    clean?: boolean;
  }): Promise<CloudTranscribeResult> {
    if (!this.configured) {
      throw new Error("Voice service is not configured on this Babel Cloud server.");
    }

    const rawB64 = String(input.audioBase64 || "").replace(/^data:[^;]+;base64,/i, "").trim();
    if (!rawB64) throw new Error("Audio payload is empty.");
    if (rawB64.length > MAX_AUDIO_BASE64_BYTES) {
      throw new Error("Audio clip exceeds the 16 MB inline limit. Keep dictation clips shorter.");
    }

    const mimeType = normalizeAudioMime(input.mimeType || "audio/webm");
    const requestedModel = input.model?.trim() || DEFAULT_DICTATION_MODEL;
    const model = ALLOWED_DICTATION_MODELS.has(requestedModel) ? requestedModel : DEFAULT_DICTATION_MODEL;
    const clean = input.clean !== false;

    const instruction = clean
      ? "You are a high-accuracy speech-to-text transcriber for a software engineer. Transcribe the spoken audio in its original language (typically Brazilian Portuguese or English), preserving exact English technical terms, identifiers, file paths, library names, and CLI commands. Add natural punctuation and omit filler hesitations without altering meaning. Output ONLY the transcribed text with no commentary or wrapping quotes. If there is no speech or only silence/noise, output exactly: [SILENCE]"
      : "Transcribe the spoken audio verbatim in its original language, preserving exact words and technical terms. Output ONLY the transcribed text with no commentary or wrapping quotes. If there is no speech or only silence/noise, output exactly: [SILENCE]";

    const startedAt = Date.now();
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": this.geminiApiKey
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
      throw new Error(data.error?.message || `Voice transcription failed (HTTP ${res.status}).`);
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

    if (!this.configured) {
      sendClient({ type: "error", message: "Live Voice is not configured on this Babel Cloud server." });
      clientWs.close(1011, "Voice unavailable");
      return;
    }

    const reqModel = options?.model?.trim() || DEFAULT_LIVE_MODEL;
    const model = ALLOWED_LIVE_MODELS.has(reqModel) ? reqModel : DEFAULT_LIVE_MODEL;
    const reqVoice = options?.voice?.trim() || DEFAULT_LIVE_VOICE;
    const voice = ALLOWED_VOICES.has(reqVoice) ? reqVoice : DEFAULT_LIVE_VOICE;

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
      `?key=${encodeURIComponent(this.geminiApiKey)}`;

    const upstream = new WebSocket(upstreamUrl);
    this.upstreamSockets.add(upstream);

    let setupComplete = false;
    const pendingClientMessages: string[] = [];

    const pingTimer = setInterval(() => {
      if (clientWs.readyState === WebSocket.OPEN) {
        try {
          clientWs.ping();
        } catch {
          /* ignore */
        }
      }
    }, 20_000);

    const cleanup = () => {
      clearInterval(pingTimer);
      this.upstreamSockets.delete(upstream);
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
            realtimeInputConfig: {
              automaticActivityDetection: {
                disabled: false,
                prefixPaddingMs: 120,
                silenceDurationMs: 600
              }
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

      if (sc.interrupted) sendClient({ type: "interrupted" });
      if (sc.inputTranscription?.text) sendClient({ type: "transcript.input", text: sc.inputTranscription.text });
      if (sc.outputTranscription?.text) sendClient({ type: "transcript.output", text: sc.outputTranscription.text });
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
      if (sc.turnComplete) sendClient({ type: "turn.complete" });
    });

    upstream.on("error", (err) => {
      sendClient({ type: "error", message: `Live Voice upstream error: ${err.message}` });
      cleanup();
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close(1011, "Upstream error");
    });

    upstream.on("close", (code, reason) => {
      clearInterval(pingTimer);
      this.upstreamSockets.delete(upstream);
      const reasonText = reason?.toString("utf8") || "";
      if (!setupComplete) {
        sendClient({
          type: "error",
          message: reasonText || `Live Voice could not start (upstream code ${code}).`
        });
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
    for (const ws of this.upstreamSockets) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
    this.upstreamSockets.clear();
  }
}
