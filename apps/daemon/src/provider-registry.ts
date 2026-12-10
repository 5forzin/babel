import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  CatalogModel,
  ProviderConfig,
  ProviderKind,
  ProviderProtocol,
  ProviderUpsertInput,
  RuntimeId,
  RuntimeSpec
} from "@babel-harness/contracts";
import { detectCliBinary, fetchWithTls } from "@babel-harness/runtime-adapters";
import type { LocalSecretVault } from "./crypto-vault.js";

interface ProviderPreset {
  defaultName: string;
  protocol: ProviderProtocol;
  defaultBaseUrl: string;
  runtime: RuntimeId;
  models: Array<{
    id: string;
    label: string;
    contextTokens?: number;
    maxOutputTokens?: number;
    reasoningLevels?: string[];
  }>;
}

export const PROVIDER_PRESETS: Record<ProviderKind, ProviderPreset> = {
  anthropic: {
    defaultName: "Anthropic",
    protocol: "anthropic",
    defaultBaseUrl: "https://api.anthropic.com",
    runtime: "anthropic-api",
    models: [
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", contextTokens: 200000, maxOutputTokens: 64000 },
      { id: "claude-opus-4-1", label: "Claude Opus 4.1", contextTokens: 200000, maxOutputTokens: 32000 },
      { id: "claude-haiku-3-5", label: "Claude Haiku 3.5", contextTokens: 200000, maxOutputTokens: 8192 }
    ]
  },
  openai: {
    defaultName: "OpenAI",
    protocol: "openai",
    defaultBaseUrl: "https://api.openai.com/v1",
    runtime: "openai-api",
    models: [
      { id: "gpt-5", label: "GPT-5", contextTokens: 256000, maxOutputTokens: 32768, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
      { id: "gpt-4.1", label: "GPT-4.1", contextTokens: 1000000, maxOutputTokens: 32768 },
      { id: "o3", label: "o3", contextTokens: 200000, maxOutputTokens: 65536, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] }
    ]
  },
  openrouter: {
    defaultName: "OpenRouter",
    protocol: "openai",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    runtime: "openai-api",
    models: [
      { id: "anthropic/claude-sonnet-4", label: "Claude Sonnet 4 (OpenRouter)", contextTokens: 200000 },
      { id: "openai/gpt-4.1", label: "GPT-4.1 (OpenRouter)", contextTokens: 1000000 },
      { id: "deepseek/deepseek-r1", label: "DeepSeek R1", contextTokens: 128000 }
    ]
  },
  xai: {
    defaultName: "xAI (Grok)",
    protocol: "openai",
    defaultBaseUrl: "https://api.x.ai/v1",
    runtime: "openai-api",
    models: [
      { id: "grok-4", label: "Grok 4", contextTokens: 256000 },
      { id: "grok-3-mini", label: "Grok 3 Mini", contextTokens: 131072 }
    ]
  },
  moonshot: {
    defaultName: "Moonshot (Kimi)",
    protocol: "openai",
    defaultBaseUrl: "https://api.moonshot.cn/v1",
    runtime: "openai-api",
    models: [
      { id: "kimi-k2", label: "Kimi K2", contextTokens: 128000 },
      { id: "moonshot-v1-128k", label: "Moonshot 128K", contextTokens: 128000 }
    ]
  },
  ollama: {
    defaultName: "Ollama (Local)",
    protocol: "openai",
    defaultBaseUrl: "http://127.0.0.1:11434/v1",
    runtime: "ollama-api",
    models: [
      { id: "qwen2.5-coder:14b", label: "Qwen 2.5 Coder 14B (Local)", contextTokens: 32768 },
      { id: "llama3.3:latest", label: "Llama 3.3 (Local)", contextTokens: 128000 }
    ]
  },
  "custom-gateway": {
    defaultName: "Custom Gateway",
    protocol: "openai",
    defaultBaseUrl: "http://127.0.0.1:4000/v1",
    runtime: "custom-gateway",
    models: []
  },
  "claude-code": {
    defaultName: "Claude Code CLI",
    protocol: "cli",
    defaultBaseUrl: "",
    runtime: "claude-code",
    models: [
      { id: "claude-sonnet-4-5", label: "Claude Code (Sonnet)", contextTokens: 200000 },
      { id: "claude-opus-4-1", label: "Claude Code (Opus)", contextTokens: 200000 }
    ]
  },
  codex: {
    defaultName: "Codex CLI",
    protocol: "cli",
    defaultBaseUrl: "",
    runtime: "codex",
    models: [{ id: "codex-default", label: "Codex CLI Default", contextTokens: 200000 }]
  },
  opencode: {
    defaultName: "OpenCode CLI",
    protocol: "cli",
    defaultBaseUrl: "",
    runtime: "opencode",
    models: [{ id: "opencode-default", label: "OpenCode CLI Default", contextTokens: 200000 }]
  }
};

