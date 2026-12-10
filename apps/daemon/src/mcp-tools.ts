import fs from "node:fs";
import path from "node:path";
import type { EffortLevel, PermissionMode } from "@babel-harness/contracts";
import {
  MAX_TOOL_RESULT_CHARS,
  TurnGuardrailError,
  assertTurnGuardrailValues,
  clampHeadTail,
  type AgentToolContext,
  type AgentToolResult,
  type AgentToolSpec
} from "@babel-harness/runtime-adapters";
import type { NodeHubService } from "./node-hub.js";
import type { ProviderRegistry } from "./provider-registry.js";
import {
  MAX_SUBAGENTS_PER_REQUEST,
  clampPermissionMode,
  type SessionRecord,
  type SessionService,
  type SwarmWorkerSpec
} from "./session-service.js";

/**
 * Tools of the daemon scope of the MCP endpoint: what an external client that holds the daemon
 * token can do with Babel. Every result is a JSON document.
 */

/** Runs and swarms that external clients may have in progress at the same time. */
export const MAX_EXTERNAL_MCP_RUNS = 6;

/** Outcomes of finished runs that stay available to `babel_session_get`. */
const MAX_TRACKED_RUNS = 200;

const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
const PERMISSION_MODES: readonly PermissionMode[] = ["review", "ask", "auto", "full"];

/**
 * Largest JSON document a tool returns. The tool execution seam cuts longer results in the middle,
 * which would leave a document that no longer parses.
 */
const RESULT_JSON_MAX_CHARS = MAX_TOOL_RESULT_CHARS - 2_000;
const INITIAL_TEXT_LIMIT_CHARS = 32_000;
/** A structured result larger than this is left out of a result and reported as omitted. */
const STRUCTURED_OUTPUT_MAX_CHARS = 24_000;

export interface ExternalMcpToolDeps {
  sessions: SessionService;
  providers: ProviderRegistry;
  nodeHub: NodeHubService;
  /** Highest permission mode an external client can run a session or a swarm with. */
  maxPermissionMode: PermissionMode;
  /**
   * The workspace used when a client names none, and the model used when it names none for work
   * in `workspaceDir` (or in the default workspace).
   */
  getDefaults: (workspaceDir?: string) => { modelId: string; workspaceDir: string };
  maxConcurrentRuns?: number;
}

/** Arguments the tool cannot work with; the message is returned to the client as the failed result. */
class ToolInputError extends Error {}

interface RunRecord {
  status: "running" | "completed" | "failed";
  stopReason?: string;
  error?: string;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// JSON clients commonly send null for an option they leave unset, so null counts as absent.
function isAbsent(value: unknown): boolean {
  return value === undefined || value === null;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (isAbsent(value)) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new ToolInputError(`"${key}" must be a non-empty string.`);
  return value.trim();
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = optionalString(args, key);
  if (value === undefined) throw new ToolInputError(`"${key}" is required.`);
  return value;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (isAbsent(value)) return undefined;
  if (typeof value !== "boolean") throw new ToolInputError(`"${key}" must be true or false.`);
  return value;
}

function optionalPositiveInteger(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (isAbsent(value)) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ToolInputError(`"${key}" must be a positive whole number.`);
  }
  return value;
}

function optionalEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[]): T | undefined {
  const value = args[key];
  if (isAbsent(value)) return undefined;
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new ToolInputError(`"${key}" must be one of: ${allowed.join(", ")}.`);
  }
  return value as T;
}

function readGuardrails(args: Record<string, unknown>): {
  outputSchema?: Record<string, unknown>;
  maxBudgetUsd?: number;
  maxBudgetTokens?: number;
} {
  const guardrails = {
    outputSchema: args.outputSchema ?? undefined,
    maxBudgetUsd: args.maxBudgetUsd ?? undefined,
    maxBudgetTokens: args.maxBudgetTokens ?? undefined
  };
  try {
    assertTurnGuardrailValues(guardrails);
  } catch (err) {
    if (err instanceof TurnGuardrailError) throw new ToolInputError(err.message);
    throw err;
  }
  return guardrails as { outputSchema?: Record<string, unknown>; maxBudgetUsd?: number; maxBudgetTokens?: number };
}

