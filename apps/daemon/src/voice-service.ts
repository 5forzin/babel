import type { DatabaseSync } from "node:sqlite";
import type { BabelPlan } from "@babel-harness/contracts";
import WebSocket from "ws";
import type { CloudClientService } from "./cloud-client.js";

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
  { id: "gemini-flash-lite-latest", label: "Fast & Accurate (Recommended)", description: "Sub-second dictation with technical term support" },
  { id: "gemini-3.5-flash-lite", label: "Balanced Dictation", description: "General-purpose speech transcription" },
  { id: "gemini-3.1-flash-lite", label: "Lightweight Dictation", description: "Compact low-latency fallback" }
];

export const LIVE_VOICE_MODEL_OPTIONS: readonly VoiceModelOption[] = [
  { id: "gemini-4-live", label: "Babel Voice HD (Recommended)", description: "Most natural 24 kHz voice with instant barge-in" },
  { id: "gemini-3.8-live", label: "Expressive Live", description: "Expressive conversational tone" },
  { id: "gemini-3.1-flash-live-preview", label: "Fast Live", description: "Low-latency interactive voice" },
  { id: "gemini-2.5-flash-native-audio-latest", label: "Classic Native Audio", description: "Standard native-audio baseline" }
];

export const DEFAULT_DICTATION_MODEL = "gemini-flash-lite-latest";
export const DEFAULT_LIVE_MODEL = "gemini-4-live";
export const DEFAULT_LIVE_VOICE = "Aoede";

const MAX_AUDIO_BASE64_BYTES = 16 * 1024 * 1024;

export interface PublicVoiceConfig {
  included: boolean;
  signedIn: boolean;
  plan: BabelPlan | null;
  hubUrl: string;
  dictationModel: string;
  liveModel: string;
  liveVoice: string;
  dictationClean: boolean;
  availableVoices: readonly VoiceOption[];
  availableDictationModels: readonly VoiceModelOption[];
  availableLiveModels: readonly VoiceModelOption[];
}

export interface VoiceConfigPatch {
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

export interface LiveVoiceToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface LiveVoiceToolResult {
  ok: boolean;
  output: string;
}

const MAX_VOICE_TOOL_OUTPUT_CHARS = 12_000;

interface VoiceSettingsRow {
  dictation_model: string;
  live_model: string;
  live_voice: string;
  dictation_clean: number;
}

function isPlanVoiceEntitled(plan: BabelPlan | null, voiceEnabled?: boolean): boolean {
  if (voiceEnabled === true) return true;
  return plan === "plus" || plan === "pro";
}

export class VoiceService {
  private readonly liveUpstreamSockets = new Set<WebSocket>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly cloud: CloudClientService
  ) {}

  private readRow(): VoiceSettingsRow {
    const row = this.db
      .prepare("SELECT dictation_model, live_model, live_voice, dictation_clean FROM voice_settings WHERE id = 1")
      .get() as VoiceSettingsRow | undefined;
    return {
      dictation_model: row?.dictation_model || DEFAULT_DICTATION_MODEL,
      live_model: row?.live_model || DEFAULT_LIVE_MODEL,
      live_voice: row?.live_voice || DEFAULT_LIVE_VOICE,
      dictation_clean: row?.dictation_clean ?? 1
    };
  }