export interface DecryptedProvider extends ProviderConfig {
  apiKey: string;
}

interface ProviderRow {
  id: string;
  name: string;
  kind: string;
  protocol: string;
  base_url: string;
  api_key_enc: string;
  api_key_hint: string | null;
  enabled: number;
  trust_tier: string;
  default_models_json: string;
  custom_headers_json: string;
  ca_cert_path: string | null;
  allow_insecure_tls: number;
  created_at: string;
  updated_at: string;
}

function isClaudeCodeGatewayModel(modelId: string): boolean {
  return /^claude\s*code\s*api\//i.test(modelId.trim());
}

/**
 * Token limits the provider preset publishes for a model. Models the preset does not describe
 * (custom or discovered ids) yield no limits: the catalog's display defaults for such models are
 * placeholders and must not cap real requests.
 */
function lookupPresetModelLimits(
  kind: ProviderKind,
  upstreamModelId: string
): { contextTokens?: number; maxOutputTokens?: number } {
  const meta = PROVIDER_PRESETS[kind].models.find((m) => m.id === upstreamModelId);
  const limits: { contextTokens?: number; maxOutputTokens?: number } = {};
  if (meta?.contextTokens) limits.contextTokens = meta.contextTokens;
  if (meta?.maxOutputTokens) limits.maxOutputTokens = meta.maxOutputTokens;
  return limits;
}

