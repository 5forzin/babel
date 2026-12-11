import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  LibraryItemKindSchema,
  type EffortLevel,
  type HandoffPacket,
  type KnowledgeSearchResult,
  type NormalizedAgentEvent,
  type PermissionMode,
  type ProviderProtocol,
  type RuntimeId
} from "@babel-harness/contracts";
import {
  CLAUDE_CLI_STRUCTURED_OUTPUT_TOOL,
  SUBMIT_RESULT_TOOL_NAME,
  assertTurnGuardrails,
  createWorkspaceTools,
  leadingChars,
  mcpToolName,
  resolveGuardrailRuntimeKind,
  runAgentTurn,
  type AgentToolSpec,
  type ToolExecutionHooks
} from "@babel-harness/runtime-adapters";
import type { BabelModuleHost } from "@babel-harness/sdk";
import { evaluateSendPolicy } from "@babel-harness/secret-guard";
import type { BrowserBridge } from "./browser-bridge.js";
import {
  CheckpointService,
  type CheckpointStatus,
  type CheckpointTarget,
  type RedoResult,
  type UndoResult
} from "./checkpoint-service.js";
import { runWithConcurrency } from "./concurrency.js";
import { getWorkspaceDiff, inspectWorkspaceGit } from "./git-service.js";
import { discoverInstructionFiles, renderInstructionFiles } from "./instruction-discovery.js";
import type { LearningService } from "./learning-service.js";
import type { LibraryService } from "./library-service.js";
import type { TurnBridgeHandle, TurnBridgeProvider } from "./mcp-server.js";
import type { NodeHubService } from "./node-hub.js";
import {
  GATED_BABEL_TOOLS,
  PERMISSION_PROMPT_TOOL_NAME,
  PermissionGateService,
  REMOTE_SPAWN_TOOL_NAME,
  createPermissionPromptTool,
  type PermissionRoute
} from "./permission-gate.js";
import type { ProjectService } from "./project-service.js";
import type { ProviderRegistry } from "./provider-registry.js";
import {
  buildBudgetedHistory,
  countReplayedMessages,
  renderCompactionSummary,
  resolveHistoryBudgetChars
} from "./session-history.js";
import type { TerminalService } from "./terminal-service.js";
import {
  createAgentWorktree,
  getStructuredWorktreeDiff,
  removeAgentWorktree,
  type StructuredWorktreeDiff
} from "./worktree-service.js";

export class SessionBusyError extends Error {
  readonly statusCode = 409;
  constructor(sessionId: string) {
    super(`Session "${sessionId}" already has an active turn running. Abort it first or wait for completion.`);
    this.name = "SessionBusyError";
  }
}

const PERMISSION_RANK: Record<PermissionMode, number> = {
  review: 0,
  ask: 1,
  auto: 2,
  full: 3
};

export function clampPermissionMode(requested: PermissionMode | undefined, ceiling: PermissionMode): PermissionMode {
  if (!requested) return ceiling;
  return PERMISSION_RANK[requested] <= PERMISSION_RANK[ceiling] ? requested : ceiling;
}

/**
 * Tool calls that never reported a result when their turn stopped are stored as failed, with the
 * reason, so a persisted transcript never shows a call that is still running.
 */
export function sealInterruptedToolCalls(calls: StoredToolCall[], stopReason: "aborted" | "error"): StoredToolCall[] {
  const cause = stopReason === "aborted" ? "the turn was aborted" : "the turn failed";
  return calls.map((call) =>
    call.ok === undefined ? { ...call, ok: false, outputSummary: `Interrupted before completion: ${cause}.` } : call
  );
}

/** Subagents of one parallel request that may run at the same time; the rest wait in a queue. */
export const MAX_CONCURRENT_SUBAGENTS = 6;
/** Largest parallel fan-out accepted in one request. Larger requests are rejected, never trimmed. */
export const MAX_SUBAGENTS_PER_REQUEST = 20;

export interface SessionSyncEvent {
  type: "sessions.changed" | "turn.state";
  sessionId?: string;
  active?: boolean;
  detail?: string;
}

export interface SubagentResult {
  ok: boolean;
  sessionId: string;
  role: string;
  modelId: string;
  runtime: RuntimeId;
  text: string;
  error?: string;
  worktreeDir?: string;
  branch?: string | null;
  diffStat?: string;
  worktreeDiff?: StructuredWorktreeDiff;
  usage?: MessageRecord["usage"];
  durationMs: number;
}

export interface SwarmWorkerSpec {
  role: string;
  prompt: string;
  model?: string;
  effort?: EffortLevel;
  permissionMode?: PermissionMode;
  nodeId?: string;
  worktree?: boolean;
  worktreeOptional?: boolean;
  enableTools?: boolean;
}

export interface StoredToolCall {
  callId: string;
  name: string;
  inputSummary: string;
  ok?: boolean;
  durationMs?: number;
  outputSummary?: string;
}

export interface SessionRecord {
  id: string;
  title: string;
  workspaceDir: string;
  projectId: string | null;
  parentSessionId: string | null;
  sessionKind: "chat" | "subagent" | "swarm";
  nodeId: string;
  modelId: string;
  runtime: RuntimeId;
  runtimeSessionId: string | null;
  /**
   * Id of the message at which the history replayed to the model starts. Null replays from the
   * first message. It moves forward when the history outgrows its budget and when the session is
   * compacted.
   */
  historyFloorMessageId: string | null;
  effort: EffortLevel;
  permissionMode: PermissionMode;
  pinned: boolean;
  unread: boolean;
  archivedAt: string | null;
  gitRepo: string | null;
  gitBranch: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What a compaction did to a session. */
export interface SessionCompaction {
  session: SessionRecord;
  /** User and assistant messages the compaction moved below the history floor. */
  compactedMessages: number;
  /** Beginning of the summary that now stands in for them; empty when nothing was compacted. */
  summaryPreview: string;
}

const SUMMARY_PREVIEW_CHARS = 400;

export interface MessageRecord {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  content: string;
  thinking: string;
  modelId: string | null;
  runtime: RuntimeId | null;
  toolCalls: StoredToolCall[];
  usage: {
    /** Prompt tokens billed at the regular input rate; cache reads and writes are reported separately. */
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    durationMs?: number;
    costUsd?: number;
    /** Provider stop reason, or "aborted" / "error" for a partial reply saved from an interrupted turn. */
    stopReason?: string;
  } | null;
  handoff: HandoffPacket | null;
  /** Result accepted against the turn's output schema; absent when none was requested or accepted. */
  structuredOutput?: unknown;
  createdAt: string;
}

/** Tools whose arguments are a turn's structured result rather than a reusable call pattern. */
const RESULT_SUBMISSION_TOOLS: ReadonlySet<string> = new Set([SUBMIT_RESULT_TOOL_NAME, CLAUDE_CLI_STRUCTURED_OUTPUT_TOOL]);

/**
 * How a turn reaches Babel's tools: Babel executes them itself for the model ("native"), the model
 * calls them over the MCP bridge of its turn ("mcp"), or it cannot reach them at all ("none").
 */
export type ToolSurface = { kind: "native" } | { kind: "mcp"; serverName: string } | { kind: "none" };

/** The tools of one turn, as decided by the runtime the turn runs on. */
interface TurnToolSetup {
  /** Tools handed to the adapter, which executes them. Empty for the Claude CLI. */
  adapterTools: AgentToolSpec[];
  /** Names of the Babel tools the model can call, as Babel knows them. */
  activeToolNames: string[];
  surface: ToolSurface;
  /** The bridge opened for the turn. Whoever receives it closes it when the turn ends. */
  bridge: TurnBridgeHandle | null;
  /** Name of the bridge tool that answers the permission prompts of the turn, when one is registered. */
  permissionPromptTool: string | null;
}

/**
 * The route under which a subagent asks for approval: the session of the turn that started it,
 * with the subagent named as the origin of the request.
 */
function subagentPermissionRoute(route: PermissionRoute | null | undefined, role: string): PermissionRoute | undefined {
  return route ? { ...route, requestedBy: `subagent "${role}"` } : undefined;
}

/** True for a model whose turns `runAgentTurn` hands to the Claude CLI. */
function isClaudeCliRuntime(resolved: { runtime: RuntimeId; protocol: ProviderProtocol }): boolean {
  // The other CLI runtimes are not run at all yet; their turns fail in the adapter with that reason.
  if (resolved.runtime === "codex" || resolved.runtime === "opencode") return false;
  return resolveGuardrailRuntimeKind(resolved.runtime, resolved.protocol) === "cli";
}

/** The setup of a turn on an HTTP runtime: Babel executes every tool for the model. */
function nativeToolSetup(tools: AgentToolSpec[]): TurnToolSetup {
  return {
    adapterTools: tools,
    activeToolNames: tools.map((tool) => tool.name),
    surface: { kind: "native" },
    bridge: null,
    permissionPromptTool: null
  };
}

function describeRemoteNodeOnCliError(nodeId: string): string {
  return (
    `Claude CLI models run on this machine and cannot work on the remote Babel Node "${nodeId}". ` +
    "To work on that node directly, select a model served over an HTTP API. " +
    "To keep a Claude CLI model, run the session on the local node and delegate commands to the remote node with the babel_remote_spawn tool."
  );
}

function readStoredStructuredOutput(raw: unknown): { structuredOutput?: unknown } {
  if (typeof raw !== "string" || !raw) return {};
  try {
    return { structuredOutput: JSON.parse(raw) as unknown };
  } catch {
    return {};
  }
}

export class SessionService {
  private readonly activeAborts = new Map<string, AbortController>();
  /** Sessions whose workspace files an undo or a redo is rewriting; no turn starts meanwhile. */
  private readonly restoringSessions = new Set<string>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly providers: ProviderRegistry,
    private readonly moduleHost: BabelModuleHost,
    private readonly library: LibraryService,
    private readonly learning: LearningService,
    private readonly browserBridge: BrowserBridge,
    private readonly terminalService: TerminalService,
    private readonly nodeHub: NodeHubService,
    private readonly projects?: ProjectService,
    private readonly onSyncEvent?: (ev: SessionSyncEvent) => void,
    /** Opens the MCP bridge of a Claude CLI turn. Without it such a turn has no Babel tools. */
    private readonly turnBridges?: TurnBridgeProvider,
    /**
     * Decides which tool calls need approval and asks for it. A service that is given no gate
     * keeps one of its own, so the permission modes are enforced however the service was built.
     */
    private readonly permissions: PermissionGateService = new PermissionGateService(),
    /** Takes the checkpoints of the workspace files that undo and redo restore. */
    private readonly checkpoints: CheckpointService = new CheckpointService(db)
  ) {}

  getActiveSessionIds(): string[] {
    return Array.from(this.activeAborts.keys());
  }

  abortAll(): void {
    for (const [id, ctrl] of this.activeAborts.entries()) {
      try {
        ctrl.abort();
      } catch {
        /* ignore */
      }
      this.activeAborts.delete(id);
    }
  }

  private emitSync(ev: SessionSyncEvent): void {
    try {
      this.onSyncEvent?.(ev);
    } catch {
      /* ignore listener errors */
    }
  }