  getPublicConfig(): PublicVoiceConfig {
    const row = this.readRow();
    const cloudStatus = this.cloud.getStatus();
    const plan = cloudStatus.signedIn ? (cloudStatus.account?.plan ?? "free") : null;
    const included = cloudStatus.signedIn && isPlanVoiceEntitled(plan, cloudStatus.account?.voiceEnabled);
    return {
      included,
      signedIn: cloudStatus.signedIn,
      plan,
      hubUrl: cloudStatus.hubUrl,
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
        VALUES (1, '', ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          gemini_api_key_enc = '',
          dictation_model = excluded.dictation_model,
          live_model = excluded.live_model,
          live_voice = excluded.live_voice,
          dictation_clean = excluded.dictation_clean,
          updated_at = excluded.updated_at
      `)
      .run(nextDictationModel, nextLiveModel, nextLiveVoice, nextClean, now);

    return this.getPublicConfig();
  }

  private requirePaidCloudSession(): { hubUrl: string; token: string } {
    const { hubUrl, token, status } = this.cloud.getAuthContext();
    if (!status.signedIn || !token) {
      throw new Error("Sign in to Babel Cloud (Plus or Pro) to use Voice Dictation and Live Voice.");
    }
    const plan = status.account?.plan ?? "free";
    if (!isPlanVoiceEntitled(plan, status.account?.voiceEnabled)) {
      throw new Error("Voice Dictation and Live Voice are included with Babel Plus and Pro plans.");
    }
    return { hubUrl, token };
  }

  async transcribeAudio(input: {
    audioBase64: string;
    mimeType?: string;
    model?: string;
    clean?: boolean;
  }): Promise<TranscribeResult> {
    const { hubUrl, token } = this.requirePaidCloudSession();

    const rawB64 = String(input.audioBase64 || "").replace(/^data:[^;]+;base64,/i, "").trim();
    if (!rawB64) throw new Error("Audio payload is empty.");
    if (rawB64.length > MAX_AUDIO_BASE64_BYTES) {
      throw new Error("Audio clip exceeds the 16 MB inline limit. Keep dictation clips shorter.");
    }

    const cfg = this.getPublicConfig();
    const res = await fetch(`${hubUrl}/api/voice/transcribe`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`
      },
      body: JSON.stringify({
        audioBase64: rawB64,
        mimeType: input.mimeType || "audio/webm",
        model: input.model?.trim() || cfg.dictationModel || DEFAULT_DICTATION_MODEL,
        clean: input.clean ?? cfg.dictationClean
      }),
      signal: AbortSignal.timeout(45_000)
    });

