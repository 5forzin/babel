import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LibraryItemKindSchema,
  PermissionResolutionSchema,
  ProviderUpsertSchema,
  type BootstrapManifest,
  type BrowserActionRequest,
  type EffortLevel,
  type PermissionMode
} from "@babel-harness/contracts";
import { frontendUiPackModule } from "@babel-harness/module-pack-frontend-ui";
import { cyberIntelModule } from "@babel-harness/module-source-cyber-intel";
import { docsAndSinksModule } from "@babel-harness/module-source-docs-git";
import { TurnGuardrailError, assertTurnGuardrailValues, createWorkspaceTools } from "@babel-harness/runtime-adapters";
import { BabelModuleHost } from "@babel-harness/sdk";
import { WebSocketServer, type WebSocket } from "ws";
import { AutomationService } from "./automation-service.js";
import { BrowserBridge } from "./browser-bridge.js";
import {
  CheckpointError,
  CheckpointService,
  type CheckpointStatus,
  type RedoResult,
  type UndoResult
} from "./checkpoint-service.js";
export type { CheckpointStatus, RedoResult, UndoResult };
import { CloudClientService } from "./cloud-client.js";
import { loadDaemonConfig, type DaemonConfig } from "./config.js";
import { LocalSecretVault } from "./crypto-vault.js";
import { openBabelDatabase } from "./db.js";
import { getWorkspaceDiff, inspectWorkspaceGit } from "./git-service.js";
import { LearningService } from "./learning-service.js";
import { LibraryService } from "./library-service.js";
import { McpServer, TurnBridgeRegistry, resolveLoopbackMcpUrl } from "./mcp-server.js";
import { createExternalMcpTools } from "./mcp-tools.js";
import { NodeHubService } from "./node-hub.js";
import { PermissionGateService, type PermissionEvent } from "./permission-gate.js";
import { ProjectService } from "./project-service.js";
import { ProviderRegistry } from "./provider-registry.js";
import {
  SessionBusyError,
  SessionService,
  type MessageRecord,
  type SessionCompaction,
  type SessionRecord,
  type SessionSyncEvent,
  type SwarmWorkerSpec
} from "./session-service.js";
export type { MessageRecord, SessionCompaction, SessionRecord, SessionSyncEvent, SwarmWorkerSpec };
import { TerminalService } from "./terminal-service.js";
import { VoiceService, type PublicVoiceConfig } from "./voice-service.js";
export type { PublicVoiceConfig };
import {
  createAgentWorktree,
  getStructuredWorktreeDiff,
  listAgentWorktrees,
  mergeAgentWorktree,
  pruneAgentWorktrees,
  removeAgentWorktree
} from "./worktree-service.js";

const LOOPBACK_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8"
};

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 24 * 1024 * 1024) throw new Error("Request body too large.");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(JSON.stringify(body));
}