  private rowToSession(r: Record<string, unknown>): SessionRecord {
    return {
      id: String(r.id),
      title: String(r.title),
      workspaceDir: String(r.workspace_dir),
      projectId: r.project_id ? String(r.project_id) : null,
      parentSessionId: r.parent_session_id ? String(r.parent_session_id) : null,
      sessionKind:
        r.session_kind === "subagent" || r.session_kind === "swarm" ? r.session_kind : "chat",
      nodeId: String(r.node_id || "local"),
      modelId: String(r.model_id),
      runtime: String(r.runtime) as RuntimeId,
      runtimeSessionId: r.runtime_session_id ? String(r.runtime_session_id) : null,
      historyFloorMessageId: r.history_floor_message_id ? String(r.history_floor_message_id) : null,
      effort: String(r.effort || "high") as EffortLevel,
      permissionMode: String(r.permission_mode || "ask") as PermissionMode,
      pinned: Number(r.pinned || 0) === 1,
      unread: Number(r.unread || 0) === 1,
      archivedAt: r.archived_at ? String(r.archived_at) : null,
      gitRepo: r.git_repo ? String(r.git_repo) : null,
      gitBranch: r.git_branch ? String(r.git_branch) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at)
    };
  }

  listSessions(options?: { includeChildren?: boolean; limit?: number }): SessionRecord[] {
    const limit = options?.limit ?? 200;
    const rows = options?.includeChildren
      ? (this.db
          .prepare("SELECT * FROM sessions ORDER BY pinned DESC, updated_at DESC LIMIT ?")
          .all(limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare("SELECT * FROM sessions WHERE session_kind != 'subagent' ORDER BY pinned DESC, updated_at DESC LIMIT ?")
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.rowToSession(r));
  }

  getSession(id: string): SessionRecord | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToSession(row) : null;
  }

  /**
   * What decides which part of a session's transcript a turn replays: the history floor and the
   * summary that stands in for everything below it. The summary is kept out of `SessionRecord`,
   * which every session list carries.
   */
  private readHistoryState(sessionId: string): { floorMessageId: string | null; compactionSummary: string | null } {
    const row = this.db
      .prepare("SELECT history_floor_message_id, compaction_summary FROM sessions WHERE id = ?")
      .get(sessionId) as { history_floor_message_id: string | null; compaction_summary: string | null } | undefined;
    return {
      floorMessageId: row?.history_floor_message_id || null,
      compactionSummary: row?.compaction_summary || null
    };
  }

  listMessages(sessionId: string): MessageRecord[] {
    // Messages stored within the same millisecond keep the order they were stored in; the history
    // floor is a position in this list.
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      role: String(r.role) as MessageRecord["role"],
      content: String(r.content),
      thinking: String(r.thinking || ""),
      modelId: r.model_id ? String(r.model_id) : null,
      runtime: r.runtime ? (String(r.runtime) as RuntimeId) : null,
      toolCalls: (() => {
        try {
          return JSON.parse(String(r.tool_calls_json || "[]")) as StoredToolCall[];
        } catch {
          return [];
        }
      })(),
      usage: r.usage_json ? (JSON.parse(String(r.usage_json)) as MessageRecord["usage"]) : null,
      handoff: r.handoff_json ? (JSON.parse(String(r.handoff_json)) as HandoffPacket) : null,
      ...readStoredStructuredOutput(r.structured_output_json),
      createdAt: String(r.created_at)
    }));
  }

  createSession(input: {
    title?: string;
    workspaceDir: string;
    exactWorkspaceDir?: boolean;
    projectId?: string | null;
    parentSessionId?: string | null;
    sessionKind?: "chat" | "subagent" | "swarm";
    nodeId?: string;
    modelId: string;
    effort?: EffortLevel;
    permissionMode?: PermissionMode;
  }): SessionRecord {
    const now = new Date().toISOString();
    const id = `sess_${crypto.randomBytes(6).toString("hex")}`;
    const matchedProject =
      input.projectId !== undefined
        ? input.projectId
          ? this.projects?.getProject(input.projectId) ?? null
          : null
        : this.projects?.findByDir(input.workspaceDir) ?? null;

    const effectiveDir = input.exactWorkspaceDir ? input.workspaceDir : matchedProject?.rootDir || input.workspaceDir;
    const effectiveModel = input.modelId || matchedProject?.defaultModelId || "";
    const effectiveNode = input.nodeId?.trim() || matchedProject?.nodeId || "local";
    const effectiveMode = input.permissionMode ?? matchedProject?.defaultPermissionMode ?? "ask";
    const resolved = this.providers.resolveModelSelection(effectiveModel);
    const git = inspectWorkspaceGit(effectiveDir);

    this.db
      .prepare(`
        INSERT INTO sessions (
          id, title, workspace_dir, project_id, parent_session_id, session_kind,
          node_id, model_id, runtime, effort, permission_mode,
          pinned, unread, archived_at, git_repo, git_branch, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.title?.trim() || "New conversation",
        effectiveDir,
        matchedProject?.id ?? null,
        input.parentSessionId ?? null,
        input.sessionKind ?? "chat",
        effectiveNode,
        effectiveModel,
        resolved.runtime,
        input.effort ?? "high",
        effectiveMode,
        git.repo,
        git.branch,
        now,
        now
      );

    const created = this.getSession(id)!;
    this.emitSync({ type: "sessions.changed", sessionId: created.id });
    return created;
  }

  updateSession(
    id: string,
    patch: Partial<
      Pick<SessionRecord, "title" | "modelId" | "nodeId" | "effort" | "permissionMode" | "workspaceDir" | "projectId" | "pinned" | "unread">
    > & { archived?: boolean }
  ): SessionRecord | null {
    const existing = this.getSession(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const nextModel = patch.modelId ?? existing.modelId;
    const resolved = this.providers.resolveModelSelection(nextModel);

    let nextProjectId = patch.projectId !== undefined ? patch.projectId : existing.projectId;
    let nextWorkspaceDir = patch.workspaceDir ?? existing.workspaceDir;
    if (patch.projectId && patch.workspaceDir === undefined) {
      const proj = this.projects?.getProject(patch.projectId);
      if (proj) nextWorkspaceDir = proj.rootDir;
    } else if (patch.projectId === null && patch.workspaceDir === undefined) {
      nextProjectId = null;
    }

    const nextArchivedAt =
      patch.archived === true ? now : patch.archived === false ? null : existing.archivedAt;
    const nextPinned = patch.pinned !== undefined ? patch.pinned : patch.archived === true ? false : existing.pinned;
    const nextUnread = patch.unread !== undefined ? patch.unread : existing.unread;

    this.db
      .prepare(`
        UPDATE sessions
        SET title = ?, workspace_dir = ?, project_id = ?, node_id = ?, model_id = ?, runtime = ?,
            effort = ?, permission_mode = ?, pinned = ?, unread = ?, archived_at = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        patch.title ?? existing.title,
        nextWorkspaceDir,
        nextProjectId,
        patch.nodeId ?? existing.nodeId,
        nextModel,
        resolved.runtime,
        patch.effort ?? existing.effort,
        patch.permissionMode ?? existing.permissionMode,
        nextPinned ? 1 : 0,
        nextUnread ? 1 : 0,
        nextArchivedAt,
        now,
        id
      );

    const updated = this.getSession(id);
    if (updated) this.emitSync({ type: "sessions.changed", sessionId: updated.id });
    return updated;
  }

  forkSession(id: string): SessionRecord | null {
    const source = this.getSession(id);
    if (!source) return null;
    const now = new Date().toISOString();
    const forkedId = `sess_${crypto.randomBytes(6).toString("hex")}`;
    const forkedTitle = source.title.endsWith("(Fork)") ? source.title : `${source.title} (Fork)`;

    this.db
      .prepare(`
        INSERT INTO sessions (
          id, title, workspace_dir, project_id, node_id, model_id, runtime, runtime_session_id,
          effort, permission_mode, pinned, unread, archived_at, git_repo, git_branch, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, 0, NULL, ?, ?, ?, ?)
      `)
      .run(
        forkedId,
        forkedTitle,
        source.workspaceDir,
        source.projectId,
        source.nodeId,
        source.modelId,
        source.runtime,
        source.effort,
        source.permissionMode,
        source.gitRepo,
        source.gitBranch,
        now,
        now
      );

    const msgs = this.db
      .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(id) as Array<Record<string, unknown>>;

    const insertMsg = this.db.prepare(`
      INSERT INTO messages (id, session_id, role, content, thinking, model_id, runtime, tool_calls_json, usage_json, handoff_json, structured_output_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const copiedIds = new Map<string, string>();
    for (const m of msgs) {
      const copyId = `msg_${crypto.randomBytes(6).toString("hex")}`;
      copiedIds.set(String(m.id), copyId);
      insertMsg.run(
        copyId,
        forkedId,
        String(m.role),
        String(m.content),
        String(m.thinking || ""),
        m.model_id ? String(m.model_id) : null,
        m.runtime ? String(m.runtime) : null,
        String(m.tool_calls_json || "[]"),
        m.usage_json ? String(m.usage_json) : null,
        m.handoff_json ? String(m.handoff_json) : null,
        m.structured_output_json ? String(m.structured_output_json) : null,
        String(m.created_at)
      );
    }

    // The fork replays the same history as its source: the floor follows the copied message.
    const history = this.readHistoryState(id);
    const forkedFloor = history.floorMessageId ? copiedIds.get(history.floorMessageId) ?? null : null;
    if (forkedFloor || history.compactionSummary) {
      this.db
        .prepare("UPDATE sessions SET history_floor_message_id = ?, compaction_summary = ? WHERE id = ?")
        .run(forkedFloor, history.compactionSummary, forkedId);
    }

    const forked = this.getSession(forkedId);
    if (forked) this.emitSync({ type: "sessions.changed", sessionId: forked.id });
    return forked;
  }

  deleteSession(id: string): boolean {
    this.abortSession(id);
    // Approvals given for the session end with it, and so does whatever it still waited for.
    this.permissions.clearSession(id);
    // The checkpoint refs are in the git repository of the workspace; the rows go with the session.
    const session = this.getSession(id);
    if (session) this.checkpoints.deleteSessionRefs(session.id, session.workspaceDir);
    const ok = this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id).changes > 0;
    if (ok) this.emitSync({ type: "sessions.changed", sessionId: id });
    return ok;
  }

  abortSession(id: string): boolean {
    const ctrl = this.activeAborts.get(id);
    if (!ctrl) return false;
    ctrl.abort();
    this.activeAborts.delete(id);
    return true;
  }

  async researchAcrossSources(query: string, sourceIds?: string[], limit = 6): Promise<KnowledgeSearchResult[]> {
    const sources = this.moduleHost
      .getKnowledgeSources()
      .filter((s) => !sourceIds || sourceIds.length === 0 || sourceIds.includes(s.id));

    const results: KnowledgeSearchResult[] = [];
    await Promise.all(
      sources.map(async (src) => {
        try {
          const hits = await src.search(query, {
            limit,
            getSetting: this.moduleHost.getSettingGetter(src.moduleId)
          });
          results.push(...hits);
        } catch {
          // isolate single source errors
        }
      })
    );
    return results.slice(0, limit * 3);
  }

  /**
   * Tools that read what Babel knows and depend on no session: the Living Library and the enabled
   * knowledge sources. `knowledgeSourceIds` narrows a research call that names no sources itself.
   */
  buildKnowledgeTools(options?: { knowledgeSourceIds?: string[] }): AgentToolSpec[] {
    return [
      {
        name: "babel_library_search",
        description: "Search the user's Living Component & Pattern Library via SQLite FTS5.",
        readOnly: true,
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Keywords, component type, or tags (e.g. 'pricing tailwind' or 'spotlight card')" },
            packId: { type: "string", description: "Optional library pack ID filter" },
            kind: {
              type: "string",
              enum: ["component", "snippet", "template", "prompt", "reference"],
              description: "Optional item kind filter"
            },
            limit: { type: "number", description: "Max results (default 6)" }
          },
          required: ["query"]
        },
        execute: async (args) => {
          const q = typeof args.query === "string" ? args.query : "";
          const parsedKind = typeof args.kind === "string" ? LibraryItemKindSchema.safeParse(args.kind) : null;
          const hits = this.library.search(q, {
            packId: typeof args.packId === "string" ? args.packId : undefined,
            kind: parsedKind?.success ? parsedKind.data : undefined,
            limit: typeof args.limit === "number" ? args.limit : 6
          });
          const output =
            hits.length === 0
              ? "No matching components found in the user's library."
              : hits
                  .map(
                    (h) =>
                      `- [${h.id}] ${h.title} (${h.kind}, ${h.framework}/${h.language}) tags=[${h.tags.join(", ")}]${h.dependencies.length > 0 ? ` deps=[${h.dependencies.join(", ")}]` : ""} — ${h.description}`
                  )
                  .join("\n");
          return { ok: true, output };
        }
      },
      {
        name: "babel_library_get",
        description: "Fetch the full source code and usage notes of a specific item from Babel's Living Library.",
        readOnly: true,
        inputSchema: {
          type: "object",
          properties: { id: { type: "string", description: "Library item ID returned by babel_library_search" } },
          required: ["id"]
        },
        execute: async (args) => {
          const item = typeof args.id === "string" ? this.library.getById(args.id) : null;
          if (!item) return { ok: false, output: `Library item not found: ${String(args.id)}` };
          return {
            ok: true,
            output: `Title: ${item.title}\nKind: ${item.kind}\nFramework: ${item.framework}\nDependencies: ${item.dependencies.join(", ") || "none"}\nNotes: ${item.usageNotes}\n\n\`\`\`${item.language}\n${item.code}\n\`\`\``
          };
        }
      },
      {
        name: "babel_research",
        description:
          "Search enabled Knowledge Source modules in parallel (NVD CVEs, GitHub Security Advisories, CISA KEV, configured security forums, local docs, RSS feeds).",
        readOnly: true,
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search query or CVE identifier" },
            sources: { type: "array", items: { type: "string" }, description: "Optional source IDs to query" },
            limit: { type: "number" }
          },
          required: ["query"]
        },
        execute: async (args) => {
          const q = typeof args.query === "string" ? args.query : "";
          const srcFilter = Array.isArray(args.sources)
            ? args.sources.filter((x): x is string => typeof x === "string")
            : options?.knowledgeSourceIds;
          const hits = await this.researchAcrossSources(q, srcFilter, typeof args.limit === "number" ? args.limit : 6);
          if (hits.length === 0) return { ok: true, output: "No results found across enabled knowledge sources." };
          return {
            ok: true,
            output: hits
              .map((h) => `[${h.sourceName}] ${h.title}${h.url ? ` (${h.url})` : ""}\n${h.snippet}`)
              .join("\n\n")
          };
        }
      }
    ];
  }

  buildAgentTools(options: {
    workspaceDir: string;
    nodeId?: string;
    sessionId?: string;
    modelId?: string;
    effort?: EffortLevel;
    permissionMode: PermissionMode;
    subagentDepth?: number;
    signal?: AbortSignal;
    onEvent?: (ev: NormalizedAgentEvent) => void;
    knowledgeSourceIds?: string[];
    /**
     * Set to false for a runtime that works on the workspace with tools of its own (the Claude
     * CLI): the file and shell tools are then left out and only Babel's other tools are returned.
     */
    includeWorkspaceTools?: boolean;
    /**
     * Where the subagents started through these tools ask for approval. Without it nobody can be
     * asked on their behalf, and what they would have asked about is refused.
     */
    permissionRoute?: PermissionRoute | null;
  }): AgentToolSpec[] {
    // Only a review turn is left without the tools that change files or run commands. Below full
    // mode the permission gate decides call by call, through the `beforeToolExecute` hook of the
    // turn: whoever executes these tools has to run them with the hooks of `createPermissionHooks`.
    const allowWrite = options.permissionMode !== "review";
    const allowExec = options.permissionMode !== "review";
    const targetNodeId = options.nodeId && options.nodeId !== "local" ? options.nodeId : null;
    const baseWorkspaceTools =
      options.includeWorkspaceTools === false
        ? []
        : createWorkspaceTools(options.workspaceDir, {
            allowWrite,
            allowExec,
            allowOutsideWorkspace: !targetNodeId
          });

    // When targeting a remote Babel Node, transparently proxy all workspace file & shell tools
    // directly to the remote Linux/Windows machine over its WebSocket/Relay link!
    const workspaceTools: AgentToolSpec[] = targetNodeId
      ? baseWorkspaceTools.map((spec) => ({
          name: spec.name,
          description: `${spec.description} (Executes remotely on Babel Node "${targetNodeId}")`,
          inputSchema: spec.inputSchema,
          readOnly: spec.readOnly,
          execute: async (args) => {
            const node = this.nodeHub.getNode(targetNodeId);
            const taskId = `rt_${crypto.randomBytes(4).toString("hex")}`;
            options.onEvent?.({
              type: "subagent.progress",
              taskId,
              nodeId: targetNodeId,
              nodeName: node?.name ?? targetNodeId,
              status: "running",
              detail: `${spec.name}`
            });
            try {
              const res = await this.nodeHub.executeRemoteTool({
                nodeId: targetNodeId,
                toolName: spec.name,
                args,
                workspaceDir: node?.defaultWorkspace ?? options.workspaceDir,
                allowWrite,
                allowExec,
                onProgress: (detail) => {
                  options.onEvent?.({
                    type: "subagent.progress",
                    taskId,
                    nodeId: targetNodeId,
                    nodeName: node?.name ?? targetNodeId,
                    status: "running",
                    detail
                  });
                }
              });
              options.onEvent?.({
                type: "subagent.progress",
                taskId,
                nodeId: targetNodeId,
                nodeName: node?.name ?? targetNodeId,
                status: res.ok ? "done" : "error",
                detail: res.output.slice(0, 140)
              });
              return res;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              options.onEvent?.({
                type: "subagent.progress",
                taskId,
                nodeId: targetNodeId,
                nodeName: node?.name ?? targetNodeId,
                status: "error",
                detail: msg
              });
              return { ok: false, output: msg };
            }
          }
        }))
      : baseWorkspaceTools;

    const tools: AgentToolSpec[] = [
      ...workspaceTools,
      ...this.buildKnowledgeTools({ knowledgeSourceIds: options.knowledgeSourceIds }),
      {
        name: "babel_browser_navigate",
        description: "Navigate Babel's built-in Embedded Browser pane to a URL (e.g. http://127.0.0.1:5173 or docs page).",
        inputSchema: {
          type: "object",
          properties: { url: { type: "string" } },
          required: ["url"]
        },
        execute: async (args) => {
          const res = await this.browserBridge.execute({ action: "navigate", url: String(args.url ?? "") });
          return { ok: res.ok, output: res.ok ? `Navigated to ${res.url} (${res.title ?? ""})` : res.error ?? "Failed" };
        }
      },
      {
        name: "babel_browser_snapshot",
        description: "Inspect the current page in Babel's Embedded Browser (URL, title, visible text & interactive elements).",
        inputSchema: { type: "object", properties: {} },
        execute: async () => {
          const res = await this.browserBridge.execute({ action: "snapshot" });
          return { ok: res.ok, output: res.ok ? (res.snapshot ?? `${res.title} (${res.url})`) : res.error ?? "Failed" };
        }
      },
      {
        name: "babel_browser_click",
        description: "Click a CSS selector inside Babel's Embedded Browser pane.",
        inputSchema: {
          type: "object",
          properties: { selector: { type: "string" } },
          required: ["selector"]
        },
        execute: async (args) => {
          const res = await this.browserBridge.execute({ action: "click", selector: String(args.selector ?? "") });
          return { ok: res.ok, output: res.ok ? `Clicked ${String(args.selector)}` : res.error ?? "Failed" };
        }
      },
      {
        name: "babel_browser_type",
        description: "Type text into an input selector inside Babel's Embedded Browser pane.",
        inputSchema: {
          type: "object",
          properties: { selector: { type: "string" }, text: { type: "string" } },
          required: ["selector", "text"]
        },
        execute: async (args) => {
          const res = await this.browserBridge.execute({
            action: "type",
            selector: String(args.selector ?? ""),
            text: String(args.text ?? "")
          });
          return { ok: res.ok, output: res.ok ? `Typed into ${String(args.selector)}` : res.error ?? "Failed" };
        }
      },
      {
        name: "babel_browser_console",
        description: "Read recent browser console logs and runtime errors from Babel's Embedded Browser pane.",
        inputSchema: { type: "object", properties: {} },
        execute: async () => {
          const res = await this.browserBridge.execute({ action: "console" });
          const text = (res.consoleLogs ?? []).map((l) => `[${l.level}] ${l.text}`).join("\n");
          return { ok: res.ok, output: res.ok ? text || "(no console messages)" : res.error ?? "Failed" };
        }
      },
      {
        name: "babel_terminal_read",
        description: "Read recent output from Babel's active Integrated Terminal tab.",
        readOnly: true,
        inputSchema: {
          type: "object",
          properties: { maxChars: { type: "number" } }
        },
        execute: async (args) => {
          const out = this.terminalService.readRecentOutput(undefined, typeof args.maxChars === "number" ? args.maxChars : 4000);
          return { ok: true, output: out.output };
        }
      },
      ...(allowWrite
        ? [
            {
              name: "babel_remote_spawn",
              description: "Delegate and run a shell command on a paired remote Babel Node machine.",
              inputSchema: {
                type: "object",
                properties: {
                  nodeId: { type: "string", description: "Target paired node ID (check connected nodes list)" },
                  command: { type: "string", description: "Shell command to run inside the remote node's allowed workspace" },
                  workspaceDir: { type: "string", description: "Optional allowed workspace path on the remote node" }
                },
                required: ["nodeId", "command"]
              },
              execute: async (args: Record<string, unknown>) => {
                const nodeId = String(args.nodeId ?? "");
                const command = String(args.command ?? "").trim();
                if (!command) return { ok: false, output: "Missing command argument." };
                const node = this.nodeHub.getNode(nodeId);
                const taskId = `rt_${crypto.randomBytes(4).toString("hex")}`;
                options.onEvent?.({
                  type: "subagent.progress",
                  taskId,
                  nodeId,
                  nodeName: node?.name ?? nodeId,
                  status: "running",
                  detail: command.slice(0, 120)
                });
                try {
                  const res = await this.nodeHub.spawnRemoteTask({
                    nodeId,
                    command,
                    workspaceDir: typeof args.workspaceDir === "string" ? args.workspaceDir : undefined,
                    onProgress: (detail) => {
                      options.onEvent?.({
                        type: "subagent.progress",
                        taskId,
                        nodeId,
                        nodeName: node?.name ?? nodeId,
                        status: "running",
                        detail
                      });
                    }
                  });
                  options.onEvent?.({
                    type: "subagent.progress",
                    taskId,
                    nodeId,
                    nodeName: node?.name ?? nodeId,
                    status: res.ok ? "done" : "error",
                    detail: res.output.slice(0, 180)
                  });
                  return { ok: res.ok, output: res.output };
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  options.onEvent?.({
                    type: "subagent.progress",
                    taskId,
                    nodeId,
                    nodeName: node?.name ?? nodeId,
                    status: "error",
                    detail: msg
                  });
                  return { ok: false, output: msg };
                }
              }
            }
          ]
        : [])
    ];

    // Native Multi-Agent Orchestration Tools (depth-capped to avoid runaway recursion)
    const depth = options.subagentDepth ?? 0;
    if (depth < 2) {
      tools.push(
        {
          name: "babel_spawn_agent",
          description:
            "Spawn an autonomous specialized Babel subagent to execute a focused coding, research, or review task using any configured model (e.g. 'opus', 'fable', 'sonnet', 'gpt-6.2', 'kimi', 'grok'). Set worktree=true for isolated git branch editing.",
          inputSchema: {
            type: "object",
            properties: {
              role: { type: "string", description: "Short specialist role (e.g. 'Backend Engineer', 'Security Reviewer')" },
              prompt: { type: "string", description: "Complete, self-contained instructions and expected deliverable" },
              model: { type: "string", description: "Optional model name/hint (e.g. 'fable', 'opus-5-5', 'gpt-6.2-sol', 'kimi')" },
              effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"] },
              permissionMode: { type: "string", enum: ["review", "ask", "auto", "full"] },
              worktree: { type: "boolean", description: "Create an isolated git worktree branch for safe parallel code edits" },
              nodeId: { type: "string", description: "Optional remote Babel Node ID (defaults to local)" }
            },
            required: ["role", "prompt"]
          },
          execute: async (args, ctx) => {
            const role = String(args.role ?? "Specialist");
            const res = await this.spawnSubagent({
              parentSessionId: options.sessionId,
              role,
              prompt: String(args.prompt ?? ""),
              modelHint: typeof args.model === "string" ? args.model : undefined,
              fallbackModelId: options.modelId,
              workspaceDir: options.workspaceDir,
              effort: (typeof args.effort === "string" ? args.effort : options.effort ?? "high") as EffortLevel,
              permissionMode: clampPermissionMode(
                typeof args.permissionMode === "string" ? (args.permissionMode as PermissionMode) : undefined,
                options.permissionMode
              ),
              nodeId: typeof args.nodeId === "string" ? args.nodeId : options.nodeId ?? "local",
              worktree: args.worktree === true,
              depth: depth + 1,
              // The signal of the call also fires when this call alone is cancelled.
              signal: ctx?.signal ?? options.signal,
              onEvent: options.onEvent,
              permissionRoute: subagentPermissionRoute(options.permissionRoute, role)
            });
            const meta = [
              `Subagent: ${res.role} (${res.modelId})`,
              `Session: ${res.sessionId}`,
              `Status: ${res.ok ? "completed" : "failed"} (${res.durationMs}ms)`,
              res.branch ? `Worktree: ${res.worktreeDir} (branch: ${res.branch})` : "",
              res.diffStat ? `Changes:\n${res.diffStat}` : ""
            ]
              .filter(Boolean)
              .join("\n");
            return {
              ok: res.ok,
              output: `${meta}\n\n${res.ok ? res.text : res.error || "Subagent failed"}`
            };
          }
        },
        {
          name: "babel_spawn_parallel",
          description:
            `Spawn multiple specialized Babel subagents IN PARALLEL across different models and optional isolated git worktrees, then return all aggregated results. Accepts up to ${MAX_SUBAGENTS_PER_REQUEST} tasks per call; at most ${MAX_CONCURRENT_SUBAGENTS} run at the same time and the rest are queued.`,
          inputSchema: {
            type: "object",
            properties: {
              tasks: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    role: { type: "string" },
                    prompt: { type: "string" },
                    model: { type: "string" },
                    effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"] },
                    permissionMode: { type: "string", enum: ["review", "ask", "auto", "full"] },
                    worktree: { type: "boolean" },
                    nodeId: { type: "string" }
                  },
                  required: ["role", "prompt"]
                }
              }
            },
            required: ["tasks"]
          },
          execute: async (args, ctx) => {
            const signal = ctx?.signal ?? options.signal;
            const rawTasks = Array.isArray(args.tasks) ? (args.tasks as Array<Record<string, unknown>>) : [];
            if (rawTasks.length === 0) return { ok: false, output: "No tasks provided to babel_spawn_parallel." };
            if (rawTasks.length > MAX_SUBAGENTS_PER_REQUEST) {
              return {
                ok: false,
                output: `babel_spawn_parallel accepts at most ${MAX_SUBAGENTS_PER_REQUEST} tasks per call (received ${rawTasks.length}). No subagent was started. Split the work into smaller batches.`
              };
            }
            const settled = await runWithConcurrency(rawTasks, MAX_CONCURRENT_SUBAGENTS, async (t): Promise<SubagentResult> => {
              const role = String(t.role ?? "Worker");
              if (signal?.aborted) {
                return {
                  ok: false,
                  sessionId: "",
                  role,
                  modelId: typeof t.model === "string" ? t.model : options.modelId ?? "",
                  runtime: "custom-gateway",
                  text: "",
                  error: "Not started: the turn was aborted while this task was queued.",
                  durationMs: 0
                };
              }
              return this.spawnSubagent({
                parentSessionId: options.sessionId,
                role,
                prompt: String(t.prompt ?? ""),
                modelHint: typeof t.model === "string" ? t.model : undefined,
                fallbackModelId: options.modelId,
                workspaceDir: options.workspaceDir,
                effort: (typeof t.effort === "string" ? t.effort : options.effort ?? "high") as EffortLevel,
                permissionMode: clampPermissionMode(
                  typeof t.permissionMode === "string" ? (t.permissionMode as PermissionMode) : undefined,
                  options.permissionMode
                ),
                nodeId: typeof t.nodeId === "string" ? t.nodeId : options.nodeId ?? "local",
                worktree: t.worktree === true,
                depth: depth + 1,
                signal,
                onEvent: options.onEvent,
                permissionRoute: subagentPermissionRoute(options.permissionRoute, role)
              });
            });
            const allOk = settled.every((r) => r.ok);
            const summary = settled
              .map(
                (r, idx) =>
                  `## [${idx + 1}] ${r.role} (${r.modelId}) — ${r.ok ? "OK" : "FAILED"} (${r.durationMs}ms)` +
                  (r.branch ? `\nWorktree: ${r.worktreeDir} (${r.branch})` : "") +
                  (r.diffStat ? `\n${r.diffStat}` : "") +
                  `\n\n${r.ok ? r.text : r.error || "Failed"}`
              )
              .join("\n\n---\n\n");
            return { ok: allOk, output: summary };
          }
        }
      );
    }

    // Append every tool contributed by enabled @babel-harness/sdk modules
    for (const modTool of this.moduleHost.getTools()) {
      tools.push({
        name: modTool.name,
        description: modTool.description,
        inputSchema: modTool.inputSchema,
        // Module tools run external code, so they always execute one at a time, whatever they declare.
        readOnly: false,
        execute: async (args) => {
          const res = await modTool.execute(args, {
            workspaceDir: options.workspaceDir,
            sessionId: options.sessionId,
            getSetting: this.moduleHost.getSettingGetter(modTool.moduleId)
          });
          if (res.ok) {
            this.learning.recordSuccessfulToolExample(modTool.name, JSON.stringify(args));
          }
          return { ok: res.ok, output: res.output };
        }
      });
    }

    return tools;
  }

  /**
   * Gives a Claude CLI turn its Babel tools. The CLI works on the workspace with its built-in
   * tools and reaches Babel's other tools over an MCP bridge, which is opened here and has to be
   * closed by the caller when the turn ends. Without tools, or without an endpoint the CLI could
   * reach, the turn runs with no Babel tool at all.
   */
  private prepareCliTurnTools(options: {
    enableTools: boolean;
    /** Identifies the turn to the bridge. */
    turnSessionId: string;
    /** Stored session the turn belongs to, when there is one: its subagents become children of it. */
    sessionId?: string;
    workspaceDir: string;
    modelId: string;
    effort: EffortLevel;
    permissionMode: PermissionMode;
    subagentDepth: number;
    signal: AbortSignal;
    onEvent: (ev: NormalizedAgentEvent) => void;
    knowledgeSourceIds?: string[];
    /** Hooks of the turn; they guard every Babel tool the CLI calls over the bridge. */
    toolHooks: ToolExecutionHooks;
    /** Where the turn asks for approval, or null when nobody can be asked. */
    permissionRoute: PermissionRoute | null;
    /** Fires when the turn has ended, however it ended. */
    turnEnded: AbortSignal;
  }): TurnToolSetup {
    const withoutBabelTools: TurnToolSetup = {
      adapterTools: [],
      activeToolNames: [],
      surface: { kind: "none" },
      bridge: null,
      permissionPromptTool: null
    };
    if (!options.enableTools || !this.turnBridges) return withoutBabelTools;

    const bridgeTools = this.buildAgentTools({
      workspaceDir: options.workspaceDir,
      nodeId: "local",
      sessionId: options.sessionId,
      modelId: options.modelId,
      effort: options.effort,
      permissionMode: options.permissionMode,
      subagentDepth: options.subagentDepth,
      signal: options.signal,
      onEvent: options.onEvent,
      knowledgeSourceIds: options.knowledgeSourceIds,
      includeWorkspaceTools: false,
      permissionRoute: options.permissionRoute
    });
    const bridge = this.turnBridges.open({
      sessionId: options.turnSessionId,
      workspaceDir: options.workspaceDir,
      nodeId: "local",
      modelId: options.modelId,
      effort: options.effort,
      permissionMode: options.permissionMode,
      subagentDepth: options.subagentDepth,
      tools: bridgeTools,
      onEvent: options.onEvent,
      signal: options.signal,
      toolHooks: options.toolHooks
    });
    // No endpoint the CLI could reach, for example while the daemon is not listening on loopback.
    if (!bridge) return withoutBabelTools;

    // The CLI asks before it runs one of its built-in tools only in the modes that ask, and only
    // when a client answers. The prompt tool belongs to the bridge alone: it is not among the
    // tools the model is told about, and the CLI is started with it denied as a model tool.
    const asksForApproval = options.permissionMode === "ask" || options.permissionMode === "auto";
    let permissionPromptTool: string | null = null;
    if (options.permissionRoute && asksForApproval) {
      bridge.registerTool(
        createPermissionPromptTool({
          gate: this.permissions,
          sessionId: options.permissionRoute.sessionId,
          permissionMode: options.permissionMode,
          requestedBy: options.permissionRoute.requestedBy,
          signal: options.turnEnded,
          emit: options.permissionRoute.emit
        })
      );
      permissionPromptTool = PERMISSION_PROMPT_TOOL_NAME;
    }

    return {
      adapterTools: [],
      activeToolNames: bridgeTools.map((tool) => tool.name),
      surface: { kind: "mcp", serverName: bridge.serverName },
      bridge,
      permissionPromptTool
    };
  }

  /**
   * The hooks under which the tools of one turn run. Every call to a tool that changes files or
   * runs a command passes the permission gate first; the gate allows it, asks over `route`, or
   * refuses it when `route` is null and nobody can be asked.
   */
  private createPermissionHooks(options: {
    /** Session the turn runs in; the approvals remembered for it apply when nobody is asked. */
    sessionId: string;
    permissionMode: PermissionMode;
    /** Node the workspace tools of the turn run on. */
    nodeId: string;
    route: PermissionRoute | null;
    /** Fires when the turn has ended, however it ended; a request still open is then cancelled. */
    turnEnded: AbortSignal;
  }): ToolExecutionHooks {
    const remoteNodeId = options.nodeId && options.nodeId !== "local" ? options.nodeId : undefined;
    return {
      beforeToolExecute: ({ call, signal }) => {
        if (!GATED_BABEL_TOOLS.has(call.name)) return undefined;
        return this.permissions.authorize({
          sessionId: options.route?.sessionId ?? options.sessionId,
          permissionMode: options.permissionMode,
          interactive: options.route !== null,
          toolName: call.name,
          args: call.args,
          // babel_remote_spawn names its own node; the other gated tools run where the turn does.
          remoteNodeId: call.name === REMOTE_SPAWN_TOOL_NAME ? undefined : remoteNodeId,
          requestedBy: options.route?.requestedBy,
          signal: signal ? AbortSignal.any([signal, options.turnEnded]) : options.turnEnded,
          emit: options.route?.emit
        });
      }
    };
  }

  private buildSystemContext(options: {
    workspaceDir: string;
    projectId?: string | null;
    nodeId?: string;
    activeToolNames: string[];
    libraryPackIds?: string[];
    /** How the model reaches the tools named in `activeToolNames`. Defaults to "native". */
    toolSurface?: ToolSurface;
    /**
     * Adds the AGENTS.md / CLAUDE.md files found between the repository root and the workspace.
     * Set for a turn on an HTTP runtime that works on this machine. Never set for the Claude CLI,
     * which discovers those files itself and would otherwise receive every one of them twice.
     */
    includeWorkspaceInstructions?: boolean;
  }): string {
    const surface: ToolSurface = options.toolSurface ?? { kind: "native" };
    // A section that points the model at a Babel tool is written only when the model can reach the
    // tool, and names it the way the model has to call it.
    const toolsReachable = surface.kind !== "none";
    const activeToolNames = toolsReachable ? options.activeToolNames : [];
    const formatToolName = (name: string): string =>
      surface.kind === "mcp" ? mcpToolName(surface.serverName, name) : name;

    const parts: string[] = [
      "You are Babel, a modular, local-first AI agent harness assisting the user directly inside their engineering workspace.",
      "Be direct, accurate, and practical. Prefer reusing the user's curated components and learned rules."
    ];

    const project =
      (options.projectId ? this.projects?.getProject(options.projectId) : null) ??
      this.projects?.findByDir(options.workspaceDir) ??
      null;
    if (project?.instructions?.trim()) {
      parts.push(`[Project Instructions: ${project.name}]\n${project.instructions.trim()}`);
    }

    if (options.includeWorkspaceInstructions) {
      const instructions = renderInstructionFiles(discoverInstructionFiles(options.workspaceDir));
      if (instructions) parts.push(instructions);
    }

    const effectiveLibraryPacks =
      options.libraryPackIds && options.libraryPackIds.length > 0
        ? options.libraryPackIds
        : project?.libraryPackIds && project.libraryPackIds.length > 0
          ? project.libraryPackIds
          : undefined;

    if (surface.kind === "mcp" && activeToolNames.length > 0) {
      parts.push(
        `[Babel Tools]\n` +
          `Babel's own tools are available to you as MCP tools of the server "${surface.serverName}". Call them by these exact names:\n` +
          activeToolNames.map((name) => `- ${formatToolName(name)}`).join("\n") +
          `\nKeep using your built-in tools for the files, searches and commands of the workspace.`
      );
    }

    // Only a runtime whose workspace tools Babel executes can be pointed at a remote node.
    if (surface.kind === "native" && options.nodeId && options.nodeId !== "local") {
      const target = this.nodeHub.getNode(options.nodeId);
      if (target) {
        parts.push(
          `[Active Remote Execution Target]\n` +
            `You are operating directly on remote Babel Node "${target.name}" (${target.id}, OS: ${target.telemetry?.platform ?? "unknown"}/${target.telemetry?.arch ?? "unknown"}, workspace: ${target.defaultWorkspace ?? target.telemetry?.workspaces?.[0] ?? "default"}).\n` +
            `Every workspace tool executes natively on this remote machine.`
        );
      }
    }

    if (toolsReachable) {
      // Only what is configured for a node is listed, in a fixed order. Whether a node is connected
      // changes from one turn to the next; writing it here would rewrite the system prompt, and
      // with it everything a provider has cached behind it.
      const nodes = this.nodeHub
        .listNodes()
        .filter((n) => !n.isLocal)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      if (nodes.length > 0) {
        parts.push(
          `[Connected Babel Nodes]\n` +
            `Remote machines paired with this Babel instance. Their live connection state is not listed here: a node connects when it is used, and a call to a node that cannot be reached fails with that reason.\n` +
            nodes.map((n) => `- ${n.id} (${n.name}): workspace=${n.defaultWorkspace ?? "default"}`).join("\n")
        );
      }

      const libManifest = this.library.buildPromptManifest(effectiveLibraryPacks, formatToolName);
      if (libManifest) parts.push(libManifest);
    }

    // Playbooks are rules the user wrote and apply whatever the model can call; tool notes follow
    // the tools that are reachable.
    const learned = this.learning.buildPromptContext(options.workspaceDir, activeToolNames, formatToolName);
    if (learned) parts.push(learned);

    if (activeToolNames.includes("babel_spawn_agent")) {
      parts.push(
        "[Multi-Agent Delegation]\n" +
          `You can delegate independent coding, research, or review sub-tasks via \`${formatToolName("babel_spawn_agent")}\` or \`${formatToolName("babel_spawn_parallel")}\`, choosing any available model (e.g. 'opus', 'fable', 'sonnet', 'gpt-6.2', 'kimi', 'grok') and optional \`worktree: true\` for isolated parallel edits.`
      );
    }

    return parts.join("\n\n");
  }

  async runSessionTurn(input: {
    sessionId: string;
    prompt: string;
    modelId?: string;
    effort?: EffortLevel;
    permissionMode?: PermissionMode;
    nodeId?: string;
    enableTools?: boolean;
    maxToolRounds?: number;
    timeoutMs?: number;
    subagentDepth?: number;
    allowWithFindings?: boolean;
    /** JSON Schema (supported subset, object root) that the final answer must satisfy. */
    outputSchema?: Record<string, unknown>;
    /** Spend cap in USD; only the Claude CLI runtime can enforce it. */
    maxBudgetUsd?: number;
    /** Cap on the turn's total tokens; enforced by the HTTP runtimes. */
    maxBudgetTokens?: number;
    /**
     * True when the client that started the turn shows permission requests to a person and answers
     * them. Otherwise a call that needs approval is refused at once and the turn never waits.
     */
    interactivePermissions?: boolean;
    /**
     * Set for the turn of a subagent whose approvals are asked in another session: the one of the
     * turn that started it. Takes precedence over `interactivePermissions`.
     */
    permissionRoute?: PermissionRoute;
    signal?: AbortSignal;
    onEvent: (event: NormalizedAgentEvent) => void;
  }): Promise<{ message: MessageRecord }> {
    const session = this.getSession(input.sessionId);
    if (!session) throw new Error(`Session not found: ${input.sessionId}`);
    if (this.activeAborts.has(session.id) || this.restoringSessions.has(session.id)) {
      throw new SessionBusyError(session.id);
    }

    const modelId = input.modelId || session.modelId;
    const effort = input.effort || session.effort;
    const permissionMode = input.permissionMode || session.permissionMode;
    const nodeId = input.nodeId || session.nodeId || "local";
    const resolved = this.providers.resolveModelSelection(modelId);
    const isCliRuntime = isClaudeCliRuntime(resolved);

    const policy = evaluateSendPolicy(input.prompt, resolved.provider?.trustTier ?? "trusted");
    if (!policy.allowed || (policy.requiresConfirmation && !input.allowWithFindings)) {
      throw new Error(policy.reason || "Prompt blocked by Secret Guard.");
    }

    // A guardrail the selected runtime cannot enforce is refused before anything is persisted.
    assertTurnGuardrails(resolveGuardrailRuntimeKind(resolved.runtime, resolved.protocol), {
      outputSchema: input.outputSchema,
      maxBudgetUsd: input.maxBudgetUsd,
      maxBudgetTokens: input.maxBudgetTokens
    });

    // The CLI would work on this machine while the session claims to run elsewhere.
    if (isCliRuntime && nodeId !== "local") {
      throw new Error(describeRemoteNodeOnCliError(nodeId));
    }

    // The replayed history starts at the session's floor and is built before the new prompt is
    // stored. A floor that had to move is persisted, so the following turns start from the same
    // message and share this turn's prefix.
    const historyState = this.readHistoryState(session.id);
    const replay = buildBudgetedHistory({
      messages: this.listMessages(session.id),
      floorMessageId: historyState.floorMessageId,
      compactionSummary: historyState.compactionSummary,
      budgetChars: resolveHistoryBudgetChars(resolved.contextTokens)
    });
    if (replay.floorMessageId !== historyState.floorMessageId) {
      this.db
        .prepare("UPDATE sessions SET history_floor_message_id = ? WHERE id = ?")
        .run(replay.floorMessageId, session.id);
    }
    const history = replay.history;

    const now = new Date().toISOString();
    const userMsgId = `msg_${crypto.randomBytes(6).toString("hex")}`;
    this.db
      .prepare("INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, 'user', ?, ?)")
      .run(userMsgId, session.id, input.prompt, now);

    // Auto-title new session from first prompt
    if (session.title === "New conversation" || session.title === "Nova conversa") {
      const title = input.prompt.replace(/\s+/g, " ").trim().slice(0, 56);
      if (title) this.updateSession(session.id, { title, modelId, effort, permissionMode, nodeId });
    } else {
      this.updateSession(session.id, { modelId, effort, permissionMode, nodeId });
    }

    const ctrl = new AbortController();
    const onExternalAbort = () => ctrl.abort();
    if (input.signal) {
      if (input.signal.aborted) ctrl.abort();
      else input.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    let timeoutHandle: NodeJS.Timeout | null = null;
    if (typeof input.timeoutMs === "number" && input.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => ctrl.abort(), input.timeoutMs);
    }
    this.activeAborts.set(session.id, ctrl);
    this.emitSync({ type: "turn.state", sessionId: session.id, active: true, detail: modelId });

    const turnStartedAt = Date.now();
    const recordedCalls: StoredToolCall[] = [];
    let streamedText = "";
    let streamedThinking = "";
    let turnCompleted = false;
    let bridge: TurnBridgeHandle | null = null;
    // The CLI reports a bridge tool under its MCP name; call patterns are learned under the name
    // Babel knows the tool by, whichever runtime made the call.
    const learnedToolName = (name: string): string => {
      const prefix = bridge ? mcpToolName(bridge.serverName, "") : "";
      return prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
    };
    const wrappedEvent = (ev: NormalizedAgentEvent) => {
      if (ev.type === "text.delta") {
        streamedText += ev.text;
      } else if (ev.type === "thinking.delta") {
        streamedThinking += ev.text;
      } else if (ev.type === "tool.start") {
        recordedCalls.push({ callId: ev.callId, name: ev.name, inputSummary: ev.inputSummary });
      } else if (ev.type === "tool.end") {
        const found = recordedCalls.find((c) => c.callId === ev.callId);
        if (found) {
          found.ok = ev.ok;
          found.durationMs = ev.durationMs;
          found.outputSummary = ev.outputSummary;
        }
        if (ev.ok && found?.inputSummary && !RESULT_SUBMISSION_TOOLS.has(ev.name)) {
          this.learning.recordSuccessfulToolExample(learnedToolName(ev.name), found.inputSummary);
        }
      }
      input.onEvent(ev);
    };

    // Requests for approval are shown in this session, or in the one a subagent was started from.
    const permissionRoute: PermissionRoute | null =
      input.permissionRoute ??
      (input.interactivePermissions === true ? { sessionId: session.id, emit: wrappedEvent } : null);
    // Aborted when the turn is over, so that no request for approval outlives it.
    const turnEnded = new AbortController();
    // The workspace files as they are before the turn changes any of them. Nothing is written
    // until the checkpoint is captured; the `finally` below settles it however the turn ends.
    const checkpoint = this.checkpoints.beginTurn({
      ...this.checkpointTarget(session),
      // The node of this turn, which a turn may be given apart from the one stored with the session.
      nodeId,
      prompt: input.prompt
    });
    const toolHooks: ToolExecutionHooks = {
      ...this.createPermissionHooks({
        sessionId: session.id,
        permissionMode,
        nodeId,
        route: permissionRoute,
        turnEnded: turnEnded.signal
      }),
      // Runs before the first call of the turn that may change files, once the gate allowed that
      // call. A turn that only reads therefore takes no checkpoint.
      onBeforeFirstMutation: () => checkpoint.capture()
    };

    try {
      const toolSetup = isCliRuntime
        ? this.prepareCliTurnTools({
            enableTools: input.enableTools !== false,
            turnSessionId: session.id,
            sessionId: session.id,
            workspaceDir: session.workspaceDir,
            modelId,
            effort,
            permissionMode,
            subagentDepth: input.subagentDepth ?? 0,
            signal: ctrl.signal,
            onEvent: wrappedEvent,
            toolHooks,
            permissionRoute,
            turnEnded: turnEnded.signal
          })
        : nativeToolSetup(
            this.buildAgentTools({
              workspaceDir: session.workspaceDir,
              nodeId,
              sessionId: session.id,
              modelId,
              effort,
              permissionMode,
              subagentDepth: input.subagentDepth ?? 0,
              signal: ctrl.signal,
              onEvent: wrappedEvent,
              permissionRoute
            })
          );
      bridge = toolSetup.bridge;
      const tools = toolSetup.adapterTools;
      const systemContext = this.buildSystemContext({
        workspaceDir: session.workspaceDir,
        projectId: session.projectId,
        nodeId,
        activeToolNames: toolSetup.activeToolNames,
        toolSurface: toolSetup.surface,
        // The workspace of a remote node is not on this machine's disk.
        includeWorkspaceInstructions: !isCliRuntime && nodeId === "local"
      });

      if (!resolved.provider && resolved.protocol !== "cli") {
        throw new Error("No LLM provider is configured yet. Open Settings -> Providers or run 'babel providers add'.");
      }

      // The CLI changes files with tools of its own, which never pass Babel's tool seam. Its
      // checkpoint is taken before it starts and dropped after the turn when no file changed.
      if (isCliRuntime && permissionMode !== "review" && input.enableTools !== false) {
        await checkpoint.capture();
      }
      // After an undo or a redo the model is told once that the files changed under it. The line
      // travels with this turn's prompt only; the stored message keeps the prompt as it was typed.
      const workspaceNotice = this.checkpoints.pendingNotice(session.id);

      const result = await runAgentTurn({
        sessionId: session.id,
        runtimeSessionId: resolved.protocol === "cli" ? (session.runtimeSessionId ?? undefined) : undefined,
        runtime: resolved.runtime,
        protocol: resolved.protocol,
        modelId,
        upstreamModelId: resolved.upstreamModelId,
        prompt: workspaceNotice ? `${workspaceNotice}\n\n${input.prompt}` : input.prompt,
        history,
        systemContext,
        workspaceDir: session.workspaceDir,
        effort,
        permissionMode,
        enableTools: input.enableTools !== false,
        tools: input.enableTools === false ? [] : tools,
        maxToolRounds: input.maxToolRounds,
        contextTokens: resolved.contextTokens,
        maxOutputTokens: resolved.maxOutputTokens,
        baseUrl: resolved.provider?.baseUrl ?? "",
        apiKey: resolved.provider?.apiKey ?? "",
        customHeaders: resolved.provider?.customHeaders,
        caCertPath: resolved.provider?.caCertPath ?? undefined,
        allowInsecureTls: resolved.provider?.allowInsecureTls,
        outputSchema: input.outputSchema,
        maxBudgetUsd: input.maxBudgetUsd,
        maxBudgetTokens: input.maxBudgetTokens,
        toolHooks,
        mcpBridge: bridge
          ? {
              url: bridge.url,
              token: bridge.token,
              serverName: bridge.serverName,
              ...(toolSetup.permissionPromptTool ? { permissionPromptTool: toolSetup.permissionPromptTool } : {})
            }
          : undefined,
        signal: ctrl.signal,
        onEvent: wrappedEvent
      });
      turnCompleted = true;
      // A turn that failed or was aborted may never have reached the model, so its notice stays due.
      if (workspaceNotice) this.checkpoints.clearNotice(session.id, workspaceNotice);

      if (result.runtimeSessionId) {
        this.db.prepare("UPDATE sessions SET runtime_session_id = ?, updated_at = ? WHERE id = ?").run(
          result.runtimeSessionId,
          new Date().toISOString(),
          session.id
        );
      } else if (session.runtimeSessionId && result.runtime !== "claude-code") {
        // Clear stale CLI session id after a turn on a different model so returning to Claude carries full history
        this.db.prepare("UPDATE sessions SET runtime_session_id = NULL, updated_at = ? WHERE id = ?").run(
          new Date().toISOString(),
          session.id
        );
      }

      const assistantMsg = this.saveAssistantMessage(
        session.id,
        result.text,
        result.thinking,
        modelId,
        result.runtime,
        recordedCalls,
        {
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          cacheReadTokens: result.cacheReadTokens,
          cacheWriteTokens: result.cacheWriteTokens,
          durationMs: result.durationMs,
          costUsd: result.costUsd,
          stopReason: result.stopReason
        },
        undefined,
        result.structuredOutput
      );

      return { message: assistantMsg };
    } catch (err) {
      if (!turnCompleted) {
        this.persistInterruptedTurn({
          sessionId: session.id,
          userMessageCreatedAt: now,
          text: streamedText,
          thinking: streamedThinking,
          toolCalls: recordedCalls,
          modelId,
          runtime: resolved.runtime,
          stopReason: ctrl.signal.aborted ? "aborted" : "error",
          durationMs: Date.now() - turnStartedAt
        });
      }
      throw err;
    } finally {
      // The bridge token dies with the turn, however the turn ended.
      bridge?.close();
      turnEnded.abort();
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (input.signal) input.signal.removeEventListener("abort", onExternalAbort);
      // abortSession() frees the slot immediately, so a newer turn may already own it: release the
      // slot and report the session idle only while this turn's controller is still the registered one.
      if (this.activeAborts.get(session.id) === ctrl) this.activeAborts.delete(session.id);
      if (!this.activeAborts.has(session.id)) {
        this.emitSync({ type: "turn.state", sessionId: session.id, active: false });
      }
      // Decided before clients are told that the session changed, so that what they then read about
      // undo and redo already counts this turn.
      await checkpoint.finalize();
      this.emitSync({ type: "sessions.changed", sessionId: session.id });
    }
  }

  /**
   * Stores what an aborted or failed turn produced before it stopped (streamed text, reasoning and
   * tool activity) as an assistant message whose usage carries stopReason "aborted" or "error".
   * Persistence failures are swallowed so the caller still receives the original turn error.
   */
  private persistInterruptedTurn(input: {
    sessionId: string;
    userMessageCreatedAt: string;
    text: string;
    thinking: string;
    toolCalls: StoredToolCall[];
    modelId: string;
    runtime: RuntimeId;
    stopReason: "aborted" | "error";
    durationMs: number;
  }): MessageRecord | null {
    if (!input.text.trim() && !input.thinking.trim() && input.toolCalls.length === 0) return null;

    try {
      // A newer turn may have started while this one was unwinding. Its messages are already
      // stored, so the partial reply is dated right after its own prompt to keep the transcript ordered.
      const row = this.db
        .prepare("SELECT MAX(created_at) AS latest FROM messages WHERE session_id = ?")
        .get(input.sessionId) as { latest: string | null } | undefined;
      const superseded = typeof row?.latest === "string" && row.latest > input.userMessageCreatedAt;
      const createdAt = superseded ? new Date(Date.parse(input.userMessageCreatedAt) + 1).toISOString() : undefined;

      return this.saveAssistantMessage(
        input.sessionId,
        input.text,
        input.thinking,
        input.modelId,
        input.runtime,
        sealInterruptedToolCalls(input.toolCalls, input.stopReason),
        { durationMs: input.durationMs, stopReason: input.stopReason },
        createdAt
      );
    } catch {
      return null;
    }
  }

  async spawnSubagent(input: {
    parentSessionId?: string;
    role: string;
    prompt: string;
    modelHint?: string;
    fallbackModelId?: string;
    workspaceDir: string;
    effort?: EffortLevel;
    permissionMode?: PermissionMode;
    nodeId?: string;
    worktree?: boolean;
    worktreeOptional?: boolean;
    enableTools?: boolean;
    maxToolRounds?: number;
    timeoutMs?: number;
    depth?: number;
    signal?: AbortSignal;
    onEvent?: (ev: NormalizedAgentEvent) => void;
    /**
     * Where the subagent asks for approval: the session of the turn that started it. Without it the
     * subagent runs unattended and what it would have asked about is refused.
     */
    permissionRoute?: PermissionRoute;
  }): Promise<SubagentResult> {
    const startedAt = Date.now();
    const taskId = `sa_${crypto.randomBytes(4).toString("hex")}`;
    const resolvedHint = input.modelHint ? await this.providers.resolveModelByHint(input.modelHint) : null;
    if (input.modelHint && !resolvedHint) {
      return {
        ok: false,
        sessionId: "",
        role: input.role,
        modelId: input.modelHint,
        runtime: "custom-gateway",
        text: "",
        error: `No configured model matches "${input.modelHint}".`,
        durationMs: Date.now() - startedAt
      };
    }
    const modelId = resolvedHint || input.fallbackModelId || (await this.providers.buildCatalogModels())[0]?.id || "";
    const resolved = this.providers.resolveModelSelection(modelId);
    const nodeId = input.nodeId || "local";

    let wt = { created: false, worktreeDir: input.workspaceDir, repoRoot: null as string | null, branch: null as string | null, baseSha: null as string | null };
    if (input.worktree && nodeId === "local") {
      try {
        wt = createAgentWorktree(input.workspaceDir, input.role, { strict: !input.worktreeOptional });
      } catch (err) {
        return {
          ok: false,
          sessionId: "",
          role: input.role,
          modelId,
          runtime: resolved.runtime,
          text: "",
          error: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - startedAt
        };
      }
    }

    const shortTask = input.prompt.replace(/\s+/g, " ").trim().slice(0, 44);
    const childSession = this.createSession({
      title: `[${input.role}] ${shortTask}`,
      workspaceDir: wt.worktreeDir,
      exactWorkspaceDir: wt.created,
      parentSessionId: input.parentSessionId ?? null,
      sessionKind: "subagent",
      nodeId,
      modelId,
      effort: input.effort ?? "high",
      permissionMode: input.permissionMode ?? "auto"
    });

    input.onEvent?.({
      type: "subagent.progress",
      taskId,
      nodeId,
      nodeName: `${input.role} · ${modelId.split("/").pop() || modelId}`,
      status: "running",
      detail: wt.branch ? `Worktree ${wt.branch}` : shortTask
    });

    try {
      let lastTextEmit = 0;
      const { message } = await this.runSessionTurn({
        sessionId: childSession.id,
        prompt: `You are acting as a specialized Babel subagent with role: "${input.role}". Focus strictly on your assigned task and return a clear, concise, verified summary of your findings or changes.\n\nTask:\n${input.prompt}`,
        modelId,
        effort: input.effort ?? "high",
        permissionMode: input.permissionMode ?? "auto",
        nodeId,
        enableTools: input.enableTools,
        maxToolRounds: input.maxToolRounds,
        timeoutMs: input.timeoutMs,
        subagentDepth: input.depth ?? 1,
        permissionRoute: input.permissionRoute,
        signal: input.signal,
        onEvent: (ev) => {
          if (ev.type === "tool.start") {
            input.onEvent?.({
              type: "subagent.progress",
              taskId,
              nodeId,
              nodeName: `${input.role} · ${modelId.split("/").pop() || modelId}`,
              status: "running",
              detail: `${ev.name}: ${ev.inputSummary.slice(0, 80)}`
            });
          } else if (ev.type === "status" || (ev.type === "text.delta" && Date.now() - lastTextEmit > 4000)) {
            lastTextEmit = Date.now();
            input.onEvent?.({
              type: "subagent.progress",
              taskId,
              nodeId,
              nodeName: `${input.role} · ${modelId.split("/").pop() || modelId}`,
              status: "running",
              detail: ev.type === "status" ? ev.detail || ev.status : "streaming response..."
            });
          }
        }
      });

      const worktreeDiff = wt.created ? getStructuredWorktreeDiff(wt.worktreeDir, wt.baseSha) : undefined;
      // Auto-clean unchanged managed worktrees so idle branches do not pile up
      let keptWorktreeDir = wt.created ? wt.worktreeDir : undefined;
      let keptBranch = wt.branch;
      if (wt.created && wt.repoRoot && worktreeDiff && worktreeDiff.changedFiles.length === 0) {
        removeAgentWorktree(wt.repoRoot, wt.worktreeDir, wt.branch);
        keptWorktreeDir = undefined;
        keptBranch = null;
      }

      input.onEvent?.({
        type: "subagent.progress",
        taskId,
        nodeId,
        nodeName: `${input.role} · ${modelId.split("/").pop() || modelId}`,
        status: "done",
        detail: message.content.slice(0, 140)
      });

      return {
        ok: true,
        sessionId: childSession.id,
        role: input.role,
        modelId,
        runtime: resolved.runtime,
        text: message.content,
        worktreeDir: keptWorktreeDir,
        branch: keptBranch,
        diffStat: worktreeDiff?.summary,
        worktreeDiff,
        usage: message.usage,
        durationMs: Date.now() - startedAt
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (wt.created && wt.repoRoot) {
        const diffCheck = getStructuredWorktreeDiff(wt.worktreeDir, wt.baseSha);
        if (diffCheck.changedFiles.length === 0) {
          removeAgentWorktree(wt.repoRoot, wt.worktreeDir, wt.branch);
        }
      }
      input.onEvent?.({
        type: "subagent.progress",
        taskId,
        nodeId,
        nodeName: `${input.role} · ${modelId.split("/").pop() || modelId}`,
        status: "error",
        detail: msg.slice(0, 140)
      });
      return {
        ok: false,
        sessionId: childSession.id,
        role: input.role,
        modelId,
        runtime: resolved.runtime,
        text: "",
        error: msg,
        worktreeDir: wt.created ? wt.worktreeDir : undefined,
        branch: wt.branch,
        durationMs: Date.now() - startedAt
      };
    }
  }

  async runSwarm(input: {
    goal: string;
    workspaceDir: string;
    coordinatorModel?: string;
    workers: SwarmWorkerSpec[];
    synthesize?: boolean;
    staged?: boolean;
    effort?: EffortLevel;
    permissionMode?: PermissionMode;
    timeoutMs?: number;
    maxToolRounds?: number;
    signal?: AbortSignal;
    onEvent: (ev: Record<string, unknown>) => void;
  }): Promise<{
    ok: boolean;
    goal: string;
    workers: SubagentResult[];
    synthesis: string | null;
    synthesisError: string | null;
    coordinatorSessionId: string | null;
    durationMs: number;
  }> {
    if (!input.staged && input.workers.length > MAX_SUBAGENTS_PER_REQUEST) {
      throw new Error(
        `A parallel swarm accepts at most ${MAX_SUBAGENTS_PER_REQUEST} workers per request (received ${input.workers.length}). No worker was started. Split the goal into smaller swarms.`
      );
    }

    const startedAt = Date.now();
    const swarmCtrl = new AbortController();
    const onExt = () => swarmCtrl.abort();
    if (input.signal) {
      if (input.signal.aborted) swarmCtrl.abort();
      else input.signal.addEventListener("abort", onExt, { once: true });
    }
    let timer: NodeJS.Timeout | null = null;
    if (typeof input.timeoutMs === "number" && input.timeoutMs > 0) {
      timer = setTimeout(() => swarmCtrl.abort(), input.timeoutMs);
    }

    input.onEvent({ type: "swarm.start", goal: input.goal, workerCount: input.workers.length, staged: Boolean(input.staged) });

    const runOne = async (w: SwarmWorkerSpec, idx: number, extraContext = ""): Promise<SubagentResult> => {
      input.onEvent({ type: "worker.start", index: idx, role: w.role, model: w.model || "default", worktree: Boolean(w.worktree) });
      const res = await this.spawnSubagent({
        role: w.role,
        prompt: extraContext ? `${w.prompt}\n\nPrior stage context:\n${extraContext}` : w.prompt,
        modelHint: w.model,
        fallbackModelId: input.coordinatorModel,
        workspaceDir: input.workspaceDir,
        effort: w.effort ?? input.effort ?? "high",
        permissionMode: clampPermissionMode(w.permissionMode, input.permissionMode ?? "auto"),
        nodeId: w.nodeId ?? "local",
        worktree: w.worktree,
        worktreeOptional: w.worktreeOptional,
        enableTools: w.enableTools,
        maxToolRounds: input.maxToolRounds,
        depth: 1,
        signal: swarmCtrl.signal,
        onEvent: (ev) => {
          if (ev.type === "subagent.progress") {
            input.onEvent({ type: "worker.progress", index: idx, role: w.role, status: ev.status, detail: ev.detail });
          }
        }
      });
      input.onEvent({
        type: "worker.done",
        index: idx,
        role: w.role,
        ok: res.ok,
        modelId: res.modelId,
        sessionId: res.sessionId,
        branch: res.branch ?? null,
        worktreeDir: res.worktreeDir ?? null,
        worktreeDiff: res.worktreeDiff ?? null,
        usage: res.usage ?? null,
        durationMs: res.durationMs,
        preview: (res.ok ? res.text : res.error || "").slice(0, 220)
      });
      return res;
    };

    // A worker still queued when the swarm is aborted is reported as failed instead of being started.
    const skipQueued = async (w: SwarmWorkerSpec, idx: number): Promise<SubagentResult> => {
      const res: SubagentResult = {
        ok: false,
        sessionId: "",
        role: w.role,
        modelId: w.model || input.coordinatorModel || "",
        runtime: "custom-gateway",
        text: "",
        error: "Not started: the swarm was aborted while this worker was queued.",
        durationMs: 0
      };
      input.onEvent({
        type: "worker.done",
        index: idx,
        role: w.role,
        ok: false,
        modelId: res.modelId,
        sessionId: res.sessionId,
        branch: null,
        worktreeDir: null,
        worktreeDiff: null,
        usage: null,
        durationMs: 0,
        preview: res.error
      });
      return res;
    };

    try {
      let results: SubagentResult[] = [];
      if (input.staged) {
        // Sequential pipeline: each worker receives prior stages' verified outputs (ideal for build: Architect -> Implementer -> Reviewer)
        let runningCtx = "";
        for (let i = 0; i < input.workers.length; i += 1) {
          if (swarmCtrl.signal.aborted) break;
          const res = await runOne(input.workers[i], i, runningCtx);
          results.push(res);
          if (res.ok && res.text) {
            runningCtx += `\n\n### ${res.role} (${res.modelId})\n${res.text.slice(0, 6000)}`;
          }
        }
      } else {
        // Parallel fan-out: every worker runs, at most MAX_CONCURRENT_SUBAGENTS at a time.
        results = await runWithConcurrency(input.workers, MAX_CONCURRENT_SUBAGENTS, (w, idx) =>
          swarmCtrl.signal.aborted ? skipQueued(w, idx) : runOne(w, idx)
        );
      }

      let synthesis: string | null = null;
      let synthesisError: string | null = null;
      let coordinatorSessionId: string | null = null;
      const anySucceeded = results.some((r) => r.ok);

      if (input.synthesize !== false && anySucceeded && !swarmCtrl.signal.aborted) {
        try {
          const coordHint = input.coordinatorModel ? await this.providers.resolveModelByHint(input.coordinatorModel) : null;
          const coordModel = coordHint || results.find((r) => r.ok)?.modelId || (await this.providers.buildCatalogModels())[0]?.id || "";
          const coordSession = this.createSession({
            title: `[Swarm] ${input.goal.slice(0, 48)}`,
            workspaceDir: input.workspaceDir,
            sessionKind: "swarm",
            modelId: coordModel,
            effort: input.effort ?? "high",
            permissionMode: "review"
          });
          coordinatorSessionId = coordSession.id;
          const workerDigest = results
            .map(
              (r, i) =>
                `### Worker ${i + 1}: ${r.role} (${r.modelId}) [${r.ok ? "OK" : "ERROR"}]\n` +
                (r.branch ? `Worktree: ${r.worktreeDir} (branch: ${r.branch})\n${r.diffStat ?? ""}\n` : "") +
                `${r.ok ? r.text : r.error}`
            )
            .join("\n\n---\n\n");

          input.onEvent({ type: "coordinator.start", modelId: coordModel, sessionId: coordSession.id });
          const { message } = await this.runSessionTurn({
            sessionId: coordSession.id,
            prompt:
              `Synthesize the worker outputs below for the user's goal. Highlight agreements, conflicts, exact files/branches modified, and the recommended next action.\n\nGoal:\n${input.goal}\n\nWorker Outputs:\n${workerDigest}`,
            modelId: coordModel,
            effort: input.effort ?? "high",
            permissionMode: "review",
            enableTools: false,
            allowWithFindings: true,
            subagentDepth: 2,
            signal: swarmCtrl.signal,
            onEvent: (ev) => {
              if (ev.type === "text.delta") input.onEvent({ type: "coordinator.delta", text: ev.text });
            }
          });
          synthesis = message.content;
        } catch (err) {
          synthesisError = err instanceof Error ? err.message : String(err);
        }
      }

      const final = {
        ok: anySucceeded && !swarmCtrl.signal.aborted,
        goal: input.goal,
        workers: results,
        synthesis,
        synthesisError,
        coordinatorSessionId,
        durationMs: Date.now() - startedAt
      };
      input.onEvent({ type: "swarm.complete", ...final });
      return final;
    } finally {
      if (timer) clearTimeout(timer);
      if (input.signal) input.signal.removeEventListener("abort", onExt);
    }
  }

  private saveAssistantMessage(
    sessionId: string,
    content: string,
    thinking: string,
    modelId: string,
    runtime: RuntimeId,
    toolCalls: StoredToolCall[],
    usage: MessageRecord["usage"],
    createdAtOverride?: string,
    structuredOutput?: unknown
  ): MessageRecord {
    const id = `msg_${crypto.randomBytes(6).toString("hex")}`;
    const savedAt = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO messages (id, session_id, role, content, thinking, model_id, runtime, tool_calls_json, usage_json, structured_output_json, created_at)
        VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        sessionId,
        content,
        thinking,
        modelId,
        runtime,
        JSON.stringify(toolCalls),
        JSON.stringify(usage),
        structuredOutput === undefined ? null : JSON.stringify(structuredOutput),
        createdAtOverride ?? savedAt
      );
    this.db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(savedAt, sessionId);
    return this.listMessages(sessionId).find((m) => m.id === id)!;
  }

  async runDualReview(input: {
    sessionId: string;
    reviewerModelId: string;
    signal?: AbortSignal;
    onEvent: (ev: NormalizedAgentEvent) => void;
  }): Promise<{ text: string }> {
    const session = this.getSession(input.sessionId);
    if (!session) throw new Error("Session not found.");
    const diff = getWorkspaceDiff(session.workspaceDir);
    const messages = this.listMessages(session.id);
    const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");

    const prompt = diff.trim()
      ? `Perform a concise, rigorous security and engineering review of these uncommitted git changes. Highlight real bugs, security risks, or missing edge cases:\n\n\`\`\`diff\n${diff.slice(0, 24000)}\n\`\`\``
      : `Review the previous assistant response critically and highlight gaps, risks, or improvements:\n\n${lastAssistant?.content.slice(0, 12000) ?? "(no content)"}`;

    const resolved = this.providers.resolveModelSelection(input.reviewerModelId);
    const res = await runAgentTurn({
      sessionId: `${session.id}_review`,
      runtime: resolved.runtime,
      protocol: resolved.protocol,
      modelId: input.reviewerModelId,
      upstreamModelId: resolved.upstreamModelId,
      prompt,
      workspaceDir: session.workspaceDir,
      effort: "high",
      permissionMode: "review",
      enableTools: false,
      contextTokens: resolved.contextTokens,
      maxOutputTokens: resolved.maxOutputTokens,
      baseUrl: resolved.provider?.baseUrl ?? "",
      apiKey: resolved.provider?.apiKey ?? "",
      customHeaders: resolved.provider?.customHeaders,
      caCertPath: resolved.provider?.caCertPath ?? undefined,
      allowInsecureTls: resolved.provider?.allowInsecureTls,
      signal: input.signal,
      onEvent: input.onEvent
    });

    if (res.text.trim()) {
      this.saveAssistantMessage(
        session.id,
        `[Dual Review · ${input.reviewerModelId}]\n\n${res.text}`,
        res.thinking,
        input.reviewerModelId,
        resolved.runtime,
        [],
        {
          inputTokens: res.inputTokens,
          outputTokens: res.outputTokens,
          cacheReadTokens: res.cacheReadTokens,
          cacheWriteTokens: res.cacheWriteTokens,
          durationMs: res.durationMs,
          costUsd: res.costUsd,
          stopReason: res.stopReason
        }
      );
      this.emitSync({ type: "sessions.changed", sessionId: session.id });
    }
    return { text: res.text };
  }

  /**
   * The state a conversation is handed over with: where it comes from and goes to, what the user
   * last asked for, and the git state of the workspace. A handoff stores it with the transfer; a
   * compaction builds its summary on it.
   */
  private buildHandoffPacket(session: SessionRecord, targetModelId: string, messages: MessageRecord[]): HandoffPacket {
    const git = inspectWorkspaceGit(session.workspaceDir);
    const target = this.providers.resolveModelSelection(targetModelId);
    return {
      parentSessionId: session.id,
      sourceRuntime: session.runtime,
      sourceModel: session.modelId,
      targetRuntime: target.runtime,
      targetModel: targetModelId,
      createdAt: new Date().toISOString(),
      summary: `Handoff from ${session.modelId} (${messages.length} messages).`,
      decisions: messages
        .filter((m) => m.role === "user")
        .slice(-4)
        .map((m) => m.content.slice(0, 120)),
      touchedFiles: git.changedFiles.map((f) => f.path),
      openQuestions: [],
      gitBranch: git.branch,
      gitDiffStat: git.diffStat
    };
  }

  /**
   * Replaces the replayed history of a session by a summary. The messages stay stored and visible;
   * what changes is what the next turn sends to the model: the summary and whatever is said from
   * here on. The Claude CLI session of the conversation is dropped with it, so the next CLI turn
   * starts a fresh one from the summary instead of resuming the transcript that was compacted.
   */
  compactSession(sessionId: string): SessionCompaction {
    const session = this.getSession(sessionId);
    if (!session) throw new Error("Session not found.");
    // A running turn was built on the history this would replace.
    if (this.activeAborts.has(session.id)) throw new SessionBusyError(session.id);

    const messages = this.listMessages(session.id);
    const compactedMessages = countReplayedMessages(messages, session.historyFloorMessageId);
    if (compactedMessages === 0) {
      return { session, compactedMessages: 0, summaryPreview: "" };
    }

    const packet = this.buildHandoffPacket(session, session.modelId, messages);
    const summary = renderCompactionSummary({ messages, packet });
    const now = new Date().toISOString();
    const markerId = `msg_${crypto.randomBytes(6).toString("hex")}`;
    // The marker is the new floor: it follows every message stored so far, and a system message is
    // never replayed itself.
    this.db
      .prepare("INSERT INTO messages (id, session_id, role, content, handoff_json, created_at) VALUES (?, ?, 'system', ?, ?, ?)")
      .run(
        markerId,
        session.id,
        `Compacted ${compactedMessages} ${compactedMessages === 1 ? "message" : "messages"} into a summary`,
        JSON.stringify({ ...packet, summary }),
        now
      );
    this.db
      .prepare(
        "UPDATE sessions SET history_floor_message_id = ?, compaction_summary = ?, runtime_session_id = NULL, updated_at = ? WHERE id = ?"
      )
      .run(markerId, summary, now, session.id);

    this.emitSync({ type: "sessions.changed", sessionId: session.id });
    return {
      session: this.getSession(session.id)!,
      compactedMessages,
      summaryPreview: leadingChars(summary, SUMMARY_PREVIEW_CHARS)
    };
  }

  /** What undo and redo can do for a session right now, and what its checkpoints do not cover. */
  async getCheckpoints(sessionId: string): Promise<CheckpointStatus> {
    const session = this.getSession(sessionId);
    if (!session) throw new Error("Session not found.");
    return this.checkpoints.status(this.checkpointTarget(session));
  }

  /**
   * Reverts the workspace files to how they were before the latest turn that changed any. The
   * conversation stays as it is; the next turn tells the model that the files were reverted.
   */
  async undoSession(sessionId: string): Promise<UndoResult> {
    return this.restoreCheckpoint(sessionId, (target) => this.checkpoints.undo(target));
  }

  /** Reapplies the file changes of the turn that was undone last. */
  async redoSession(sessionId: string): Promise<RedoResult> {
    return this.restoreCheckpoint(sessionId, (target) => this.checkpoints.redo(target));
  }

  private checkpointTarget(session: SessionRecord): CheckpointTarget {
    return {
      sessionId: session.id,
      workspaceDir: session.workspaceDir,
      nodeId: session.nodeId,
      // The session of a subagent is not shown as a conversation; the turn that started the subagent
      // takes its checkpoint before the subagent runs.
      subagent: session.sessionKind === "subagent"
    };
  }

  private async restoreCheckpoint<T>(sessionId: string, restore: (target: CheckpointTarget) => Promise<T>): Promise<T> {
    const session = this.getSession(sessionId);
    if (!session) throw new Error("Session not found.");
    // A running turn reads and writes the very files a restore replaces.
    if (this.activeAborts.has(session.id) || this.restoringSessions.has(session.id)) {
      throw new SessionBusyError(session.id);
    }
    this.restoringSessions.add(session.id);
    let result: T;
    try {
      result = await restore(this.checkpointTarget(session));
    } finally {
      this.restoringSessions.delete(session.id);
    }
    this.emitSync({ type: "sessions.changed", sessionId: session.id });
    return result;
  }

  createHandoff(sessionId: string, targetModelId: string): { session: SessionRecord; packet: HandoffPacket } {
    const session = this.getSession(sessionId);
    if (!session) throw new Error("Session not found.");
    const packet = this.buildHandoffPacket(session, targetModelId, this.listMessages(sessionId));

    const updated = this.updateSession(sessionId, { modelId: targetModelId })!;
    this.db.prepare("UPDATE sessions SET runtime_session_id = NULL WHERE id = ?").run(sessionId);
    this.db
      .prepare("INSERT INTO messages (id, session_id, role, content, handoff_json, created_at) VALUES (?, ?, 'system', ?, ?, ?)")
      .run(
        `msg_${crypto.randomBytes(6).toString("hex")}`,
        sessionId,
        `Transferred context to ${targetModelId}`,
        JSON.stringify(packet),
        new Date().toISOString()
      );

    return { session: updated, packet };
  }

  async runAutomationHeadless(input: {
    prompt: string;
    workspaceDir: string;
    nodeId: string;
    modelId: string;
    effort: EffortLevel;
    permissionMode: PermissionMode;
    libraryPackIds: string[];
    knowledgeSourceIds: string[];
  }): Promise<{ ok: boolean; outputText: string; errorText?: string }> {
    const resolved = this.providers.resolveModelSelection(input.modelId);
    if (input.nodeId !== "local" && !resolved.provider) {
      const r = await this.nodeHub.spawnRemoteTask({
        nodeId: input.nodeId,
        prompt: input.prompt,
        workspaceDir: input.workspaceDir
      });
      return { ok: r.ok, outputText: r.output };
    }
    if (!resolved.provider && resolved.protocol !== "cli") {
      return {
        ok: false,
        outputText: "",
        errorText: "No provider configured for automation model. Configure a provider in Settings."
      };
    }

    const isCliRuntime = isClaudeCliRuntime(resolved);
    if (isCliRuntime && input.nodeId !== "local") {
      return { ok: false, outputText: "", errorText: describeRemoteNodeOnCliError(input.nodeId) };
    }

    const workspaceDir = input.workspaceDir || process.cwd();
    const runSessionId = `auto_${crypto.randomBytes(4).toString("hex")}`;
    // Nobody watches an automation: a call that needs approval in its mode is refused at once.
    const turnEnded = new AbortController();
    const toolHooks = this.createPermissionHooks({
      sessionId: runSessionId,
      permissionMode: input.permissionMode,
      nodeId: input.nodeId,
      route: null,
      turnEnded: turnEnded.signal
    });
    const toolSetup = isCliRuntime
      ? this.prepareCliTurnTools({
          enableTools: true,
          turnSessionId: runSessionId,
          workspaceDir,
          modelId: input.modelId,
          effort: input.effort,
          permissionMode: input.permissionMode,
          subagentDepth: 0,
          // Nothing aborts an automation run; its bridge only needs a signal to follow.
          signal: new AbortController().signal,
          onEvent: () => {},
          knowledgeSourceIds: input.knowledgeSourceIds,
          toolHooks,
          permissionRoute: null,
          turnEnded: turnEnded.signal
        })
      : nativeToolSetup(
          this.buildAgentTools({
            workspaceDir,
            nodeId: input.nodeId,
            permissionMode: input.permissionMode,
            knowledgeSourceIds: input.knowledgeSourceIds
          })
        );
    const bridge = toolSetup.bridge;

    try {
      const systemContext = this.buildSystemContext({
        workspaceDir,
        nodeId: input.nodeId,
        activeToolNames: toolSetup.activeToolNames,
        libraryPackIds: input.libraryPackIds,
        toolSurface: toolSetup.surface,
        includeWorkspaceInstructions: !isCliRuntime && input.nodeId === "local"
      });

      const result = await runAgentTurn({
        sessionId: runSessionId,
        runtime: resolved.runtime,
        protocol: resolved.protocol,
        modelId: input.modelId,
        upstreamModelId: resolved.upstreamModelId,
        prompt: input.prompt,
        systemContext,
        workspaceDir,
        effort: input.effort,
        permissionMode: input.permissionMode,
        enableTools: true,
        tools: toolSetup.adapterTools,
        contextTokens: resolved.contextTokens,
        maxOutputTokens: resolved.maxOutputTokens,
        baseUrl: resolved.provider?.baseUrl ?? "",
        apiKey: resolved.provider?.apiKey ?? "",
        customHeaders: resolved.provider?.customHeaders,
        caCertPath: resolved.provider?.caCertPath ?? undefined,
        allowInsecureTls: resolved.provider?.allowInsecureTls,
        toolHooks,
        mcpBridge: bridge ? { url: bridge.url, token: bridge.token, serverName: bridge.serverName } : undefined,
        onEvent: () => {}
      });

      return { ok: true, outputText: result.text };
    } finally {
      bridge?.close();
      turnEnded.abort();
    }
  }

  appendVoiceTurn(
    sessionId: string,
    input: { userText: string; assistantText: string; modelId?: string }
  ): MessageRecord[] | null {
    const session = this.getSession(sessionId);
    if (!session) return null;

    const userText = input.userText.trim();
    const assistantText = input.assistantText.trim();
    if (!userText && !assistantText) return this.listMessages(sessionId);

    const baseTime = Date.now();
    if (userText) {
      const userId = `msg_${crypto.randomBytes(6).toString("hex")}`;
      this.db
        .prepare("INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, 'user', ?, ?)")
        .run(userId, sessionId, userText, new Date(baseTime).toISOString());
      if (session.title === "New conversation" || session.title === "Nova conversa") {
        const title = userText.replace(/\s+/g, " ").trim().slice(0, 56);
        if (title) this.updateSession(sessionId, { title });
      }
    }
    if (assistantText) {
      const assistantId = `msg_${crypto.randomBytes(6).toString("hex")}`;
      const ts = new Date(baseTime + 1).toISOString();
      this.db
        .prepare(
          "INSERT INTO messages (id, session_id, role, content, model_id, runtime, created_at) VALUES (?, ?, 'assistant', ?, ?, ?, ?)"
        )
        .run(assistantId, sessionId, assistantText, input.modelId || "gemini-4-live", "custom-gateway", ts);
      this.db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(ts, sessionId);
    }

    this.emitSync({ type: "sessions.changed", sessionId });
    return this.listMessages(sessionId);
  }
}