function resolveWorkspaceDir(requested: string): string {
  if (!path.isAbsolute(requested)) throw new ToolInputError(`"workspaceDir" must be an absolute path (received "${requested}").`);
  const resolved = path.resolve(requested);
  let isDirectory = false;
  try {
    isDirectory = fs.statSync(resolved).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) throw new ToolInputError(`"workspaceDir" is not an existing directory: ${resolved}`);
  return resolved;
}

function isSameDirectory(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function boundStructuredOutput(value: unknown): { structuredOutput: unknown; structuredOutputOmitted?: string } {
  if (value === undefined || value === null) return { structuredOutput: null };
  const size = JSON.stringify(value)?.length ?? 0;
  if (size <= STRUCTURED_OUTPUT_MAX_CHARS) return { structuredOutput: value };
  return {
    structuredOutput: null,
    structuredOutputOmitted: `The structured output is ${size} characters long and exceeds the ${STRUCTURED_OUTPUT_MAX_CHARS} character limit of a tool result.`
  };
}

/**
 * Serializes the document `build` returns. `build` receives the number of characters each of its
 * long texts may keep; the limit is lowered until the document fits a tool result, so the JSON a
 * client receives is always complete.
 */
function serializeBounded(build: (textLimit: number) => unknown): string {
  let textLimit = INITIAL_TEXT_LIMIT_CHARS;
  for (;;) {
    const text = JSON.stringify(build(textLimit), null, 2);
    if (text.length <= RESULT_JSON_MAX_CHARS || textLimit === 0) return text;
    textLimit = textLimit > 500 ? Math.floor(textLimit / 2) : 0;
  }
}

function boundText(text: string, limit: number): string {
  return limit > 0 ? clampHeadTail(text, limit) : `[${text.length} chars omitted]`;
}

function defineTool(
  spec: Pick<AgentToolSpec, "name" | "description" | "inputSchema" | "readOnly">,
  run: (args: Record<string, unknown>, ctx?: AgentToolContext) => Promise<AgentToolResult> | AgentToolResult
): AgentToolSpec {
  return {
    ...spec,
    execute: async (args, ctx) => {
      try {
        return await run(args, ctx);
      } catch (err) {
        if (err instanceof ToolInputError) return { ok: false, output: err.message };
        throw err;
      }
    }
  };
}

export function createExternalMcpTools(deps: ExternalMcpToolDeps): AgentToolSpec[] {
  const maxConcurrentRuns = deps.maxConcurrentRuns ?? MAX_EXTERNAL_MCP_RUNS;
  const runs = new Map<string, RunRecord>();
  let activeRuns = 0;

  /** Takes one of the slots for runs and swarms, and returns the function that gives it back. */
  const acquireRunSlot = (): (() => void) => {
    if (activeRuns >= maxConcurrentRuns) {
      throw new ToolInputError(
        `Babel is already working on ${activeRuns} runs for external clients, which is the limit (${maxConcurrentRuns}). Nothing was started. Wait for one to finish (babel_sessions_list shows the active sessions) and call again.`
      );
    }
    activeRuns += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeRuns -= 1;
    };
  };

  const trackRun = (sessionId: string, record: RunRecord): void => {
    runs.delete(sessionId);
    runs.set(sessionId, record);
    for (const [trackedId, tracked] of runs) {
      if (runs.size <= MAX_TRACKED_RUNS) break;
      if (tracked.status !== "running") runs.delete(trackedId);
    }
  };

  /** Deletes a session that holds no message and reports whether it did. */
  const discardIfEmpty = (sessionId: string): boolean => {
    try {
      if (deps.sessions.listMessages(sessionId).length > 0) return false;
      return deps.sessions.deleteSession(sessionId);
    } catch {
      // The store is gone, as it is while the daemon shuts down: the session is left as it is.
      return false;
    }
  };

  /** The model a hint stands for, or the default model for work in `workspaceDir` without a hint. */
  const resolveRunModel = async (hint: string | undefined, workspaceDir?: string): Promise<string> => {
    if (hint) {
      const resolved = await deps.providers.resolveModelByHint(hint);
      if (!resolved) throw new ToolInputError(`No configured model matches "${hint}".`);
      return resolved;
    }
    const catalog = await deps.providers.buildCatalogModels();
    const preferred = deps.getDefaults(workspaceDir).modelId;
    if (preferred && catalog.some((model) => model.id === preferred)) return preferred;
    if (catalog[0]) return catalog[0].id;
    throw new ToolInputError("No model is configured in Babel. Add a provider before starting a run.");
  };

  // Nobody answers a permission request for a run started here, so a mode grants only what it
  // allows without asking.
  const permissionModeNote =
    'A run started here is unattended and nothing that needs approval is executed: "review" and "ask" neither edit files nor run commands, "auto" edits files but runs no commands, "full" does both. ' +
    `Requests above the ceiling of this endpoint ("${deps.maxPermissionMode}") are lowered to it.`;

  const babelRun = defineTool(
    {
      name: "babel_run",
      description:
        'Run one turn of a Babel agent session and return its final answer. A new session is started unless sessionId continues an existing one. The agent works inside the session\'s workspace directory with Babel\'s tools. For a long task set background to true: the call returns at once with { sessionId, status: "running" } and babel_session_get reports the outcome.',
      inputSchema: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "The task or message for the agent." },
          model: {
            type: "string",
            description:
              "Model name or hint (for example 'opus', 'sonnet', 'gpt-6.2'). Defaults to the session's model, or to Babel's default model for a new session."
          },
          effort: { type: "string", enum: [...EFFORT_LEVELS] },
          workspaceDir: {
            type: "string",
            description: "Absolute path of the directory a new session works in. Defaults to Babel's default workspace."
          },
          permissionMode: {
            type: "string",
            enum: [...PERMISSION_MODES],
            description: `Permission mode of the turn. ${permissionModeNote}`
          },
          sessionId: { type: "string", description: "Continue this session instead of starting a new one." },
          outputSchema: {
            type: "object",
            description:
              "JSON Schema with an object root that the final answer must satisfy. The accepted value is returned as structuredOutput."
          },
          maxBudgetUsd: {
            type: "number",
            description: "Spend cap in USD. Only models that run through the Claude CLI can enforce it."
          },
          maxBudgetTokens: {
            type: "number",
            description: "Cap on the total tokens of the turn. Only models served over an HTTP API can enforce it."
          },
          maxToolRounds: { type: "number", description: "Upper bound on the tool rounds of the turn." },
          background: {
            type: "boolean",
            description: "Return immediately and let the turn continue inside Babel. Poll babel_session_get for the result."
          }
        },
        required: ["prompt"]
      }
    },
    async (args, ctx) => {
      const prompt = requiredString(args, "prompt");
      const modelHint = optionalString(args, "model");
      const effort = optionalEnum(args, "effort", EFFORT_LEVELS);
      const requestedMode = optionalEnum(args, "permissionMode", PERMISSION_MODES);
      const requestedDir = optionalString(args, "workspaceDir");
      const sessionId = optionalString(args, "sessionId");
      const background = optionalBoolean(args, "background") ?? false;
      const maxToolRounds = optionalPositiveInteger(args, "maxToolRounds");
      const guardrails = readGuardrails(args);

      // Everything that has to be awaited is settled first. From the check that the session is
      // free to the start of its turn nothing is awaited, so no other turn can slip in between.
      let modelId: string | undefined;
      let newSessionDir: string | undefined;
      if (sessionId) {
        const existing = deps.sessions.getSession(sessionId);
        if (!existing) throw new ToolInputError(`Session not found: ${sessionId}`);
        if (requestedDir && !isSameDirectory(requestedDir, existing.workspaceDir)) {
          throw new ToolInputError(
            `Session "${existing.id}" works in "${existing.workspaceDir}". Omit workspaceDir to continue it, or omit sessionId to start a session in another directory.`
          );
        }
        // A session keeps its model unless the caller names another one.
        modelId = modelHint ? await resolveRunModel(modelHint) : undefined;
      } else {
        newSessionDir = requestedDir ? resolveWorkspaceDir(requestedDir) : deps.getDefaults().workspaceDir;
        modelId = await resolveRunModel(modelHint, newSessionDir);
      }

      let session: SessionRecord;
      let createdHere = false;
      let releaseSlot: () => void;
      if (sessionId) {
        const existing = deps.sessions.getSession(sessionId);
        if (!existing) throw new ToolInputError(`Session not found: ${sessionId}`);
        if (deps.sessions.getActiveSessionIds().includes(existing.id)) {
          throw new ToolInputError(
            `Session "${existing.id}" already has an active turn. Wait for it to finish (babel_session_get) or start a new session.`
          );
        }
        releaseSlot = acquireRunSlot();
        session = existing;
      } else {
        releaseSlot = acquireRunSlot();
        try {
          session = deps.sessions.createSession({
            workspaceDir: newSessionDir ?? deps.getDefaults().workspaceDir,
            exactWorkspaceDir: Boolean(requestedDir),
            modelId: modelId ?? "",
            effort: effort ?? "high",
            permissionMode: clampPermissionMode(requestedMode, deps.maxPermissionMode)
          });
          createdHere = true;
        } catch (err) {
          releaseSlot();
          throw err;
        }
      }

      // Without an explicit mode an existing session keeps its own, lowered to the ceiling.
      const permissionMode = clampPermissionMode(requestedMode ?? session.permissionMode, deps.maxPermissionMode);
      trackRun(session.id, { status: "running" });

      const settled = deps.sessions
        .runSessionTurn({
          sessionId: session.id,
          prompt,
          modelId,
          effort,
          permissionMode,
          maxToolRounds,
          outputSchema: guardrails.outputSchema,
          maxBudgetUsd: guardrails.maxBudgetUsd,
          maxBudgetTokens: guardrails.maxBudgetTokens,
          // A background run belongs to Babel and outlives the request that started it.
          signal: background ? undefined : ctx?.signal,
          onEvent: () => {}
        })
        .then(
          ({ message }) => {
            trackRun(session.id, { status: "completed", stopReason: message.usage?.stopReason });
            return { ok: true as const, message };
          },
          (err: unknown) => {
            const error = describeError(err);
            // A turn refused before it stored anything leaves no trace: the session this call
            // created for it is removed again.
            if (createdHere && discardIfEmpty(session.id)) {
              runs.delete(session.id);
              return { ok: false as const, error, sessionId: null };
            }
            trackRun(session.id, { status: "failed", error });
            return { ok: false as const, error, sessionId: session.id };
          }
        )
        .finally(releaseSlot);

      const describeFailure = (failure: { error: string; sessionId: string | null }): AgentToolResult => ({
        ok: false,
        output: JSON.stringify(
          { ...(failure.sessionId ? { sessionId: failure.sessionId } : {}), status: "failed", error: failure.error },
          null,
          2
        )
      });

      if (background) {
        // A turn that is refused fails before it first waits on anything, so one pass of the event
        // loop is enough to report the refusal here instead of a run that never started.
        const early = await Promise.race([settled, new Promise<null>((resolve) => setImmediate(() => resolve(null)))]);
        if (early && !early.ok) return describeFailure(early);
        return { ok: true, output: JSON.stringify({ sessionId: session.id, status: "running" }, null, 2) };
      }

      const outcome = await settled;
      if (!outcome.ok) return describeFailure(outcome);
      const { message } = outcome;
      return {
        ok: true,
        output: serializeBounded((textLimit) => ({
          sessionId: session.id,
          status: "completed",
          stopReason: message.usage?.stopReason ?? null,
          text: boundText(message.content, textLimit),
          ...boundStructuredOutput(message.structuredOutput),
          usage: message.usage
        }))
      };
    }
  );

  const babelSessionGet = defineTool(
    {
      name: "babel_session_get",
      description:
        'Read the state of a Babel session: its settings, whether a turn is running, its latest message and the structured output of its latest answer. status is "running" while a turn is active, "completed" or "failed" after a run started through this endpoint, and "idle" otherwise.',
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: { sessionId: { type: "string", description: "Session to read, as returned by babel_run or babel_sessions_list." } },
        required: ["sessionId"]
      }
    },
    (args) => {
      const sessionId = requiredString(args, "sessionId");
      const session = deps.sessions.getSession(sessionId);
      if (!session) throw new ToolInputError(`Session not found: ${sessionId}`);

      const active = deps.sessions.getActiveSessionIds().includes(session.id);
      const messages = deps.sessions.listMessages(session.id);
      const last = messages[messages.length - 1];
      const run = runs.get(session.id);
      const status = active ? "running" : run && run.status !== "running" ? run.status : "idle";

      return {
        ok: true,
        output: serializeBounded((textLimit) => ({
          session,
          active,
          status,
          ...(status === "failed" && run?.error ? { error: run.error } : {}),
          lastMessage: last
            ? {
                id: last.id,
                role: last.role,
                content: boundText(last.content, textLimit),
                modelId: last.modelId,
                createdAt: last.createdAt,
                usage: last.usage
              }
            : null,
          // Only the answer of the latest turn counts: an earlier result must not pass for it.
          ...boundStructuredOutput(last?.role === "assistant" ? last.structuredOutput : undefined)
        }))
      };
    }
  );

  const babelSessionsList = defineTool(
    {
      name: "babel_sessions_list",
      description: "List Babel sessions, most recently updated first, with whether each has a turn running. Archived sessions are left out.",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: { limit: { type: "number", description: "Number of sessions to return (default 20, at most 100)." } }
      }
    },
    (args) => {
      const limit = Math.min(100, optionalPositiveInteger(args, "limit") ?? 20);
      const activeIds = new Set(deps.sessions.getActiveSessionIds());
      const sessions = deps.sessions
        .listSessions({ limit: 500 })
        .filter((session) => !session.archivedAt)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit)
        .map((session) => ({
          id: session.id,
          title: session.title,
          modelId: session.modelId,
          workspaceDir: session.workspaceDir,
          active: activeIds.has(session.id),
          updatedAt: session.updatedAt
        }));
      return { ok: true, output: JSON.stringify({ sessions }, null, 2) };
    }
  );

  const babelSwarm = defineTool(
    {
      name: "babel_swarm",
      description: `Run several Babel subagents on one goal and wait for all of them. Workers run in parallel (at most ${MAX_SUBAGENTS_PER_REQUEST} per call), or one after another with staged set to true, each stage receiving the results of the stages before it. Unless synthesize is false, a coordinator then merges the worker results into one answer.`,
      inputSchema: {
        type: "object",
        properties: {
          goal: { type: "string", description: "What the swarm as a whole has to achieve." },
          workers: {
            type: "array",
            description: "One entry per subagent.",
            items: {
              type: "object",
              properties: {
                role: { type: "string", description: "Short specialist role, for example 'Security Reviewer'." },
                prompt: { type: "string", description: "Complete, self-contained instructions for this worker." },
                model: { type: "string", description: "Model name or hint for this worker." },
                effort: { type: "string", enum: [...EFFORT_LEVELS] },
                permissionMode: { type: "string", enum: [...PERMISSION_MODES], description: "Never above the mode of the swarm." },
                worktree: { type: "boolean", description: "Give the worker an isolated git worktree and branch for its edits." },
                nodeId: { type: "string", description: "Paired Babel Node to run on (see babel_nodes_list). Defaults to the local machine." }
              },
              required: ["role", "prompt"]
            }
          },
          workspaceDir: { type: "string", description: "Absolute path of the directory the workers work in. Defaults to Babel's default workspace." },
          coordinatorModel: { type: "string", description: "Model name or hint for the coordinator and for workers that name no model." },
          synthesize: { type: "boolean", description: "Merge the worker results into one answer (default true)." },
          staged: { type: "boolean", description: "Run the workers one after another instead of in parallel." },
          effort: { type: "string", enum: [...EFFORT_LEVELS] },
          permissionMode: {
            type: "string",
            enum: [...PERMISSION_MODES],
            description: `Permission mode of the workers. ${permissionModeNote}`
          },
          timeoutMs: { type: "number", description: "Abort the swarm after this many milliseconds." },
          maxToolRounds: { type: "number", description: "Upper bound on the tool rounds of each worker." }
        },
        required: ["goal", "workers"]
      }
    },
    async (args, ctx) => {
      const goal = requiredString(args, "goal");
      const staged = optionalBoolean(args, "staged") ?? false;
      if (!Array.isArray(args.workers) || args.workers.length === 0) {
        throw new ToolInputError('"workers" must be a non-empty array.');
      }
      if (!staged && args.workers.length > MAX_SUBAGENTS_PER_REQUEST) {
        throw new ToolInputError(
          `A parallel swarm accepts at most ${MAX_SUBAGENTS_PER_REQUEST} workers per call (received ${args.workers.length}). No worker was started.`
        );
      }
      const workers: SwarmWorkerSpec[] = args.workers.map((entry: unknown, index: number) => {
        if (!isRecord(entry)) throw new ToolInputError(`workers[${index}] must be an object.`);
        try {
          return {
            role: requiredString(entry, "role"),
            prompt: requiredString(entry, "prompt"),
            model: optionalString(entry, "model"),
            effort: optionalEnum(entry, "effort", EFFORT_LEVELS),
            permissionMode: optionalEnum(entry, "permissionMode", PERMISSION_MODES),
            worktree: optionalBoolean(entry, "worktree"),
            nodeId: optionalString(entry, "nodeId")
          };
        } catch (err) {
          if (err instanceof ToolInputError) throw new ToolInputError(`workers[${index}]: ${err.message}`);
          throw err;
        }
      });
      const requestedDir = optionalString(args, "workspaceDir");
      // The swarm hands this model to every worker that names none, so a hint is resolved to the
      // model it stands for before any worker starts.
      const coordinatorHint = optionalString(args, "coordinatorModel");
      const input = {
        goal,
        workers,
        staged,
        workspaceDir: requestedDir ? resolveWorkspaceDir(requestedDir) : deps.getDefaults().workspaceDir,
        coordinatorModel: coordinatorHint ? await resolveRunModel(coordinatorHint) : undefined,
        synthesize: optionalBoolean(args, "synthesize") ?? true,
        effort: optionalEnum(args, "effort", EFFORT_LEVELS) ?? "high",
        permissionMode: clampPermissionMode(optionalEnum(args, "permissionMode", PERMISSION_MODES), deps.maxPermissionMode),
        timeoutMs: optionalPositiveInteger(args, "timeoutMs"),
        maxToolRounds: optionalPositiveInteger(args, "maxToolRounds")
      };

      const releaseSlot = acquireRunSlot();
      try {
        const result = await deps.sessions.runSwarm({ ...input, signal: ctx?.signal, onEvent: () => {} });
        return {
          ok: result.ok,
          output: serializeBounded((textLimit) => {
            const workerLimit = Math.floor(textLimit / result.workers.length);
            return {
              ok: result.ok,
              goal: result.goal,
              durationMs: result.durationMs,
              coordinatorSessionId: result.coordinatorSessionId,
              synthesis: result.synthesis === null ? null : boundText(result.synthesis, textLimit),
              synthesisError: result.synthesisError,
              workers: result.workers.map((worker) => ({
                role: worker.role,
                ok: worker.ok,
                modelId: worker.modelId,
                // The full text of a worker stays readable through babel_session_get.
                sessionId: worker.sessionId || null,
                durationMs: worker.durationMs,
                ...(worker.branch ? { branch: worker.branch, worktreeDir: worker.worktreeDir ?? null } : {}),
                ...(worker.diffStat ? { diffStat: boundText(worker.diffStat, workerLimit) } : {}),
                ...(worker.ok
                  ? { text: boundText(worker.text, workerLimit) }
                  : { error: boundText(worker.error || "Failed", workerLimit) })
              }))
            };
          })
        };
      } finally {
        releaseSlot();
      }
    }
  );

  const babelNodesList = defineTool(
    {
      name: "babel_nodes_list",
      description: "List the machines Babel can work on: the local one and every paired remote Babel Node, with its connection status.",
      readOnly: true,
      inputSchema: { type: "object", properties: {} }
    },
    () => {
      const nodes = deps.nodeHub.listNodes().map((node) => ({
        id: node.id,
        name: node.name,
        status: node.status,
        isLocal: node.isLocal,
        defaultWorkspace: node.defaultWorkspace ?? null,
        platform: node.telemetry?.platform ?? null,
        arch: node.telemetry?.arch ?? null,
        lastSeenAt: node.lastSeenAt ?? null
      }));
      return { ok: true, output: JSON.stringify({ nodes }, null, 2) };
    }
  );

  return [
    babelRun,
    babelSessionGet,
    babelSwarm,
    babelSessionsList,
    ...deps.sessions.buildKnowledgeTools(),
    babelNodesList
  ];
}