export async function createBabelDaemon(overrides?: Partial<DaemonConfig>) {
  const config = loadDaemonConfig(overrides);
  fs.mkdirSync(config.babelHomeDir, { recursive: true });
  fs.mkdirSync(config.userModulesDir, { recursive: true });

  const db = openBabelDatabase(config.sqlitePath);
  const vault = new LocalSecretVault(config.vaultKeyPath);
  const providers = new ProviderRegistry(db, vault);
  const library = new LibraryService(db);
  const learning = new LearningService(db);
  const browserBridge = new BrowserBridge();
  const terminalService = new TerminalService();
  const nodeHub = new NodeHubService(db, vault, config.defaultWorkspaceDir);
  const projects = new ProjectService(db);
  // Seed initial Projects from existing workspace & sessions on first upgrade (never overwrites manual "Not in Project")
  if (projects.listProjects().length === 0) {
    const profileRow = db.prepare("SELECT default_workspace_dir FROM user_profile WHERE id = 1").get() as
      | { default_workspace_dir?: string }
      | undefined;
    const initialDir = String(profileRow?.default_workspace_dir || config.defaultWorkspaceDir || "").trim();
    if (initialDir) projects.ensureProjectForDir(initialDir);
    const legacySessions = db
      .prepare("SELECT id, workspace_dir FROM sessions WHERE project_id IS NULL AND workspace_dir != ''")
      .all() as Array<{ id: string; workspace_dir: string }>;
    for (const s of legacySessions) {
      const proj = projects.ensureProjectForDir(s.workspace_dir);
      if (proj) db.prepare("UPDATE sessions SET project_id = ? WHERE id = ?").run(proj.id, s.id);
    }
  }
  const cloudClient = new CloudClientService(db, vault, library, learning, nodeHub);

  const moduleHost = new BabelModuleHost({
    stateStore: {
      isEnabled: (moduleId, def) => {
        const row = db.prepare("SELECT enabled FROM modules_state WHERE module_id = ?").get(moduleId) as
          | { enabled: number }
          | undefined;
        return row ? row.enabled === 1 : def;
      },
      getSettings: (moduleId) => {
        const row = db.prepare("SELECT settings_enc FROM modules_state WHERE module_id = ?").get(moduleId) as
          | { settings_enc: string }
          | undefined;
        if (!row?.settings_enc) return {};
        try {
          return JSON.parse(vault.decrypt(row.settings_enc)) as Record<string, string | boolean | number>;
        } catch {
          return {};
        }
      }
    }
  });

  await moduleHost.registerBuiltin(frontendUiPackModule, true);
  await moduleHost.registerBuiltin(cyberIntelModule, true);
  await moduleHost.registerBuiltin(docsAndSinksModule, true);
  await moduleHost.discoverFromDirectory(config.userModulesDir, "user");

  // Never execute untrusted workspace code modules unless explicitly trusted (and never in embedded CLI mode)
  if (!config.embedded && config.trustWorkspaceModules) {
    const workspaceModulesDir = path.join(config.defaultWorkspaceDir, ".babel", "modules");
    await moduleHost.discoverFromDirectory(workspaceModulesDir, "workspace");
  }

  // Seed all enabled SDK Library Packs into SQLite FTS5
  library.seedPacks(moduleHost.getLibraryPacks());

  const eventClients = new Set<WebSocket>();
  const broadcastSyncEvent = (ev: SessionSyncEvent | PermissionEvent) => {
    if (eventClients.size === 0) return;
    const payload = JSON.stringify(ev);
    for (const client of eventClients) {
      if (client.readyState === 1) {
        try {
          client.send(payload);
        } catch {
          /* ignore broken client */
        }
      }
    }
  };

  // A Claude CLI turn reaches Babel's tools through the daemon's own MCP endpoint, so a turn gets a
  // bridge only while the HTTP server listens on an address the local CLI can connect to.
  const turnBridges = new TurnBridgeRegistry({
    resolveEndpointUrl: () => resolveLoopbackMcpUrl(server.address())
  });

  // Permission requests reach the client that streams the turn and, over /ws/events, every other
  // client of the daemon, so any of them can show a request and answer it.
  const permissions = new PermissionGateService({ broadcast: broadcastSyncEvent });

  // Checkpoints of the workspace files of a session, kept in the git repository of the workspace.
  const checkpoints = new CheckpointService(db);
  const voiceService = new VoiceService(db, cloudClient);

  const sessions = new SessionService(
    db,
    providers,
    moduleHost,
    library,
    learning,
    browserBridge,
    terminalService,
    nodeHub,
    projects,
    broadcastSyncEvent,
    turnBridges,
    permissions,
    checkpoints
  );

  const automations = new AutomationService(db, moduleHost, (spec) =>
    sessions.runAutomationHeadless({
      prompt: spec.prompt,
      workspaceDir: spec.workspaceDir || config.defaultWorkspaceDir,
      nodeId: spec.nodeId,
      modelId: spec.modelId,
      effort: spec.effort,
      permissionMode: spec.permissionMode,
      libraryPackIds: spec.libraryPackIds,
      knowledgeSourceIds: spec.knowledgeSourceIds
    })
  );
  if (!config.embedded) {
    automations.startScheduler();
  }

  const getProfile = () => {
    const row = db.prepare("SELECT * FROM user_profile WHERE id = 1").get() as Record<string, unknown>;
    return {
      name: String(row?.name || "Developer"),
      workspaceName: String(row?.workspace_name || "Babel"),
      defaultWorkspaceDir: String(row?.default_workspace_dir || config.defaultWorkspaceDir),
      defaultModelId: String(row?.default_model_id || ""),
      permissionMode: String(row?.permission_mode || "ask") as PermissionMode,
      theme: String(row?.theme || "dark") as "dark" | "light",
      onboarded: Number(row?.onboarded || 0) === 1
    };
  };

  const buildManifest = async (): Promise<BootstrapManifest> => {
    const pubProviders = providers.listPublic();
    const models = await providers.buildCatalogModels();
    return {
      schemaVersion: 2,
      appName: "Babel",
      generatedAt: new Date().toISOString(),
      minAppVersion: config.appVersion,
      endpoints: {
        apiUrl: `http://${config.bindHost}:${config.port}`,
        wsUrl: `ws://${config.bindHost}:${config.port}`,
        mcpUrl: `http://${config.bindHost}:${config.port}/mcp`
      },
      providers: pubProviders,
      providerSummary: {
        configuredCount: pubProviders.length,
        enabledCount: pubProviders.filter((p) => p.enabled).length,
        modelCount: models.length
      },
      runtimes: providers.detectRuntimes(),
      models,
      modules: moduleHost.listSummaries(),
      nodes: nodeHub.listNodes(),
      features: {
        browserPane: true,
        terminalPane: true,
        livingLibrary: true,
        remoteNodes: true,
        automations: true,
        moduleSdk: true,
        // Turns accept outputSchema, maxBudgetUsd and maxBudgetTokens. Clients check this flag so a
        // guardrail is never sent to a daemon that would ignore it.
        turnGuardrails: true,
        // Turns accept interactivePermissions, and permission requests are answered over
        // /api/sessions/:id/permissions.
        interactivePermissions: true,
        // POST /api/sessions/:id/compact replaces the replayed history of a session by a summary.
        sessionCompaction: true,
        // GET /api/sessions/:id/checkpoints, POST .../undo and POST .../redo revert and reapply the
        // file changes of a turn.
        workspaceCheckpoints: true
      }
    };
  };

  // Clients outside a browser (CLI, SDK, Electron main process) send no Origin header. A browser
  // request must come from a loopback page; opaque origins ("null": file://, data:, sandboxed
  // frames) are rejected.
  const isAllowedOrigin = (origin: string | undefined): boolean => {
    if (origin === undefined) return true;
    return LOOPBACK_ORIGIN.test(origin);
  };

  const expectedToken = Buffer.from(config.authToken, "utf8");
  const tokenMatches = (candidate: string | undefined): boolean => {
    if (!candidate || expectedToken.length === 0) return false;
    const provided = Buffer.from(candidate, "utf8");
    return provided.length === expectedToken.length && crypto.timingSafeEqual(provided, expectedToken);
  };

  const isAuthorized = (req: IncomingMessage, url: URL, allowQueryToken = false): boolean => {
    if (!isAllowedOrigin(req.headers.origin)) return false;
    if (tokenMatches(req.headers.authorization?.replace(/^Bearer\s+/i, "").trim())) return true;
    return allowQueryToken && tokenMatches(url.searchParams.get("token")?.trim());
  };

  const requiresAuth = (pathname: string): boolean =>
    pathname.startsWith("/api/") || pathname === "/mcp" || pathname.startsWith("/mcp/");

  const mcpServer = new McpServer({
    serverInfo: { name: "babel", title: "Babel", version: config.appVersion },
    daemonToken: config.authToken,
    daemonTools: createExternalMcpTools({
      sessions,
      providers,
      nodeHub,
      maxPermissionMode: config.mcpMaxPermissionMode,
      getDefaults: (workspaceDir) => {
        const profile = getProfile();
        const dir = workspaceDir ?? profile.defaultWorkspaceDir;
        return {
          workspaceDir: profile.defaultWorkspaceDir,
          // A project's own default model wins over the profile's for work inside that project.
          modelId: projects.findByDir(dir)?.defaultModelId || profile.defaultModelId
        };
      }
    }),
    bridges: turnBridges,
    isAllowedOrigin
  });

  const attachSse = (res: ServerResponse) => {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive"
    });
    const ctrl = new AbortController();
    const emit = (ev: unknown) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    };
    const ping = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n");
    }, 15_000);
    const onClose = () => {
      if (!res.writableEnded) ctrl.abort();
    };
    res.on("close", onClose);
    const finish = () => {
      clearInterval(ping);
      res.removeListener("close", onClose);
      if (!res.writableEnded) res.end();
    };
    return { emit, signal: ctrl.signal, finish };
  };

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin)) {
      return sendJson(res, 403, { error: "Forbidden cross-origin request." });
    }
    if (origin !== undefined) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("access-control-allow-methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS");
      res.setHeader("access-control-allow-headers", "content-type, authorization, mcp-protocol-version, mcp-session-id");
      res.setHeader("access-control-expose-headers", "mcp-session-id");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${config.bindHost}:${config.port}`);
    const pathname = url.pathname;

    try {
      if (pathname === "/health" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, app: "babel-daemon", version: config.appVersion, pid: process.pid });
      }

      // The MCP endpoint authenticates its own requests: besides the daemon token it accepts the
      // token of a running Claude CLI turn, which opens nothing else on this server.
      if (pathname === "/mcp") {
        return await mcpServer.handle(req, res);
      }

      if (requiresAuth(pathname) && !isAuthorized(req, url, false)) {
        return sendJson(res, 401, { error: "Unauthorized daemon token." });
      }

      // Bootstrap & Profile
      if (pathname === "/api/bootstrap" && req.method === "GET") {
        return sendJson(res, 200, {
          manifest: await buildManifest(),
          profile: getProfile(),
          cloud: cloudClient.getStatus(),
          browserState: browserBridge.getState(),
          voice: voiceService.getPublicConfig()
        });
      }

      // Voice Dictation & Live Voice Preferences (included with Babel Plus & Pro)
      if (pathname === "/api/voice/config" && req.method === "GET") {
        return sendJson(res, 200, { voice: voiceService.getPublicConfig() });
      }
      if (pathname === "/api/voice/config" && req.method === "PATCH") {
        const body = await readJsonBody(req);
        const voice = voiceService.updateConfig({
          dictationModel: typeof body.dictationModel === "string" ? body.dictationModel : undefined,
          liveModel: typeof body.liveModel === "string" ? body.liveModel : undefined,
          liveVoice: typeof body.liveVoice === "string" ? body.liveVoice : undefined,
          dictationClean: typeof body.dictationClean === "boolean" ? body.dictationClean : undefined
        });
        return sendJson(res, 200, { voice });
      }
      if (pathname === "/api/audio/transcribe" && req.method === "POST") {
        const body = await readJsonBody(req);
        const result = await voiceService.transcribeAudio({
          audioBase64: typeof body.audioBase64 === "string" ? body.audioBase64 : "",
          mimeType: typeof body.mimeType === "string" ? body.mimeType : "audio/webm",
          model: typeof body.model === "string" ? body.model : undefined,
          clean: typeof body.clean === "boolean" ? body.clean : undefined
        });
        return sendJson(res, 200, result);
      }

      // Babel Cloud Account, Plans, Registry, Sync & Managed Relay
      if (pathname === "/api/cloud/status" && req.method === "GET") {
        const status = await cloudClient.refreshAccount();
        return sendJson(res, 200, { cloud: status });
      }
      if (pathname === "/api/cloud/hub-url" && req.method === "PATCH") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { cloud: cloudClient.setHubUrl(String(body.hubUrl || "")) });
      }
      if (pathname === "/api/cloud/register" && req.method === "POST") {
        const body = await readJsonBody(req);
        const cloud = await cloudClient.register(String(body.email || ""), String(body.password || ""), String(body.name || ""));
        return sendJson(res, 201, { cloud });
      }
      if (pathname === "/api/cloud/login" && req.method === "POST") {
        const body = await readJsonBody(req);
        const cloud = await cloudClient.login(String(body.email || ""), String(body.password || ""));
        return sendJson(res, 200, { cloud });
      }
      if (pathname === "/api/cloud/logout" && req.method === "POST") {
        return sendJson(res, 200, { cloud: cloudClient.logout() });
      }
      if (pathname === "/api/cloud/redeem" && req.method === "POST") {
        const body = await readJsonBody(req);
        const cloud = await cloudClient.redeemInvite(String(body.code || ""));
        return sendJson(res, 200, { cloud });
      }
      if (pathname === "/api/cloud/checkout" && req.method === "POST") {
        const body = await readJsonBody(req);
        const plan = body.plan === "pro" ? "pro" : "plus";
        return sendJson(res, 200, await cloudClient.createCheckout(plan));
      }
      if (pathname === "/api/cloud/registry" && req.method === "GET") {
        const q = url.searchParams.get("q") || "";
        return sendJson(res, 200, await cloudClient.searchRegistry(q));
      }
      if (pathname === "/api/cloud/registry/install" && req.method === "POST") {
        const body = await readJsonBody(req);
        const item = await cloudClient.installRegistryItem(String(body.id || ""));
        return sendJson(res, 200, { item });
      }
      if (pathname === "/api/cloud/registry/publish" && req.method === "POST") {
        const body = await readJsonBody(req);
        const plan = body.requiredPlan === "plus" || body.requiredPlan === "pro" ? body.requiredPlan : "free";
        const item = await cloudClient.publishLocalItem(String(body.libraryItemId || ""), plan);
        return sendJson(res, 201, { item });
      }
      if (pathname === "/api/cloud/sync" && req.method === "POST") {
        const result = await cloudClient.syncNow();
        return sendJson(res, 200, { ...result, cloud: cloudClient.getStatus() });
      }
      if (pathname === "/api/cloud/relay/create" && req.method === "POST") {
        const body = await readJsonBody(req);
        const result = await cloudClient.createManagedRelayNode(
          String(body.name || "Remote Machine"),
          typeof body.defaultWorkspace === "string" ? body.defaultWorkspace : undefined
        );
        return sendJson(res, 201, { ...result, nodes: nodeHub.listNodes() });
      }

      if (pathname === "/api/profile" && (req.method === "GET" || req.method === "PATCH")) {
        if (req.method === "GET") return sendJson(res, 200, { profile: getProfile() });
        const body = await readJsonBody(req);
        const cur = getProfile();
        db.prepare(`
          UPDATE user_profile
          SET name = ?, workspace_name = ?, default_workspace_dir = ?, default_model_id = ?,
              permission_mode = ?, theme = ?, onboarded = ?, updated_at = ?
          WHERE id = 1
        `).run(
          typeof body.name === "string" ? body.name.trim() || cur.name : cur.name,
          typeof body.workspaceName === "string" ? body.workspaceName.trim() || cur.workspaceName : cur.workspaceName,
          typeof body.defaultWorkspaceDir === "string" ? body.defaultWorkspaceDir : cur.defaultWorkspaceDir,
          typeof body.defaultModelId === "string" ? body.defaultModelId : cur.defaultModelId,
          typeof body.permissionMode === "string" ? body.permissionMode : cur.permissionMode,
          body.theme === "light" || body.theme === "dark" ? body.theme : cur.theme,
          typeof body.onboarded === "boolean" ? (body.onboarded ? 1 : 0) : cur.onboarded ? 1 : 0,
          new Date().toISOString()
        );
        return sendJson(res, 200, { profile: getProfile() });
      }

      // BYOK Providers
      if (pathname === "/api/providers" && req.method === "GET") {
        return sendJson(res, 200, { providers: providers.listPublic() });
      }
      if (pathname === "/api/providers" && req.method === "POST") {
        const body = await readJsonBody(req);
        const parsed = ProviderUpsertSchema.parse(body);
        const saved = providers.upsert(parsed);
        return sendJson(res, 201, { provider: saved, manifest: await buildManifest() });
      }
      const provTestMatch = pathname.match(/^\/api\/providers\/([^/]+)\/test$/);
      if (provTestMatch && req.method === "POST") {
        const result = await providers.testConnection(decodeURIComponent(provTestMatch[1]));
        return sendJson(res, 200, result);
      }
      const provIdMatch = pathname.match(/^\/api\/providers\/([^/]+)$/);
      if (provIdMatch && req.method === "DELETE") {
        const ok = providers.delete(decodeURIComponent(provIdMatch[1]));
        return sendJson(res, ok ? 200 : 404, { ok, manifest: await buildManifest() });
      }

      // Modules (@babel-harness/sdk)
      if (pathname === "/api/modules" && req.method === "GET") {
        return sendJson(res, 200, {
          modules: moduleHost.listSummaries(),
          userModulesDir: config.userModulesDir,
          knowledgeSources: moduleHost.getKnowledgeSources().map((s) => ({
            id: s.id,
            moduleId: s.moduleId,
            name: s.name,
            description: s.description,
            domain: s.domain
          })),
          sinks: moduleHost.getAutomationSinks().map((s) => ({
            id: s.id,
            moduleId: s.moduleId,
            name: s.name,
            description: s.description
          }))
        });
      }
      if (pathname === "/api/modules/reload" && req.method === "POST") {
        await moduleHost.discoverFromDirectory(config.userModulesDir, "user");
        library.seedPacks(moduleHost.getLibraryPacks());
        return sendJson(res, 200, { modules: moduleHost.listSummaries() });
      }
      const modMatch = pathname.match(/^\/api\/modules\/([^/]+)$/);
      if (modMatch && req.method === "PATCH") {
        const moduleId = decodeURIComponent(modMatch[1]);
        const body = await readJsonBody(req);
        const existingRow = db.prepare("SELECT * FROM modules_state WHERE module_id = ?").get(moduleId) as
          | { enabled: number; settings_enc: string }
          | undefined;
        let currentSettings: Record<string, string | boolean | number> = {};
        if (existingRow?.settings_enc) {
          try {
            currentSettings = JSON.parse(vault.decrypt(existingRow.settings_enc)) as Record<string, string | boolean | number>;
          } catch {
            currentSettings = {};
          }
        }
        if (body.settings && typeof body.settings === "object") {
          for (const [k, v] of Object.entries(body.settings as Record<string, unknown>)) {
            if (v === "••••••••") continue; // keep existing secret untouched
            if (typeof v === "string" || typeof v === "boolean" || typeof v === "number") {
              currentSettings[k] = v;
            }
          }
        }
        const nextEnabled =
          typeof body.enabled === "boolean" ? body.enabled : existingRow ? existingRow.enabled === 1 : true;
        db.prepare(`
          INSERT INTO modules_state (module_id, enabled, settings_enc, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(module_id) DO UPDATE SET
            enabled = excluded.enabled,
            settings_enc = excluded.settings_enc,
            updated_at = excluded.updated_at
        `).run(moduleId, nextEnabled ? 1 : 0, vault.encrypt(JSON.stringify(currentSettings)), new Date().toISOString());

        const summary = await moduleHost.setEnabled(moduleId, nextEnabled);
        if (nextEnabled) library.seedPacks(moduleHost.getLibraryPacks());
        return sendJson(res, summary ? 200 : 404, { module: summary, modules: moduleHost.listSummaries() });
      }

      // Living Library (SQLite FTS5)
      if (pathname === "/api/library" && req.method === "GET") {
        const q = url.searchParams.get("q")?.trim() || "";
        const packId = url.searchParams.get("packId")?.trim() || undefined;
        const rawKind = url.searchParams.get("kind")?.trim() || undefined;
        const parsedKind = rawKind ? LibraryItemKindSchema.safeParse(rawKind) : null;
        const kind = parsedKind?.success ? parsedKind.data : undefined;
        const items = q ? library.search(q, { packId, kind, limit: 25 }) : library.list({ packId, kind });
        return sendJson(res, 200, { items });
      }
      if (pathname === "/api/library" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (typeof body.title !== "string" || typeof body.code !== "string") {
          return sendJson(res, 400, { error: "title and code are required." });
        }
        const item = library.upsert({
          id: typeof body.id === "string" ? body.id : undefined,
          packId: typeof body.packId === "string" ? body.packId : "user-library",
          title: body.title,
          description: typeof body.description === "string" ? body.description : "",
          kind: (body.kind as "component" | "snippet" | "template" | "prompt" | "reference") ?? "component",
          language: typeof body.language === "string" ? body.language : "tsx",
          framework: typeof body.framework === "string" ? body.framework : "react",
          tags: Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === "string") : [],
          code: body.code,
          usageNotes: typeof body.usageNotes === "string" ? body.usageNotes : "",
          dependencies: Array.isArray(body.dependencies)
            ? body.dependencies.filter((d): d is string => typeof d === "string")
            : [],
          enabled: typeof body.enabled === "boolean" ? body.enabled : true
        });
        return sendJson(res, 201, { item });
      }
      if (pathname === "/api/library/import-folder" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (typeof body.folderPath !== "string" || !body.folderPath.trim()) {
          return sendJson(res, 400, { error: "folderPath is required." });
        }
        const resImport = library.importFolder(body.folderPath, {
          packId: typeof body.packId === "string" ? body.packId : undefined,
          framework: typeof body.framework === "string" ? body.framework : undefined,
          tags: Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === "string") : undefined
        });
        return sendJson(res, 200, resImport);
      }
      const libMatch = pathname.match(/^\/api\/library\/([^/]+)$/);
      if (libMatch && req.method === "DELETE") {
        return sendJson(res, 200, { ok: library.delete(decodeURIComponent(libMatch[1])) });
      }
      if (libMatch && req.method === "PATCH") {
        const id = decodeURIComponent(libMatch[1]);
        const cur = library.getById(id);
        if (!cur) return sendJson(res, 404, { error: "Library item not found." });
        const body = await readJsonBody(req);
        const updated = library.upsert({
          ...cur,
          title: typeof body.title === "string" ? body.title : cur.title,
          description: typeof body.description === "string" ? body.description : cur.description,
          code: typeof body.code === "string" ? body.code : cur.code,
          tags: Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === "string") : cur.tags,
          usageNotes: typeof body.usageNotes === "string" ? body.usageNotes : cur.usageNotes,
          enabled: typeof body.enabled === "boolean" ? body.enabled : cur.enabled
        });
        return sendJson(res, 200, { item: updated });
      }

      // Playbooks & Tool Learning
      if (pathname === "/api/playbooks" && req.method === "GET") {
        return sendJson(res, 200, { playbooks: learning.listPlaybooks(), toolNotes: learning.listToolNotes() });
      }
      if (pathname === "/api/playbooks" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (typeof body.title !== "string" || typeof body.rule !== "string") {
          return sendJson(res, 400, { error: "title and rule are required." });
        }
        const playbook = learning.upsertPlaybook({
          id: typeof body.id === "string" ? body.id : undefined,
          title: body.title,
          rule: body.rule,
          scope: body.scope === "workspace" || body.scope === "domain" ? body.scope : "global",
          scopeTarget: typeof body.scopeTarget === "string" ? body.scopeTarget : null,
          domain: typeof body.domain === "string" ? body.domain : null,
          enabled: typeof body.enabled === "boolean" ? body.enabled : true,
          sourceMessageId: typeof body.sourceMessageId === "string" ? body.sourceMessageId : null
        });
        return sendJson(res, 201, { playbook });
      }
      const pbMatch = pathname.match(/^\/api\/playbooks\/([^/]+)$/);
      if (pbMatch && req.method === "DELETE") {
        return sendJson(res, 200, { ok: learning.deletePlaybook(decodeURIComponent(pbMatch[1])) });
      }
      if (pbMatch && req.method === "PATCH") {
        const id = decodeURIComponent(pbMatch[1]);
        const cur = learning.listPlaybooks().find((p) => p.id === id);
        if (!cur) return sendJson(res, 404, { error: "Playbook not found." });
        const body = await readJsonBody(req);
        const playbook = learning.upsertPlaybook({
          ...cur,
          title: typeof body.title === "string" ? body.title : cur.title,
          rule: typeof body.rule === "string" ? body.rule : cur.rule,
          enabled: typeof body.enabled === "boolean" ? body.enabled : cur.enabled
        });
        return sendJson(res, 200, { playbook });
      }

      if (pathname === "/api/tool-notes" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (typeof body.toolName !== "string" || typeof body.note !== "string") {
          return sendJson(res, 400, { error: "toolName and note are required." });
        }
        const note = learning.upsertToolNote({
          toolName: body.toolName,
          note: body.note,
          exampleInput: typeof body.exampleInput === "string" ? body.exampleInput : null
        });
        return sendJson(res, 201, { toolNote: note });
      }
      const tnMatch = pathname.match(/^\/api\/tool-notes\/([^/]+)$/);
      if (tnMatch && req.method === "DELETE") {
        return sendJson(res, 200, { ok: learning.deleteToolNote(decodeURIComponent(tnMatch[1])) });
      }

      // Direct Knowledge Research endpoint
      if (pathname === "/api/research" && req.method === "POST") {
        const body = await readJsonBody(req);
        const query = typeof body.query === "string" ? body.query : "";
        const sourceIds = Array.isArray(body.sources)
          ? body.sources.filter((s): s is string => typeof s === "string")
          : undefined;
        const results = await sessions.researchAcrossSources(query, sourceIds, 8);
        return sendJson(res, 200, { results });
      }

      // Babel Nodes (Remote Machines)
      if (pathname === "/api/nodes" && req.method === "GET") {
        return sendJson(res, 200, { nodes: nodeHub.listNodes() });
      }
      if (pathname === "/api/nodes/pair-code" && req.method === "POST") {
        const body = await readJsonBody(req);
        const node = nodeHub.pairFromCode(String(body.pairingLink || ""));
        return sendJson(res, 201, { node, nodes: nodeHub.listNodes() });
      }
      if (pathname === "/api/nodes" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (typeof body.name !== "string" || typeof body.endpoint !== "string") {
          return sendJson(res, 400, { error: "name and endpoint are required." });
        }
        const node = nodeHub.registerNode({
          id: typeof body.id === "string" ? body.id : undefined,
          name: body.name,
          endpoint: body.endpoint,
          transport: (body.transport as "ws" | "wss" | "ssh-tunnel" | "tailscale" | "relay") ?? "ws",
          sshTarget: typeof body.sshTarget === "string" ? body.sshTarget : null,
          authToken: typeof body.authToken === "string" ? body.authToken : "",
          defaultWorkspace: typeof body.defaultWorkspace === "string" ? body.defaultWorkspace : null
        });
        return sendJson(res, 201, { node, nodes: nodeHub.listNodes() });
      }
      const nodeConnMatch = pathname.match(/^\/api\/nodes\/([^/]+)\/connect$/);
      if (nodeConnMatch && req.method === "POST") {
        const node = await nodeHub.connectNode(decodeURIComponent(nodeConnMatch[1]));
        return sendJson(res, 200, { node, nodes: nodeHub.listNodes() });
      }
      const nodeSpawnMatch = pathname.match(/^\/api\/nodes\/([^/]+)\/spawn$/);
      if (nodeSpawnMatch && req.method === "POST") {
        const body = await readJsonBody(req);
        const result = await nodeHub.spawnRemoteTask({
          nodeId: decodeURIComponent(nodeSpawnMatch[1]),
          command: typeof body.command === "string" ? body.command : undefined,
          prompt: typeof body.prompt === "string" ? body.prompt : undefined,
          workspaceDir: typeof body.workspaceDir === "string" ? body.workspaceDir : undefined
        });
        return sendJson(res, 200, result);
      }
      const nodeIdMatch = pathname.match(/^\/api\/nodes\/([^/]+)$/);
      if (nodeIdMatch && req.method === "DELETE") {
        const ok = nodeHub.deleteNode(decodeURIComponent(nodeIdMatch[1]));
        return sendJson(res, ok ? 200 : 404, { ok, nodes: nodeHub.listNodes() });
      }

      // Automations
      if (pathname === "/api/automations" && req.method === "GET") {
        return sendJson(res, 200, { automations: automations.list(), runs: automations.listRuns() });
      }
      if (pathname === "/api/automations" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (typeof body.name !== "string" || typeof body.prompt !== "string" || typeof body.modelId !== "string") {
          return sendJson(res, 400, { error: "name, prompt, and modelId are required." });
        }
        const auto = automations.upsert({
          id: typeof body.id === "string" ? body.id : undefined,
          name: body.name,
          description: typeof body.description === "string" ? body.description : "",
          enabled: typeof body.enabled === "boolean" ? body.enabled : true,
          triggerKind: (body.triggerKind as "manual" | "interval" | "cron" | "file-watch" | "git-event" | "webhook") ?? "manual",
          triggerConfig: (body.triggerConfig as Record<string, unknown>) ?? {},
          prompt: body.prompt,
          workspaceDir: typeof body.workspaceDir === "string" ? body.workspaceDir : config.defaultWorkspaceDir,
          nodeId: typeof body.nodeId === "string" ? body.nodeId : "local",
          modelId: body.modelId,
          effort: (body.effort as EffortLevel) ?? "medium",
          permissionMode: (body.permissionMode as PermissionMode) ?? "ask",
          libraryPackIds: Array.isArray(body.libraryPackIds) ? (body.libraryPackIds as string[]) : [],
          knowledgeSourceIds: Array.isArray(body.knowledgeSourceIds) ? (body.knowledgeSourceIds as string[]) : [],
          sinkIds: Array.isArray(body.sinkIds) ? (body.sinkIds as string[]) : []
        });
        return sendJson(res, 201, { automation: auto, automations: automations.list() });
      }
      const autoRunMatch = pathname.match(/^\/api\/automations\/([^/]+)\/run$/);
      if (autoRunMatch && req.method === "POST") {
        const run = await automations.runNow(decodeURIComponent(autoRunMatch[1]), "manual");
        return sendJson(res, 200, { run, automations: automations.list(), runs: automations.listRuns() });
      }
      const hookMatch = pathname.match(/^\/api\/hooks\/([^/]+)$/);
      if (hookMatch && req.method === "POST") {
        const run = await automations.runNow(decodeURIComponent(hookMatch[1]), "webhook");
        return sendJson(res, 200, { run });
      }
      const autoIdMatch = pathname.match(/^\/api\/automations\/([^/]+)$/);
      if (autoIdMatch && req.method === "PATCH") {
        const cur = automations.getById(decodeURIComponent(autoIdMatch[1]));
        if (!cur) return sendJson(res, 404, { error: "Automation not found." });
        const body = await readJsonBody(req);
        const updated = automations.upsert({
          ...cur,
          enabled: typeof body.enabled === "boolean" ? body.enabled : cur.enabled,
          name: typeof body.name === "string" ? body.name : cur.name,
          prompt: typeof body.prompt === "string" ? body.prompt : cur.prompt
        });
        return sendJson(res, 200, { automation: updated, automations: automations.list() });
      }
      if (autoIdMatch && req.method === "DELETE") {
        const ok = automations.delete(decodeURIComponent(autoIdMatch[1]));
        return sendJson(res, ok ? 200 : 404, { ok, automations: automations.list() });
      }

      // Embedded Browser direct RPC proxy
      if (pathname === "/api/browser/action" && req.method === "POST") {
        const body = (await readJsonBody(req)) as unknown as BrowserActionRequest;
        const result = await browserBridge.execute(body);
        return sendJson(res, 200, result);
      }

      // Workspace & Diff
      if (pathname === "/api/workspace" && req.method === "GET") {
        const dir = url.searchParams.get("dir")?.trim() || config.defaultWorkspaceDir;
        return sendJson(res, 200, { git: inspectWorkspaceGit(dir) });
      }
      if (pathname === "/api/diff" && req.method === "GET") {
        const dir = url.searchParams.get("dir")?.trim() || config.defaultWorkspaceDir;
        const file = url.searchParams.get("file")?.trim() || undefined;
        return sendJson(res, 200, { diff: getWorkspaceDiff(dir, file) });
      }

      // Projects (Workspace-scoped configuration, rules, and conversation grouping)
      if (pathname === "/api/projects" && req.method === "GET") {
        const profile = getProfile();
        if (projects.listProjects().length === 0 && profile.defaultWorkspaceDir) {
          projects.ensureProjectForDir(profile.defaultWorkspaceDir, "local");
        }
        return sendJson(res, 200, { projects: projects.listProjects() });
      }
      if (pathname === "/api/projects" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (typeof body.rootDir !== "string" || !body.rootDir.trim()) {
          return sendJson(res, 400, { error: "rootDir is required." });
        }
        const project = projects.upsertProject({
          id: typeof body.id === "string" ? body.id : undefined,
          name: typeof body.name === "string" && body.name.trim()
            ? body.name.trim()
            : body.rootDir.trim().split(/[/\\]/).filter(Boolean).pop() || "Project",
          rootDir: body.rootDir.trim(),
          nodeId: typeof body.nodeId === "string" ? body.nodeId : "local",
          defaultModelId: typeof body.defaultModelId === "string" ? body.defaultModelId || null : undefined,
          defaultPermissionMode:
            typeof body.defaultPermissionMode === "string"
              ? (body.defaultPermissionMode as PermissionMode)
              : body.defaultPermissionMode === null
                ? null
                : undefined,
          instructions: typeof body.instructions === "string" ? body.instructions : undefined,
          libraryPackIds: Array.isArray(body.libraryPackIds)
            ? body.libraryPackIds.filter((x): x is string => typeof x === "string")
            : undefined,
          color: typeof body.color === "string" ? body.color : undefined
        });
        return sendJson(res, 201, { project, projects: projects.listProjects() });
      }
      const projIdMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (projIdMatch && req.method === "PATCH") {
        const pid = decodeURIComponent(projIdMatch[1]);
        const cur = projects.getProject(pid);
        if (!cur) return sendJson(res, 404, { error: "Project not found." });
        const body = await readJsonBody(req);
        const project = projects.upsertProject({
          id: cur.id,
          name: typeof body.name === "string" ? body.name : cur.name,
          rootDir: typeof body.rootDir === "string" ? body.rootDir : cur.rootDir,
          nodeId: typeof body.nodeId === "string" ? body.nodeId : cur.nodeId,
          defaultModelId:
            body.defaultModelId === null
              ? null
              : typeof body.defaultModelId === "string"
                ? body.defaultModelId || null
                : cur.defaultModelId,
          defaultPermissionMode:
            body.defaultPermissionMode === null
              ? null
              : typeof body.defaultPermissionMode === "string"
                ? (body.defaultPermissionMode as PermissionMode)
                : cur.defaultPermissionMode,
          instructions: typeof body.instructions === "string" ? body.instructions : cur.instructions,
          libraryPackIds: Array.isArray(body.libraryPackIds)
            ? body.libraryPackIds.filter((x): x is string => typeof x === "string")
            : cur.libraryPackIds,
          color: body.color === null ? null : typeof body.color === "string" ? body.color : cur.color
        });
        return sendJson(res, 200, { project, projects: projects.listProjects() });
      }
      if (projIdMatch && req.method === "DELETE") {
        const ok = projects.deleteProject(decodeURIComponent(projIdMatch[1]));
        return sendJson(res, ok ? 200 : 404, { ok, projects: projects.listProjects() });
      }

      // Sessions & Streaming Turns
      if (pathname === "/api/sessions" && req.method === "GET") {
        return sendJson(res, 200, { sessions: sessions.listSessions() });
      }
      if (pathname === "/api/models/resolve" && req.method === "POST") {
        const body = await readJsonBody(req);
        const modelId = await providers.resolveModelByHint(String(body.hint || body.model || ""));
        return sendJson(res, 200, { modelId });
      }
      if (pathname === "/api/doctor" && req.method === "GET") {
        const dir = url.searchParams.get("dir") || config.defaultWorkspaceDir;
        const pubProviders = providers.listPublic();
        const providerChecks = await Promise.all(
          pubProviders.map(async (p) => ({
            id: p.id,
            name: p.name,
            kind: p.kind,
            enabled: p.enabled,
            ...(p.enabled ? await providers.testConnection(p.id) : { ok: true, detail: "disabled" })
          }))
        );
        const worktrees = listAgentWorktrees(dir).filter((w) => w.isBabelManaged);
        return sendJson(res, 200, {
          nodeVersion: process.version,
          pid: process.pid,
          embedded: Boolean(config.embedded),
          authEnabled: Boolean(config.authToken),
          runtimes: providers.detectRuntimes(),
          providers: providerChecks,
          worktrees,
          activeSessionIds: sessions.getActiveSessionIds()
        });
      }
      if (pathname === "/api/worktrees" && req.method === "GET") {
        const dir = url.searchParams.get("dir") || config.defaultWorkspaceDir;
        return sendJson(res, 200, { worktrees: listAgentWorktrees(dir) });
      }
      if (pathname === "/api/worktrees/diff" && req.method === "GET") {
        const dir = url.searchParams.get("dir") || config.defaultWorkspaceDir;
        const baseSha = url.searchParams.get("baseSha") || null;
        return sendJson(res, 200, {
          structured: getStructuredWorktreeDiff(dir, baseSha),
          diff: getWorkspaceDiff(dir)
        });
      }
      if (pathname === "/api/worktrees/merge" && req.method === "POST") {
        const body = await readJsonBody(req);
        const dir = typeof body.dir === "string" && body.dir.trim() ? body.dir.trim() : config.defaultWorkspaceDir;
        const branch = String(body.branch ?? "").trim();
        if (!branch) return sendJson(res, 400, { error: "branch is required." });
        const result = mergeAgentWorktree(dir, branch);
        return sendJson(res, result.ok ? 200 : 400, result);
      }
      if (pathname === "/api/worktrees/prune" && req.method === "POST") {
        const body = await readJsonBody(req);
        const dir = typeof body.dir === "string" && body.dir.trim() ? body.dir.trim() : config.defaultWorkspaceDir;
        return sendJson(res, 200, pruneAgentWorktrees(dir));
      }
      if (pathname === "/api/worktrees" && req.method === "DELETE") {
        const dir = url.searchParams.get("dir") || config.defaultWorkspaceDir;
        const target = url.searchParams.get("target") || "";
        const branch = url.searchParams.get("branch") || null;
        if (!target) return sendJson(res, 400, { error: "target worktree path is required." });
        removeAgentWorktree(dir, target, branch);
        return sendJson(res, 200, { ok: true });
      }
      if (pathname === "/api/agents/swarm" && req.method === "POST") {
        const body = await readJsonBody(req);
        const sse = attachSse(res);
        try {
          const workers = Array.isArray(body.workers) ? (body.workers as SwarmWorkerSpec[]) : [];
          await sessions.runSwarm({
            goal: String(body.goal ?? ""),
            workspaceDir: typeof body.workspaceDir === "string" && body.workspaceDir.trim()
              ? body.workspaceDir.trim()
              : config.defaultWorkspaceDir,
            coordinatorModel: typeof body.coordinatorModel === "string" ? body.coordinatorModel : undefined,
            workers,
            synthesize: body.synthesize !== false,
            staged: body.staged === true,
            effort: typeof body.effort === "string" ? (body.effort as EffortLevel) : "high",
            permissionMode: typeof body.permissionMode === "string" ? (body.permissionMode as PermissionMode) : "auto",
            timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
            maxToolRounds: typeof body.maxToolRounds === "number" ? body.maxToolRounds : undefined,
            signal: sse.signal,
            onEvent: sse.emit
          });
        } catch (err) {
          sse.emit({
            type: "error",
            code: "swarm_error",
            message: err instanceof Error ? err.message : String(err),
            recoverable: true
          });
        } finally {
          sse.finish();
        }
        return;
      }
      if (pathname === "/api/sessions/active" && req.method === "GET") {
        return sendJson(res, 200, { activeSessionIds: sessions.getActiveSessionIds() });
      }
      if (pathname === "/api/sessions" && req.method === "POST") {
        const body = await readJsonBody(req);
        const rawWorkspace = typeof body.workspaceDir === "string" && body.workspaceDir.trim()
          ? body.workspaceDir.trim()
          : config.defaultWorkspaceDir;
        let effectiveDir = rawWorkspace;
        let worktreeMeta: { created: boolean; worktreeDir: string; branch: string | null; baseSha: string | null } | null = null;
        if (body.worktree === true && (!body.nodeId || body.nodeId === "local")) {
          try {
            const wt = createAgentWorktree(rawWorkspace, typeof body.title === "string" ? body.title : "cli", {
              strict: body.worktreeOptional !== true
            });
            effectiveDir = wt.worktreeDir;
            worktreeMeta = { created: wt.created, worktreeDir: wt.worktreeDir, branch: wt.branch, baseSha: wt.baseSha };
          } catch (err) {
            return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
          }
        }
        const session = sessions.createSession({
          title: typeof body.title === "string" ? body.title : undefined,
          workspaceDir: effectiveDir,
          exactWorkspaceDir: body.exactWorkspaceDir === true || Boolean(worktreeMeta?.created),
          projectId:
            body.projectId === null ? null : typeof body.projectId === "string" ? body.projectId : undefined,
          nodeId: typeof body.nodeId === "string" ? body.nodeId : "local",
          modelId: typeof body.modelId === "string" ? body.modelId : "",
          effort: (body.effort as EffortLevel) ?? "high",
          permissionMode: (body.permissionMode as PermissionMode) ?? "ask"
        });
        return sendJson(res, 201, { session, worktree: worktreeMeta });
      }
      const sessMsgMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/);
      if (sessMsgMatch && req.method === "GET") {
        const sid = decodeURIComponent(sessMsgMatch[1]);
        return sendJson(res, 200, { session: sessions.getSession(sid), messages: sessions.listMessages(sid) });
      }
      const sessTurnMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/turns$/);
      if (sessTurnMatch && req.method === "POST") {
        const sid = decodeURIComponent(sessTurnMatch[1]);
        const body = await readJsonBody(req);
        // JSON clients commonly send null for an unset option, so null counts as absent.
        const guardrails = {
          outputSchema: body.outputSchema ?? undefined,
          maxBudgetUsd: body.maxBudgetUsd ?? undefined,
          maxBudgetTokens: body.maxBudgetTokens ?? undefined
        };
        try {
          assertTurnGuardrailValues(guardrails);
        } catch (err) {
          if (err instanceof TurnGuardrailError) return sendJson(res, 400, { error: err.message });
          throw err;
        }
        if (sessions.getActiveSessionIds().includes(sid)) {
          return sendJson(res, 409, { error: `Session "${sid}" already has an active turn running.` });
        }
        const sse = attachSse(res);
        try {
          const out = await sessions.runSessionTurn({
            sessionId: sid,
            prompt: String(body.prompt ?? ""),
            modelId: typeof body.modelId === "string" ? body.modelId : undefined,
            effort: typeof body.effort === "string" ? (body.effort as EffortLevel) : undefined,
            permissionMode: typeof body.permissionMode === "string" ? (body.permissionMode as PermissionMode) : undefined,
            nodeId: typeof body.nodeId === "string" ? body.nodeId : undefined,
            enableTools: body.enableTools !== false,
            maxToolRounds: typeof body.maxToolRounds === "number" ? body.maxToolRounds : undefined,
            timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
            allowWithFindings: body.allowWithFindings === true,
            outputSchema: guardrails.outputSchema as Record<string, unknown> | undefined,
            maxBudgetUsd: guardrails.maxBudgetUsd as number | undefined,
            maxBudgetTokens: guardrails.maxBudgetTokens as number | undefined,
            // Only a client that says it answers permission requests is ever asked.
            interactivePermissions: body.interactivePermissions === true,
            signal: sse.signal,
            onEvent: sse.emit
          });
          sse.emit({ type: "message.saved", message: out.message });
        } catch (err) {
          sse.emit({
            type: "error",
            code: err instanceof SessionBusyError ? "session_busy" : "turn_error",
            message: err instanceof Error ? err.message : String(err),
            recoverable: true
          });
        } finally {
          sse.finish();
        }
        return;
      }
      const sessAbortMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/abort$/);
      if (sessAbortMatch && req.method === "POST") {
        return sendJson(res, 200, { aborted: sessions.abortSession(decodeURIComponent(sessAbortMatch[1])) });
      }
      const sessPermissionsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/permissions$/);
      if (sessPermissionsMatch && req.method === "GET") {
        return sendJson(res, 200, { pending: permissions.listPending(decodeURIComponent(sessPermissionsMatch[1])) });
      }
      const sessPermissionMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/permissions\/([^/]+)$/);
      if (sessPermissionMatch && req.method === "POST") {
        const sid = decodeURIComponent(sessPermissionMatch[1]);
        const requestId = decodeURIComponent(sessPermissionMatch[2]);
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, 400, { error: `Invalid request body: ${err instanceof Error ? err.message : String(err)}` });
        }
        const resolution = PermissionResolutionSchema.safeParse(body);
        if (!resolution.success) {
          return sendJson(res, 400, {
            error: 'Invalid permission decision: "decision" must be "allow", "always" or "deny", and "reason" a string of at most 2000 characters.'
          });
        }
        const answered = permissions.resolve(sid, requestId, resolution.data.decision, resolution.data.reason);
        if (!answered) {
          return sendJson(res, 404, {
            error: `Session "${sid}" has no pending permission request "${requestId}": it was already answered, or its turn has ended.`
          });
        }
        return sendJson(res, 200, { ok: true });
      }
      const sessReviewMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/review$/);
      if (sessReviewMatch && req.method === "POST") {
        const sid = decodeURIComponent(sessReviewMatch[1]);
        const body = await readJsonBody(req);
        const sse = attachSse(res);
        try {
          await sessions.runDualReview({
            sessionId: sid,
            reviewerModelId: String(body.reviewerModelId ?? ""),
            signal: sse.signal,
            onEvent: sse.emit
          });
        } catch (err) {
          sse.emit({ type: "error", code: "review_error", message: err instanceof Error ? err.message : String(err), recoverable: true });
        } finally {
          sse.finish();
        }
        return;
      }
      const sessForkMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/fork$/);
      if (sessForkMatch && req.method === "POST") {
        const sid = decodeURIComponent(sessForkMatch[1]);
        const forked = sessions.forkSession(sid);
        return sendJson(res, forked ? 201 : 404, { session: forked, sessions: sessions.listSessions() });
      }
      const sessHandoffMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/handoff$/);
      if (sessHandoffMatch && req.method === "POST") {
        const sid = decodeURIComponent(sessHandoffMatch[1]);
        const body = await readJsonBody(req);
        const result = sessions.createHandoff(sid, String(body.targetModelId ?? ""));
        return sendJson(res, 200, result);
      }
      const sessCompactMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/compact$/);
      if (sessCompactMatch && req.method === "POST") {
        const sid = decodeURIComponent(sessCompactMatch[1]);
        if (!sessions.getSession(sid)) return sendJson(res, 404, { error: "Session not found." });
        // A session whose turn is still running is refused with 409 (SessionBusyError).
        return sendJson(res, 200, sessions.compactSession(sid));
      }
      const sessCheckpointsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/checkpoints$/);
      if (sessCheckpointsMatch && req.method === "GET") {
        const sid = decodeURIComponent(sessCheckpointsMatch[1]);
        if (!sessions.getSession(sid)) return sendJson(res, 404, { error: "Session not found." });
        return sendJson(res, 200, await sessions.getCheckpoints(sid));
      }
      const sessRestoreMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/(undo|redo)$/);
      if (sessRestoreMatch && req.method === "POST") {
        const sid = decodeURIComponent(sessRestoreMatch[1]);
        if (!sessions.getSession(sid)) return sendJson(res, 404, { error: "Session not found." });
        // Refused with 409 while a turn of the session runs (SessionBusyError), and with 400 when
        // the session has no checkpoints or none is left on that stack (CheckpointError).
        const restored = sessRestoreMatch[2] === "undo" ? await sessions.undoSession(sid) : await sessions.redoSession(sid);
        return sendJson(res, 200, restored);
      }
      const sessVoiceMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/voice-transcript$/);
      if (sessVoiceMatch && req.method === "POST") {
        const sid = decodeURIComponent(sessVoiceMatch[1]);
        const body = await readJsonBody(req);
        const saved = sessions.appendVoiceTurn(sid, {
          userText: typeof body.userText === "string" ? body.userText : "",
          assistantText: typeof body.assistantText === "string" ? body.assistantText : "",
          modelId: typeof body.modelId === "string" ? body.modelId : "gemini-4-live"
        });
        return sendJson(res, saved ? 201 : 404, saved ? { ok: true, messages: saved } : { error: "Session not found." });
      }
      const sessIdMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (sessIdMatch && req.method === "PATCH") {
        const sid = decodeURIComponent(sessIdMatch[1]);
        const body = await readJsonBody(req);
        const updated = sessions.updateSession(sid, {
          title: typeof body.title === "string" ? body.title : undefined,
          workspaceDir: typeof body.workspaceDir === "string" ? body.workspaceDir : undefined,
          projectId:
            body.projectId === null ? null : typeof body.projectId === "string" ? body.projectId : undefined,
          modelId: typeof body.modelId === "string" ? body.modelId : undefined,
          nodeId: typeof body.nodeId === "string" ? body.nodeId : undefined,
          effort: typeof body.effort === "string" ? (body.effort as EffortLevel) : undefined,
          permissionMode: typeof body.permissionMode === "string" ? (body.permissionMode as PermissionMode) : undefined,
          pinned: typeof body.pinned === "boolean" ? body.pinned : undefined,
          unread: typeof body.unread === "boolean" ? body.unread : undefined,
          archived: typeof body.archived === "boolean" ? body.archived : undefined
        });
        return sendJson(res, updated ? 200 : 404, { session: updated });
      }
      if (sessIdMatch && req.method === "DELETE") {
        return sendJson(res, 200, { ok: sessions.deleteSession(decodeURIComponent(sessIdMatch[1])) });
      }

      // Static Desktop renderer bundle when launched via packaged Electron
      if (config.staticDir && req.method === "GET") {
        const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        const filePath = path.resolve(config.staticDir, rel);
        if (filePath.startsWith(path.resolve(config.staticDir)) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath).toLowerCase();
          res.writeHead(200, { "content-type": MIME[ext] ?? "application/octet-stream" });
          fs.createReadStream(filePath).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { error: `Route not found: ${req.method} ${pathname}` });
    } catch (err) {
      if (err instanceof SessionBusyError) {
        return sendJson(res, 409, { error: err.message });
      }
      if (err instanceof CheckpointError) {
        return sendJson(res, err.statusCode, { error: err.message, code: err.code });
      }
      if (err && typeof err === "object" && "name" in err && (err as { name: string }).name === "ZodError") {
        return sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid request payload." });
      }
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  // WebSocket Multiplexer (/ws/terminal, /ws/desktop-bridge, /ws/events)
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", `http://${config.bindHost}:${config.port}`);
    if (!isAuthorized(req, url, true)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    if (url.pathname === "/ws/terminal") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        const cwd = url.searchParams.get("cwd") || config.defaultWorkspaceDir;
        const terminalId = url.searchParams.get("id") || undefined;
        const nodeId = url.searchParams.get("nodeId") || "local";
        terminalService.attachClient(ws, { terminalId, cwd, nodeId });
      });
      return;
    }

    if (url.pathname === "/ws/desktop-bridge") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        browserBridge.attachDesktop(ws);
      });
      return;
    }

    if (url.pathname === "/ws/voice-live") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        const voice = url.searchParams.get("voice") || undefined;
        const model = url.searchParams.get("model") || undefined;
        const sessionId = url.searchParams.get("sessionId") || undefined;
        const requestedMode = url.searchParams.get("permissionMode") || "";
        const profile = getProfile();
        const sess = sessionId ? sessions.getSession(sessionId) : null;
        const workspaceDir = sess?.workspaceDir || profile.defaultWorkspaceDir || config.defaultWorkspaceDir;
        const validModes: PermissionMode[] = ["review", "ask", "auto", "full"];
        const permissionMode: PermissionMode = validModes.includes(requestedMode as PermissionMode)
          ? (requestedMode as PermissionMode)
          : sess?.permissionMode || profile.permissionMode || "ask";

        const recent =
          sess && sessionId
            ? sessions
                .listMessages(sessionId)
                .filter((m) => m.role === "user" || m.role === "assistant")
                .slice(-4)
                .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content.slice(0, 320)}`)
                .join("\n")
            : "";

        const homeDir = os.homedir();
        const desktopDir = path.join(homeDir, "Desktop");
        const contextSummary = [
          `OS: ${process.platform} (${os.arch()})`,
          `User home: ${homeDir}`,
          `Desktop: ${desktopDir}`,
          `Workspace: ${workspaceDir}${sess?.gitBranch ? ` (branch: ${sess.gitBranch})` : ""}`,
          `Agent permission mode: ${permissionMode}${permissionMode === "full" ? " (Turbo — full automatic execution)" : ""}`,
          recent ? `Recent chat:\n${recent}` : ""
        ]
          .filter(Boolean)
          .join("\n");

        const toolList = createWorkspaceTools(workspaceDir, {
          allowWrite: true,
          allowExec: true,
          allowOutsideWorkspace: true
        });
        const toolByBabelName = new Map(toolList.map((t) => [t.name, t]));
        const VOICE_TOOL_MAP: Record<string, string> = {
          list_dir: "babel_fs_list",
          read_file: "babel_fs_read",
          write_file: "babel_fs_write",
          edit_file: "babel_fs_edit",
          find_files: "babel_fs_glob",
          grep_search: "babel_fs_grep",
          run_command: "babel_shell_exec"
        };

        voiceService.attachLiveSession(ws, {
          voice,
          model,
          contextSummary,
          executeTool: async (call, signal) => {
            const babelToolName = VOICE_TOOL_MAP[call.name];
            const spec = babelToolName ? toolByBabelName.get(babelToolName) : undefined;
            if (!spec) {
              return { ok: false, output: `Unknown tool: ${call.name}` };
            }
            if (!spec.readOnly) {
              const decision = await permissions.authorize({
                sessionId: sessionId || "voice-live",
                permissionMode,
                interactive: Boolean(sessionId),
                toolName: spec.name,
                args: call.args,
                requestedBy: "Live Voice",
                signal
              });
              if (!decision.allow) {
                return { ok: false, output: decision.reason };
              }
            }
            const res = await spec.execute(call.args, { signal });
            return { ok: res.ok, output: res.output };
          }
        });
      });
      return;
    }

    if (url.pathname === "/ws/events") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        eventClients.add(ws);
        try {
          ws.send(JSON.stringify({ type: "sync.init", activeSessionIds: sessions.getActiveSessionIds() }));
        } catch {
          /* ignore */
        }
        ws.on("close", () => {
          eventClients.delete(ws);
        });
      });
      return;
    }

    socket.destroy();
  });

  const discoveryFile = path.join(config.babelHomeDir, "daemon.json");
  let wroteDiscovery = false;

  return {
    config,
    db,
    server,
    providers,
    moduleHost,
    library,
    learning,
    nodeHub,
    automations,
    sessions,
    terminalService,
    browserBridge,
    turnBridges,
    permissions,
    checkpoints,
    voiceService,
    async listen(): Promise<number> {
      return new Promise<number>((resolve) => {
        server.listen(config.port, config.bindHost, () => {
          const addr = server.address();
          const boundPort = typeof addr === "object" && addr ? addr.port : config.port;
          if (config.port !== 0) {
            try {
              const info = {
                pid: process.pid,
                url: `http://${config.bindHost}:${boundPort}`,
                wsUrl: `ws://${config.bindHost}:${boundPort}`,
                token: config.authToken,
                version: config.appVersion,
                startedAt: new Date().toISOString()
              };
              fs.writeFileSync(discoveryFile, JSON.stringify(info, null, 2), { mode: 0o600 });
              wroteDiscovery = true;
            } catch {
              /* ignore */
            }
          }
          resolve(boundPort);
        });
      });
    },
    async close(): Promise<void> {
      if (wroteDiscovery) {
        try {
          const raw = JSON.parse(fs.readFileSync(discoveryFile, "utf8")) as { pid?: number };
          if (raw.pid === process.pid) fs.rmSync(discoveryFile, { force: true });
        } catch {
          /* ignore */
        }
      }
      sessions.abortAll();
      // Whatever still waits for an answer is refused, and no approval survives the daemon.
      permissions.close();
      mcpServer.close();
      automations.stop();
      terminalService.closeAll();
      voiceService.closeAll();
      nodeHub.closeAll();
      eventClients.clear();
      for (const client of wss.clients) {
        client.terminate();
      }
      wss.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      // git still at work on a checkpoint ends before the database it records into is closed.
      await checkpoints.close();
      db.close();
    }
  };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  createBabelDaemon()
    .then(async (daemon) => {
      const port = await daemon.listen();
      console.log(`[babel-daemon] listening on http://${daemon.config.bindHost}:${port}`);
    })
    .catch((err) => {
      console.error("[babel-daemon] fatal startup error:", err);
      process.exit(1);
    });
}