    const data = (await res.json().catch(() => ({}))) as Partial<TranscribeResult> & { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `Babel Cloud voice transcription failed (HTTP ${res.status}).`);
    }

    return {
      ok: true,
      text: String(data.text || ""),
      model: String(data.model || cfg.dictationModel || DEFAULT_DICTATION_MODEL),
      durationMs: Number(data.durationMs || 0),
      usage: {
        promptTokens: Number(data.usage?.promptTokens || 0),
        outputTokens: Number(data.usage?.outputTokens || 0),
        totalTokens: Number(data.usage?.totalTokens || 0)
      }
    };
  }

  attachLiveSession(
    clientWs: WebSocket,
    options?: {
      voice?: string;
      model?: string;
      contextSummary?: string;
      executeTool?: (call: LiveVoiceToolCall, signal: AbortSignal) => Promise<LiveVoiceToolResult>;
    }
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

    const { hubUrl, token, status } = this.cloud.getAuthContext();
    if (!status.signedIn || !token) {
      sendClient({
        type: "error",
        code: "AUTH_REQUIRED",
        message: "Sign in to Babel Cloud (Plus or Pro) to use Live Voice."
      });
      clientWs.close(1008, "Babel Cloud sign-in required");
      return;
    }

    const plan = status.account?.plan ?? "free";
    if (!isPlanVoiceEntitled(plan, status.account?.voiceEnabled)) {
      sendClient({
        type: "error",
        code: "PLAN_REQUIRED",
        message: "Live Voice is included with Babel Plus and Pro plans."
      });
      clientWs.close(1008, "Babel Plus or Pro required");
      return;
    }

    const cfg = this.getPublicConfig();
    const model = options?.model?.trim() || cfg.liveModel || DEFAULT_LIVE_MODEL;
    const voice = options?.voice?.trim() || cfg.liveVoice || DEFAULT_LIVE_VOICE;

    const wsBase = hubUrl.replace(/^http/, "ws").replace(/\/+$/, "");
    const params = new URLSearchParams();
    params.set("voice", voice);
    params.set("model", model);

    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`
    };
    if (options?.contextSummary?.trim()) {
      headers["x-babel-voice-context"] = Buffer.from(options.contextSummary.trim().slice(0, 2000), "utf8").toString("base64");
    }

    const upstream = new WebSocket(`${wsBase}/ws/voice-live?${params.toString()}`, { headers });
    this.liveUpstreamSockets.add(upstream);

    const pendingClientMessages: string[] = [];
    const activeToolAborts = new Map<string, AbortController>();
    let sawReady = false;
    let sawError = false;

    const cleanup = () => {
      for (const ac of activeToolAborts.values()) {
        try {
          ac.abort();
        } catch {
          /* ignore */
        }
      }
      activeToolAborts.clear();
      this.liveUpstreamSockets.delete(upstream);
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
        try {
          upstream.close();
        } catch {
          /* ignore */
        }
      }
    };

    const runToolCalls = async (calls: LiveVoiceToolCall[]) => {
      sendClient({
        type: "tool.start",
        calls: calls.map((c) => ({ id: c.id, name: c.name }))
      });

      const responses: Array<{ id: string; name: string; response: Record<string, unknown> }> = [];
      for (const call of calls) {
        const ac = new AbortController();
        activeToolAborts.set(call.id, ac);
        try {
          const result = options?.executeTool
            ? await options.executeTool(call, ac.signal)
            : { ok: false, output: "Local tool execution is not available in this session." };
          const clipped =
            result.output.length > MAX_VOICE_TOOL_OUTPUT_CHARS
              ? `${result.output.slice(0, MAX_VOICE_TOOL_OUTPUT_CHARS)}\n[... output truncated for voice ...]`
              : result.output;
          responses.push({
            id: call.id,
            name: call.name,
            response: result.ok ? { ok: true, result: clipped } : { ok: false, error: clipped }
          });
        } catch (err) {
          responses.push({
            id: call.id,
            name: call.name,
            response: { ok: false, error: err instanceof Error ? err.message : String(err) }
          });
        } finally {
          activeToolAborts.delete(call.id);
        }
      }

      if (upstream.readyState === WebSocket.OPEN && responses.length > 0) {
        try {
          upstream.send(JSON.stringify({ type: "tool.result", responses }));
        } catch {
          /* ignore */
        }
      }
      sendClient({ type: "tool.done" });
    };

    upstream.on("open", () => {
      while (pendingClientMessages.length > 0 && upstream.readyState === WebSocket.OPEN) {
        const queued = pendingClientMessages.shift();
        if (queued) upstream.send(queued);
      }
    });

    upstream.on("message", (raw) => {
      const text = raw.toString("utf8");
      if (text.includes('"type":"ready"')) sawReady = true;
      if (text.includes('"type":"error"')) sawError = true;

      if (text.includes('"type":"tool.call"') || text.includes('"type":"tool.cancel"')) {
        try {
          const parsed = JSON.parse(text) as {
            type?: string;
            calls?: LiveVoiceToolCall[];
            ids?: string[];
          };
          if (parsed.type === "tool.call" && Array.isArray(parsed.calls) && parsed.calls.length > 0) {
            void runToolCalls(parsed.calls);
            return;
          }
          if (parsed.type === "tool.cancel" && Array.isArray(parsed.ids)) {
            for (const id of parsed.ids) {
              activeToolAborts.get(id)?.abort();
              activeToolAborts.delete(id);
            }
            sendClient({ type: "tool.done" });
            return;
          }
        } catch {
          /* fall through */
        }
      }

      if (clientWs.readyState === WebSocket.OPEN) {
        try {
          clientWs.send(text);
        } catch {
          /* ignore broken client */
        }
      }
    });

    upstream.on("error", (err) => {
      sawError = true;
      sendClient({ type: "error", message: `Could not reach Babel Cloud Live Voice: ${err.message}` });
      cleanup();
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close(1011, "Upstream error");
    });

    upstream.on("close", (code, reason) => {
      this.liveUpstreamSockets.delete(upstream);
      const reasonText = reason?.toString("utf8") || "";
      if (!sawReady && !sawError) {
        sendClient({
          type: "error",
          message: reasonText || `Babel Cloud closed Live Voice before connecting (code ${code}).`
        });
      }
      sendClient({ type: "closed", code, reason: reasonText });
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.close(1000, reasonText.slice(0, 120));
      }
    });

    clientWs.on("message", (raw) => {
      const text = raw.toString("utf8");
      if (upstream.readyState === WebSocket.OPEN) {
        upstream.send(text);
      } else if (pendingClientMessages.length < 32) {
        pendingClientMessages.push(text);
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