export class ProviderRegistry {
  private readonly discoveredCache = new Map<string, { fetchedAt: number; models: CatalogModel[] }>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly vault: LocalSecretVault
  ) {}

  private rowToProvider(row: ProviderRow): DecryptedProvider {
    const apiKey = this.vault.decrypt(row.api_key_enc);
    let defaultModels: string[] = [];
    let customHeaders: Record<string, string> = {};
    try {
      defaultModels = JSON.parse(row.default_models_json) as string[];
    } catch {
      defaultModels = [];
    }
    try {
      customHeaders = JSON.parse(row.custom_headers_json) as Record<string, string>;
    } catch {
      customHeaders = {};
    }

    return {
      id: row.id,
      name: row.name,
      kind: row.kind as ProviderKind,
      protocol: row.protocol as ProviderProtocol,
      baseUrl: row.base_url,
      hasApiKey: apiKey.length > 0,
      apiKeyHint: row.api_key_hint,
      apiKey,
      enabled: row.enabled === 1,
      trustTier: (row.trust_tier || "trusted") as ProviderConfig["trustTier"],
      defaultModels,
      customHeaders,
      caCertPath: row.ca_cert_path,
      allowInsecureTls: row.allow_insecure_tls === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  toPublic(p: DecryptedProvider): ProviderConfig {
    const { apiKey: _secret, ...pub } = p;
    return pub;
  }

  listAll(): DecryptedProvider[] {
    const rows = this.db.prepare("SELECT * FROM providers ORDER BY created_at ASC").all() as unknown as ProviderRow[];
    return rows.map((r) => this.rowToProvider(r));
  }

  listPublic(): ProviderConfig[] {
    return this.listAll().map((p) => this.toPublic(p));
  }

  getById(id: string): DecryptedProvider | null {
    const row = this.db.prepare("SELECT * FROM providers WHERE id = ?").get(id) as unknown as ProviderRow | undefined;
    return row ? this.rowToProvider(row) : null;
  }

  upsert(input: ProviderUpsertInput): ProviderConfig {
    const now = new Date().toISOString();
    const preset = PROVIDER_PRESETS[input.kind];
    const id = input.id?.trim() || `prov_${crypto.randomBytes(6).toString("hex")}`;
    const existing = this.getById(id);

    const protocol = input.protocol ?? existing?.protocol ?? preset.protocol;
    const baseUrl = input.baseUrl !== undefined ? input.baseUrl.trim() : existing?.baseUrl ?? preset.defaultBaseUrl;
    const rawKey = input.apiKey !== undefined ? input.apiKey.trim() : existing?.apiKey ?? "";
    const apiKeyEnc = rawKey ? this.vault.encrypt(rawKey) : "";
    const apiKeyHint = rawKey ? this.vault.hint(rawKey) : null;
    const enabled = input.enabled !== undefined ? input.enabled : existing?.enabled ?? true;
    const trustTier = input.trustTier ?? existing?.trustTier ?? (input.kind === "ollama" ? "local" : "trusted");
    const defaultModels = input.defaultModels ?? existing?.defaultModels ?? preset.models.map((m) => m.id);
    const customHeaders = input.customHeaders ?? existing?.customHeaders ?? {};
    const caCertPath = input.caCertPath !== undefined ? input.caCertPath : existing?.caCertPath ?? null;
    const allowInsecureTls = input.allowInsecureTls ?? existing?.allowInsecureTls ?? false;

    this.db
      .prepare(`
        INSERT INTO providers (
          id, name, kind, protocol, base_url, api_key_enc, api_key_hint, enabled,
          trust_tier, default_models_json, custom_headers_json, ca_cert_path, allow_insecure_tls,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          kind = excluded.kind,
          protocol = excluded.protocol,
          base_url = excluded.base_url,
          api_key_enc = excluded.api_key_enc,
          api_key_hint = excluded.api_key_hint,
          enabled = excluded.enabled,
          trust_tier = excluded.trust_tier,
          default_models_json = excluded.default_models_json,
          custom_headers_json = excluded.custom_headers_json,
          ca_cert_path = excluded.ca_cert_path,
          allow_insecure_tls = excluded.allow_insecure_tls,
          updated_at = excluded.updated_at
      `)
      .run(
        id,
        input.name.trim(),
        input.kind,
        protocol,
        baseUrl,
        apiKeyEnc,
        apiKeyHint,
        enabled ? 1 : 0,
        trustTier,
        JSON.stringify(defaultModels),
        JSON.stringify(customHeaders),
        caCertPath,
        allowInsecureTls ? 1 : 0,
        existing?.createdAt ?? now,
        now
      );

    this.discoveredCache.delete(id);
    return this.toPublic(this.getById(id)!);
  }

  delete(id: string): boolean {
    const res = this.db.prepare("DELETE FROM providers WHERE id = ?").run(id);
    this.discoveredCache.delete(id);
    return res.changes > 0;
  }

  detectRuntimes(): Record<string, RuntimeSpec> {
    const claude = detectCliBinary("claude");
    const codex = detectCliBinary("codex");
    const opencode = detectCliBinary("opencode");
    return {
      "anthropic-api": { id: "anthropic-api", version: "2023-06-01", protocol: "http-sse", available: true, supportedProviders: ["anthropic", "custom-gateway"] },
      "openai-api": { id: "openai-api", version: "v1", protocol: "http-sse", available: true, supportedProviders: ["openai", "openrouter", "xai", "moonshot", "custom-gateway"] },
      "ollama-api": { id: "ollama-api", version: "local", protocol: "http-sse", available: true, supportedProviders: ["ollama"] },
      "custom-gateway": { id: "custom-gateway", version: "v1", protocol: "http-sse", available: true, supportedProviders: ["custom-gateway"] },
      "claude-code": { id: "claude-code", version: claude.version, protocol: "stream-json", available: claude.available, binaryPath: claude.binaryPath, supportedProviders: ["claude-code", "anthropic", "custom-gateway"] },
      codex: { id: "codex", version: codex.version, protocol: "stream-json", available: codex.available, binaryPath: codex.binaryPath, supportedProviders: ["codex", "openai"] },
      opencode: { id: "opencode", version: opencode.version, protocol: "stream-json", available: opencode.available, binaryPath: opencode.binaryPath, supportedProviders: ["opencode"] },
      "remote-node": { id: "remote-node", version: "0.1.0", protocol: "remote-ws", available: true, supportedProviders: ["remote-node"] }
    };
  }

  private async discoverDynamicModels(provider: DecryptedProvider): Promise<CatalogModel[]> {
    const cached = this.discoveredCache.get(provider.id);
    if (cached && Date.now() - cached.fetchedAt < 60_000) {
      return cached.models;
    }

    const preset = PROVIDER_PRESETS[provider.kind];
    const discovered: CatalogModel[] = [];

    if (provider.kind === "ollama" && provider.baseUrl) {
      try {
        const origin = provider.baseUrl.replace(/\/v1\/?$/, "").replace(/\/+$/, "");
        const res = await fetch(`${origin}/api/tags`, { signal: AbortSignal.timeout(1500) });
        if (res.ok) {
          const data = (await res.json()) as { models?: Array<{ name?: string }> };
          for (const m of data.models ?? []) {
            if (!m.name) continue;
            discovered.push({
              id: `${provider.id}::${m.name}`,
              label: m.name,
              providerId: provider.id,
              provider: provider.name,
              providerKind: provider.kind,
              kind: "fixed",
              defaultRuntime: "ollama-api",
              trustTier: "local",
              supportsTools: true
            });
          }
        }
      } catch {
        // Ollama may not be running locally right now
      }
    } else if (provider.kind === "custom-gateway" && provider.baseUrl) {
      try {
        const base = provider.baseUrl.replace(/\/+$/, "");
        const url = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
        const headers: Record<string, string> = { accept: "application/json", ...(provider.customHeaders ?? {}) };
        if (provider.apiKey) {
          headers.authorization = `Bearer ${provider.apiKey}`;
          headers["x-api-key"] = provider.apiKey;
        }
        const res = await fetchWithTls(url, {
          headers,
          signal: AbortSignal.timeout(2500),
          caCertPath: provider.caCertPath,
          allowInsecureTls: provider.allowInsecureTls
        });
        if (res.ok) {
          const data = (await res.json()) as { data?: Array<{ id?: string; name?: string }> };
          const claudeCliAvailable = detectCliBinary("claude").available;
          for (const m of (data.data ?? []).slice(0, 60)) {
            if (!m.id) continue;
            discovered.push({
              id: `${provider.id}::${m.id}`,
              label: m.name || m.id,
              providerId: provider.id,
              provider: provider.name,
              providerKind: provider.kind,
              kind: "fixed",
              defaultRuntime:
                claudeCliAvailable && isClaudeCodeGatewayModel(m.id) ? "claude-code" : preset.runtime,
              trustTier: provider.trustTier,
              supportsTools: true
            });
          }
        }
      } catch {
        // custom gateway offline
      }
    }

    this.discoveredCache.set(provider.id, { fetchedAt: Date.now(), models: discovered });
    return discovered;
  }

  async buildCatalogModels(): Promise<CatalogModel[]> {
    const providers = this.listAll().filter((p) => p.enabled);
    const out: CatalogModel[] = [];

    for (const p of providers) {
      const preset = PROVIDER_PRESETS[p.kind];
      const dynamic = await this.discoverDynamicModels(p);
      if (dynamic.length > 0) {
        out.push(...dynamic);
        continue;
      }

      const modelIds = p.defaultModels.length > 0 ? p.defaultModels : preset.models.map((m) => m.id);
      const claudeCliAvailable = p.kind === "custom-gateway" ? detectCliBinary("claude").available : false;
      for (const rawId of modelIds) {
        const meta = preset.models.find((m) => m.id === rawId);
        out.push({
          id: `${p.id}::${rawId}`,
          label: meta?.label ?? rawId,
          providerId: p.id,
          provider: p.name,
          providerKind: p.kind,
          kind: "fixed",
          defaultRuntime:
            claudeCliAvailable && isClaudeCodeGatewayModel(rawId) ? "claude-code" : preset.runtime,
          trustTier: p.trustTier,
          contextTokens: meta?.contextTokens ?? 128000,
          maxOutputTokens: meta?.maxOutputTokens ?? 32768,
          reasoningLevels: meta?.reasoningLevels,
          supportsTools: true
        });
      }
    }

    // If user has not added any provider yet, expose a clean placeholder set backed by detected CLIs or setup prompts
    if (out.length === 0) {
      const claude = detectCliBinary("claude");
      if (claude.available) {
        out.push({
          id: "cli-claude::claude-sonnet-4-5",
          label: "Claude Code CLI (Detected)",
          providerId: "cli-claude",
          provider: "Claude Code CLI",
          providerKind: "claude-code",
          kind: "fixed",
          defaultRuntime: "claude-code",
          trustTier: "trusted",
          contextTokens: 200000,
          supportsTools: true
        });
      }
    }

    return out;
  }

  resolveModelSelection(compositeModelId: string): {
    provider: DecryptedProvider | null;
    upstreamModelId: string;
    runtime: RuntimeId;
    protocol: ProviderProtocol;
    contextTokens?: number;
    maxOutputTokens?: number;
  } {
    const sep = compositeModelId.indexOf("::");
    if (sep > 0) {
      const providerId = compositeModelId.slice(0, sep);
      const upstreamModelId = compositeModelId.slice(sep + 2);
      if (providerId === "cli-claude") {
        return {
          provider: null,
          upstreamModelId,
          runtime: "claude-code",
          protocol: "cli",
          ...lookupPresetModelLimits("claude-code", upstreamModelId)
        };
      }
      const provider = this.getById(providerId);
      if (provider) {
        const limits = lookupPresetModelLimits(provider.kind, upstreamModelId);
        // Route gateway models backed by Claude Code OAuth (e.g. "Claude Code API/*")
        // through the official local Claude Code CLI binary when installed.
        if (
          provider.kind === "custom-gateway" &&
          isClaudeCodeGatewayModel(upstreamModelId) &&
          detectCliBinary("claude").available
        ) {
          return {
            provider,
            upstreamModelId,
            runtime: "claude-code",
            protocol: "cli",
            ...limits
          };
        }
        return {
          provider,
          upstreamModelId,
          runtime: PROVIDER_PRESETS[provider.kind].runtime,
          protocol: provider.protocol,
          ...limits
        };
      }
    }
    const first = this.listAll().find((p) => p.enabled) ?? null;
    if (first) {
      return {
        provider: first,
        upstreamModelId: compositeModelId,
        runtime: PROVIDER_PRESETS[first.kind].runtime,
        protocol: first.protocol,
        ...lookupPresetModelLimits(first.kind, compositeModelId)
      };
    }
    return {
      provider: null,
      upstreamModelId: compositeModelId,
      runtime: "claude-code",
      protocol: "cli"
    };
  }

  async resolveModelByHint(hint: string): Promise<string | null> {
    const raw = hint.trim();
    if (!raw) return null;
    const models = await this.buildCatalogModels();
    if (models.length === 0) return null;

    const q = raw.toLowerCase();
    // 1. Exact composite ID or exact upstream ID
    const exact = models.find((m) => {
      const id = m.id.toLowerCase();
      const sep = id.indexOf("::");
      const upstream = sep >= 0 ? id.slice(sep + 2) : id;
      const tail = upstream.includes("/") ? upstream.slice(upstream.lastIndexOf("/") + 1) : upstream;
      return id === q || upstream === q || tail === q || m.label.toLowerCase() === q;
    });
    if (exact) return exact.id;

    // 2. Fuzzy token match (e.g. "fable", "opus", "opus 5.5", "gpt-6.2", "kimi")
    const tokens = q.split(/[\s/_-]+/).filter(Boolean);
    let best: { id: string; score: number } | null = null;
    for (const m of models) {
      const hay = `${m.id} ${m.label}`.toLowerCase();
      if (!tokens.every((t) => hay.includes(t))) continue;
      let score = 50;
      const sep = m.id.indexOf("::");
      const upstream = (sep >= 0 ? m.id.slice(sep + 2) : m.id).toLowerCase();
      const tail = upstream.includes("/") ? upstream.slice(upstream.lastIndexOf("/") + 1) : upstream;
      if (tail.startsWith(q)) score += 30;
      else if (tail.includes(q)) score += 20;
      // Prefer newer flagship versions when multiple share a family name (e.g. "opus" -> opus-5-5 over opus-5)
      if (/5-5|5\.5|6\.2|6-2|5-2|5\.2|4\.7/.test(tail)) score += 8;
      if (/highspeed|mini|haiku/.test(tail) && !tokens.some((t) => /highspeed|mini|haiku|fast/.test(t))) score -= 3;
      if (!best || score > best.score) best = { id: m.id, score };
    }
    return best?.id ?? null;
  }

  async testConnection(providerId: string): Promise<{ ok: boolean; detail: string; modelCount?: number }> {
    const p = this.getById(providerId);
    if (!p) return { ok: false, detail: "Provider not found." };
    if (p.protocol === "cli") {
      const cli = p.kind === "claude-code" ? "claude" : p.kind === "codex" ? "codex" : "opencode";
      const info = detectCliBinary(cli);
      return {
        ok: info.available,
        detail: info.available ? `Detected ${cli} v${info.version} (${info.binaryPath})` : `${cli} binary not found on PATH.`
      };
    }
    if (p.kind === "ollama") {
      try {
        const origin = p.baseUrl.replace(/\/v1\/?$/, "").replace(/\/+$/, "");
        const res = await fetch(`${origin}/api/tags`, { signal: AbortSignal.timeout(3000) });
        if (!res.ok) return { ok: false, detail: `Ollama HTTP ${res.status}` };
        const data = (await res.json()) as { models?: unknown[] };
        return { ok: true, detail: `Connected to local Ollama (${data.models?.length ?? 0} models)`, modelCount: data.models?.length ?? 0 };
      } catch (err) {
        return { ok: false, detail: err instanceof Error ? err.message : String(err) };
      }
    }
    try {
      const base = p.baseUrl.replace(/\/+$/, "");
      const url = p.protocol === "anthropic" ? `${base}/v1/models` : base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
      const headers: Record<string, string> = { accept: "application/json", ...(p.customHeaders ?? {}) };
      if (p.apiKey) {
        headers.authorization = `Bearer ${p.apiKey}`;
        headers["x-api-key"] = p.apiKey;
      }
      if (p.protocol === "anthropic") headers["anthropic-version"] = "2023-06-01";
      const res = await fetchWithTls(url, {
        headers,
        signal: AbortSignal.timeout(5000),
        caCertPath: p.caCertPath,
        allowInsecureTls: p.allowInsecureTls
      });
      if (res.ok) {
        const body = (await res.json().catch(() => ({}))) as { data?: unknown[] };
        return { ok: true, detail: `Connected (${res.status})`, modelCount: Array.isArray(body.data) ? body.data.length : undefined };
      }
      return { ok: false, detail: `Upstream returned HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }
}
