import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { BABEL_STOP_REASONS, type PermissionMode } from "@babel-harness/contracts";
import { TurnGuardrailError, assertTurnGuardrails } from "./guardrails.js";
import { compileJsonSchema, formatJsonSchemaIssues, type JsonSchemaValidator } from "./json-schema.js";
import {
  DEFAULT_MCP_BRIDGE_SERVER_NAME,
  clampHeadTail,
  emptyRequestUsage,
  leadingChars,
  mcpToolName,
  readTokenCount,
  type AdapterRunInput,
  type AdapterRunResult,
  type ConversationMessage,
  type McpBridgeConfig,
  type RequestUsage
} from "./types.js";

function findBinaryOnPath(names: string[], extraCandidates: string[] = []): string | null {
  for (const candidate of extraCandidates) {
    if (candidate && fs.existsSync(candidate)) return path.resolve(candidate);
  }
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  for (const name of names) {
    try {
      const out = execFileSync(cmd, [name], {
        encoding: "utf8",
        timeout: 2500,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"]
      });
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const preferred =
        process.platform === "win32"
          ? lines.find((l) => /\.(exe|cmd|bat)$/i.test(l)) ?? lines[0]
          : lines[0];
      if (preferred && fs.existsSync(preferred)) return path.resolve(preferred);
    } catch {
      // ignore
    }
  }
  return null;
}

const cliDetectCache = new Map<
  string,
  { checkedAt: number; result: { available: boolean; version: string; binaryPath: string | null } }
>();

export function detectCliBinary(
  cli: "claude" | "codex" | "opencode",
  explicitPath?: string
): { available: boolean; version: string; binaryPath: string | null } {
  const cacheKey = `${cli}::${explicitPath?.trim() || ""}`;
  const cached = cliDetectCache.get(cacheKey);
  if (cached && Date.now() - cached.checkedAt < 30_000) {
    return cached.result;
  }

  const home = os.homedir();
  const extras: string[] = [];
  if (explicitPath?.trim()) extras.push(explicitPath.trim());
  if (cli === "claude") {
    if (process.platform === "win32") {
      extras.push(
        path.join(home, ".local", "bin", "claude.exe"),
        path.join(home, "AppData", "Local", "Programs", "claude", "claude.exe")
      );
    } else {
      extras.push(path.join(home, ".local", "bin", "claude"), "/usr/local/bin/claude");
    }
  }

  const bin = findBinaryOnPath([cli], extras);
  if (!bin) {
    const res = { available: false, version: "not-installed", binaryPath: null };
    cliDetectCache.set(cacheKey, { checkedAt: Date.now(), result: res });
    return res;
  }

  try {
    const out = execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 3500, windowsHide: true });
    const match = out.match(/(\d+\.\d+\.\d+)/);
    const res = { available: true, version: match?.[1] ?? out.trim().slice(0, 32), binaryPath: bin };
    cliDetectCache.set(cacheKey, { checkedAt: Date.now(), result: res });
    return res;
  } catch {
    const res = { available: true, version: "installed", binaryPath: bin };
    cliDetectCache.set(cacheKey, { checkedAt: Date.now(), result: res });
    return res;
  }
}

export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true
      });
      killer.on("error", () => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      });
    } else {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        process.kill(pid, "SIGTERM");
      }
    }
  } catch {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
}

/** True when `binaryPath` is a Windows batch shim, which can only be launched through cmd.exe. */
export function isWindowsBatchShim(binaryPath: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" && /\.(cmd|bat)$/i.test(binaryPath);
}

function resolveCliSpawn(binaryPath: string, args: string[]): { command: string; args: string[] } {
  return isWindowsBatchShim(binaryPath)
    ? { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", binaryPath, ...args] }
    : { command: binaryPath, args };
}

/**
 * Builds the Claude CLI arguments that carry a turn's headless guardrails. An output schema is
 * refused when the CLI would be launched through a batch shim: cmd.exe parses the command line
 * again, which corrupts the quotes of the JSON argument.
 */
export function buildClaudeGuardrailArgs(
  guardrails: Pick<AdapterRunInput, "outputSchema" | "maxBudgetUsd">,
  binaryPath: string,
  platform: NodeJS.Platform = process.platform
): string[] {
  const args: string[] = [];
  if (guardrails.outputSchema !== undefined) {
    if (isWindowsBatchShim(binaryPath, platform)) {
      throw new TurnGuardrailError(
        `Structured output is not available through the Claude CLI batch shim "${binaryPath}": cmd.exe would corrupt the quoted JSON schema argument. Install the native Claude CLI executable (claude.exe) or select a model on an HTTP runtime.`
      );
    }
    args.push("--json-schema", JSON.stringify(guardrails.outputSchema));
  }
  if (guardrails.maxBudgetUsd !== undefined) {
    args.push("--max-budget-usd", String(guardrails.maxBudgetUsd));
  }
  return args;
}

const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Environment variable holding the Claude CLI's idle limit for MCP tool calls, in milliseconds.
 * Claude CLI 2.1.341 aborts a call that sends neither a response nor a progress notification for
 * that long; 0 turns the limit off.
 */
const MCP_TOOL_IDLE_TIMEOUT_ENV = "CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT";

function resolveBridgeServerName(bridge: McpBridgeConfig): string {
  const serverName = bridge.serverName?.trim() || DEFAULT_MCP_BRIDGE_SERVER_NAME;
  if (!MCP_SERVER_NAME_PATTERN.test(serverName)) {
    throw new Error(
      `Invalid MCP bridge server name "${serverName}": only letters, digits, "_" and "-" are allowed.`
    );
  }
  return serverName;
}

/** Built-in tools of the Claude CLI that change files or run commands. */
const CLAUDE_MUTATING_TOOLS = "Edit,Write,NotebookEdit,Bash,PowerShell";

/** Every built-in tool a turn without tools is started without. */
const CLAUDE_BUILTIN_TOOLS =
  "Bash,PowerShell,Edit,Write,NotebookEdit,Read,Glob,Grep,WebFetch,WebSearch,Task,Agent,Skill,ToolSearch";

/**
 * Builds the Claude CLI arguments that decide what a turn may do without asking, and who answers
 * when it has to ask. The flags and their effect were verified against Claude CLI 2.1.341:
 *
 * - `--permission-mode manual` asks before every edit and every command, `acceptEdits` asks before
 *   commands only, `dontAsk` denies both and `bypassPermissions` runs both.
 * - `--permission-prompts none` denies whatever would have asked, without waiting for anybody.
 * - `--permission-prompts host --permission-prompt-tool <tool>` sends each question to an MCP tool.
 *   The CLI keeps that tool away from the model; it is denied as a model tool here as well, so
 *   that this does not depend on the build of the CLI.
 *
 * A turn can only ask when its bridge names a permission prompt tool. Review turns and turns
 * without tools never ask, and a turn in full mode has nothing to ask about.
 */
export function buildClaudePermissionArgs(options: {
  enableTools?: boolean;
  permissionMode?: PermissionMode;
  bridge?: McpBridgeConfig;
}): string[] {
  if (options.enableTools === false) {
    return ["--permission-mode", "dontAsk", "--permission-prompts", "none", "--disallowedTools", CLAUDE_BUILTIN_TOOLS];
  }
  if (options.permissionMode === "review") {
    // dontAsk rather than plan mode: a plan turn would wait for its plan to be accepted.
    return ["--permission-mode", "dontAsk", "--permission-prompts", "none", "--disallowedTools", CLAUDE_MUTATING_TOOLS];
  }
  if (options.permissionMode === "full") {
    return ["--permission-mode", "bypassPermissions", "--permission-prompts", "none"];
  }

  const cliMode = options.permissionMode === "ask" ? "manual" : "acceptEdits";
  const promptTool = options.bridge?.permissionPromptTool?.trim();
  if (!options.bridge || !promptTool) {
    return ["--permission-mode", cliMode, "--permission-prompts", "none"];
  }
  if (!MCP_SERVER_NAME_PATTERN.test(promptTool)) {
    throw new Error(
      `Invalid permission prompt tool name "${promptTool}": only letters, digits, "_" and "-" are allowed.`
    );
  }
  const promptToolName = mcpToolName(resolveBridgeServerName(options.bridge), promptTool);
  return [
    "--permission-mode",
    cliMode,
    "--permission-prompts",
    "host",
    "--permission-prompt-tool",
    promptToolName,
    "--disallowedTools",
    promptToolName
  ];
}

/**
 * The MCP configuration of a Babel-spawned Claude CLI turn: Babel's bridge when one is attached,
 * and no server otherwise. The turn is always started with --strict-mcp-config, so MCP servers
 * configured for the user or the project never take part in it.
 */
export function buildClaudeMcpConfig(bridge?: McpBridgeConfig): { mcpServers: Record<string, unknown> } {
  if (!bridge) return { mcpServers: {} };
  if (!bridge.url.trim() || !bridge.token.trim()) {
    throw new Error("The MCP bridge needs both an endpoint URL and a token.");
  }
  return {
    mcpServers: {
      [resolveBridgeServerName(bridge)]: {
        type: "http",
        url: bridge.url,
        headers: { Authorization: `Bearer ${bridge.token}` }
      }
    }
  };
}

export interface ClaudeLaunchFiles {
  /** Private directory that holds the files. */
  dir: string;
  /** Arguments that make the CLI read the files. */
  args: string[];
  /** Removes the directory. Never throws, and may be called more than once. */
  dispose: () => void;
}

/**
 * Writes what a Claude CLI turn is launched with (the appended system prompt and the MCP
 * configuration) into a private temporary directory and returns the arguments that refer to the
 * files. Handing both over as files keeps the bridge token off the command line and frees the
 * system prompt from the length and quoting limits of a command line, including those cmd.exe
 * applies to a batch shim.
 */
export function prepareClaudeLaunchFiles(options: {
  systemContext?: string;
  bridge?: McpBridgeConfig;
}): ClaudeLaunchFiles {
  const mcpConfig = buildClaudeMcpConfig(options.bridge);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "babel-claude-"));
  const dispose = () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // Cleanup is best effort: a leftover directory must not replace the outcome of the turn.
    }
  };

  try {
    const args: string[] = [];
    const systemContext = options.systemContext?.trim();
    if (systemContext) {
      const promptPath = path.join(dir, "system-prompt.md");
      fs.writeFileSync(promptPath, systemContext, { encoding: "utf8", mode: 0o600 });
      args.push("--append-system-prompt-file", promptPath);
    }
    const configPath = path.join(dir, "mcp-config.json");
    fs.writeFileSync(configPath, JSON.stringify(mcpConfig), { encoding: "utf8", mode: 0o600 });
    args.push("--mcp-config", configPath, "--strict-mcp-config");
    return { dir, args, dispose };
  } catch (err) {
    dispose();
    throw err;
  }
}

/**
 * Name of the tool through which the Claude CLI takes the structured result of a turn started with
 * --json-schema, as observed in the stream of Claude CLI 2.1.341.
 */
export const CLAUDE_CLI_STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

/** Result subtypes that end a turn early without being failures, and the stop reason each maps to. */
const CLEAN_STOP_SUBTYPES: Readonly<Record<string, string>> = {
  error_max_turns: BABEL_STOP_REASONS.maxToolRounds,
  error_max_budget_usd: BABEL_STOP_REASONS.budgetExceeded,
  error_max_structured_output_retries: BABEL_STOP_REASONS.structuredOutputMissing
};

export interface ClaudeCliResultSummary {
  isError: boolean;
  /** Set whenever `isError` is true. */
  errorMessage?: string;
  stopReason: string;
  /** Final text reported by the CLI itself, when it reported one. */
  resultText?: string;
  /** Present only when an output schema was requested and the CLI returned a matching value. */
  structuredOutput?: unknown;
  usage: RequestUsage;
  costUsd?: number;
  ttftMs?: number;
  durationMs?: number;
}

function readClaudeCliUsage(msg: Record<string, unknown>): RequestUsage {
  const usage = emptyRequestUsage();
  if (msg.usage && typeof msg.usage === "object") {
    const reported = msg.usage as Record<string, unknown>;
    usage.inputTokens = readTokenCount(reported.input_tokens) ?? 0;
    usage.outputTokens = readTokenCount(reported.output_tokens) ?? 0;
    usage.cacheReadTokens = readTokenCount(reported.cache_read_input_tokens) ?? 0;
    usage.cacheWriteTokens = readTokenCount(reported.cache_creation_input_tokens) ?? 0;
  }

  const total = usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  if (total === 0 && msg.modelUsage && typeof msg.modelUsage === "object") {
    // A budget stop reports an all-zero usage block; the per-model totals still hold the real counts.
    for (const entry of Object.values(msg.modelUsage as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object") continue;
      const model = entry as Record<string, unknown>;
      usage.inputTokens += readTokenCount(model.inputTokens) ?? 0;
      usage.outputTokens += readTokenCount(model.outputTokens) ?? 0;
      usage.cacheReadTokens += readTokenCount(model.cacheReadInputTokens) ?? 0;
      usage.cacheWriteTokens += readTokenCount(model.cacheCreationInputTokens) ?? 0;
    }
  }
  return usage;
}

/**
 * The time to first token can never exceed the duration of the turn. The two figures come from
 * different clocks (the CLI reports its own duration, while a missing time to first token is
 * measured from process start), so the first is bounded by the second whenever a duration is known.
 */
function clampTtftToDuration(ttftMs: number | undefined, durationMs: number | undefined): number | undefined {
  if (ttftMs === undefined || durationMs === undefined) return ttftMs;
  return Math.min(ttftMs, durationMs);
}

/**
 * Short text preview of a `tool_result` block. Built-in tools report a string; MCP tools report a
 * list of content blocks, of which the text blocks are joined.
 */
function summarizeToolResultContent(content: unknown): string | undefined {
  if (typeof content === "string") return content.slice(0, 240);
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((block: unknown) => {
      if (!block || typeof block !== "object") return "";
      const entry = block as Record<string, unknown>;
      return entry.type === "text" && typeof entry.text === "string" ? entry.text : "";
    })
    .filter(Boolean)
    .join("\n");
  return text ? text.slice(0, 240) : undefined;
}

function describeClaudeCliError(msg: Record<string, unknown>): string {
  if (typeof msg.result === "string" && msg.result.trim()) return msg.result;
  if (Array.isArray(msg.errors)) {
    const details = msg.errors.filter(
      (entry): entry is string => typeof entry === "string" && entry.trim().length > 0
    );
    if (details.length > 0) return details.join("; ");
  }
  return "Claude CLI returned an error.";
}

/**
 * Interprets the final `result` event of a Claude CLI stream. Reaching the turn limit, the USD
 * budget or the structured-output retry limit is a normal stop with its own stop reason; every
 * other non-success result is an error. Pass `validateStructuredOutput` when the turn requested an
 * output schema: the returned value is then checked again before it is reported.
 */
export function summarizeClaudeCliResult(
  msg: Record<string, unknown>,
  validateStructuredOutput?: JsonSchemaValidator
): ClaudeCliResultSummary {
  const subtype = typeof msg.subtype === "string" ? msg.subtype : "";
  const cleanStopReason = Object.prototype.hasOwnProperty.call(CLEAN_STOP_SUBTYPES, subtype)
    ? CLEAN_STOP_SUBTYPES[subtype]
    : undefined;

  const summary: ClaudeCliResultSummary = {
    isError: cleanStopReason === undefined && (msg.is_error === true || msg.subtype !== "success"),
    stopReason: cleanStopReason ?? (typeof msg.stop_reason === "string" ? msg.stop_reason : "end_turn"),
    usage: readClaudeCliUsage(msg)
  };
  if (typeof msg.result === "string") summary.resultText = msg.result;
  if (typeof msg.total_cost_usd === "number") summary.costUsd = msg.total_cost_usd;
  const durationMs = typeof msg.duration_ms === "number" ? msg.duration_ms : undefined;
  const ttftMs = clampTtftToDuration(typeof msg.ttft_ms === "number" ? msg.ttft_ms : undefined, durationMs);
  if (ttftMs !== undefined) summary.ttftMs = ttftMs;
  if (durationMs !== undefined) summary.durationMs = durationMs;

  if (summary.isError) {
    summary.errorMessage = describeClaudeCliError(msg);
    return summary;
  }

  if (validateStructuredOutput && cleanStopReason === undefined) {
    const submitted = msg.structured_output;
    if (submitted === undefined || submitted === null) {
      summary.stopReason = BABEL_STOP_REASONS.structuredOutputMissing;
    } else {
      const validation = validateStructuredOutput(submitted);
      if (validation.valid) {
        summary.structuredOutput = submitted;
        summary.stopReason = BABEL_STOP_REASONS.structuredOutput;
      } else {
        summary.isError = true;
        summary.errorMessage = `The Claude CLI returned structured output that does not match the requested schema:\n${formatJsonSchemaIssues(validation.issues, validation.truncated)}`;
      }
    }
  }
  return summary;
}

function inheritedCliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("ELECTRON_")) delete env[key];
  }
  return env;
}

export type CliFlagSupport = "supported" | "unsupported" | "inconclusive";

const MAX_TURNS_PROBE_ARGUMENT = "babel-probe";
const MAX_TURNS_PROBE_TIMEOUT_MS = 5_000;
const INCONCLUSIVE_PROBE_TTL_MS = 60_000;

/**
 * Classifies the reply of the Claude CLI to `--print --max-turns <non-numeric>`. An option parser
 * that knows the flag rejects the argument (or, where the argument is not validated, reports the
 * missing prompt); a parser that does not know the flag reports an unknown option.
 */
export function classifyMaxTurnsProbeOutput(output: string): CliFlagSupport {
  if (/unknown option[^\n]*--max-turns/i.test(output)) return "unsupported";
  if (/--max-turns[^\n]*(invalid|must be a number)/i.test(output)) return "supported";
  if (/input must be provided/i.test(output)) return "supported";
  return "inconclusive";
}

const maxTurnsProbeCache = new Map<string, { expiresAt: number; probe: Promise<CliFlagSupport> }>();

function runMaxTurnsProbe(binaryPath: string): Promise<CliFlagSupport> {
  return new Promise<CliFlagSupport>((resolve) => {
    const target = resolveCliSpawn(binaryPath, ["--print", "--max-turns", MAX_TURNS_PROBE_ARGUMENT]);
    let output = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (support: CliFlagSupport) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(support);
    };

    let child: ChildProcess;
    try {
      child = spawn(target.command, target.args, {
        cwd: os.tmpdir(),
        env: inheritedCliEnv(),
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch {
      finish("inconclusive");
      return;
    }

    timer = setTimeout(() => {
      killProcessTree(child);
      finish("inconclusive");
    }, MAX_TURNS_PROBE_TIMEOUT_MS);
    const collect = (chunk: string) => {
      output = (output + chunk).slice(-8192);
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", collect);
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", collect);
    child.on("error", () => finish("inconclusive"));
    child.on("close", () => finish(classifyMaxTurnsProbeOutput(output)));
  });
}

/**
 * Asks the Claude CLI at `binaryPath` whether its option parser accepts `--max-turns`. The probe
 * passes a non-numeric value with stdin closed, so the CLI exits while validating its arguments
 * and never starts a session or contacts a model. Conclusive answers are cached per binary build;
 * inconclusive ones (timeout, spawn failure, unrecognized output) are retried after a short delay.
 */
export function probeClaudeMaxTurnsSupport(binaryPath: string): Promise<CliFlagSupport> {
  let key = binaryPath;
  try {
    const stat = fs.statSync(binaryPath);
    key = `${binaryPath}::${stat.mtimeMs}::${stat.size}`;
  } catch {
    // A missing or unreadable binary makes the probe itself report "inconclusive".
  }
  const cached = maxTurnsProbeCache.get(key);
  if (cached && Date.now() < cached.expiresAt) return cached.probe;

  const entry = { expiresAt: Number.POSITIVE_INFINITY, probe: runMaxTurnsProbe(binaryPath) };
  maxTurnsProbeCache.set(key, entry);
  void entry.probe.then((support) => {
    if (support === "inconclusive") entry.expiresAt = Date.now() + INCONCLUSIVE_PROBE_TTL_MS;
  });
  return entry.probe;
}

/** Most recent messages carried into a CLI session that starts without one to resume. */
const SEEDED_RECENT_MESSAGES = 10;
const SEEDED_MESSAGE_MAX_CHARS = 3000;
/** Bound for one pinned entry; what exceeds it is cut with an explicit marker. */
const SEEDED_PINNED_MAX_CHARS = 16_000;

/**
 * The part of `history` that seeds a CLI session which has nothing to resume: every pinned entry,
 * which stands in for conversation no longer replayed, followed by the most recent messages.
 */
export function renderPriorConversation(history: readonly ConversationMessage[]): string {
  const pinned = history
    .filter((m) => m.pinned && m.content.trim())
    .map((m) => clampHeadTail(m.content.trim(), SEEDED_PINNED_MAX_CHARS));
  const recent = history
    .filter((m) => !m.pinned)
    .slice(-SEEDED_RECENT_MESSAGES)
    .filter((m) => m.content.trim())
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${leadingChars(m.content.trim(), SEEDED_MESSAGE_MAX_CHARS)}`);
  return [...pinned, ...recent].join("\n\n");
}

export async function runClaudeCliTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
  assertTurnGuardrails("cli", input);
  const validateStructuredOutput = input.outputSchema ? compileJsonSchema(input.outputSchema) : undefined;

  const detected = detectCliBinary("claude", input.cliBinaryPath);
  if (!detected.binaryPath) {
    throw new Error("Claude Code CLI was not found on this machine.");
  }
  const binaryPath = detected.binaryPath;

  // A turn that runs without tools gets no bridge either, whatever the caller attached.
  const bridge = input.enableTools === false ? undefined : input.mcpBridge;
  const bridgeServerName = bridge ? resolveBridgeServerName(bridge) : undefined;

  const normalizedCwd = path.resolve(input.workspaceDir);
  const modelToSend = input.upstreamModelId || input.modelId;
  const args: string[] = [
    "--print",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model", modelToSend
  ];
  args.push(...buildClaudeGuardrailArgs(input, binaryPath));
  if (input.effort) {
    args.push("--effort", input.effort);
  }
  if (input.runtimeSessionId) {
    args.push("--resume", input.runtimeSessionId);
  }
  let turnLimitNotice: string | undefined;
  if (typeof input.maxToolRounds === "number" && Number.isFinite(input.maxToolRounds) && input.maxToolRounds >= 1) {
    const support = await probeClaudeMaxTurnsSupport(binaryPath);
    if (input.signal?.aborted) throw new Error("Execution aborted by user.");
    if (support === "supported") {
      args.push("--max-turns", String(Math.floor(input.maxToolRounds)));
    } else {
      turnLimitNotice =
        support === "unsupported"
          ? "The installed Claude CLI does not accept --max-turns; the tool-round limit is not enforced for this turn."
          : "Could not determine whether the installed Claude CLI accepts --max-turns; the tool-round limit is not enforced for this turn.";
    }
  }
  args.push(...buildClaudePermissionArgs({ enableTools: input.enableTools, permissionMode: input.permissionMode, bridge }));
  if (bridgeServerName) {
    // Without a rule the CLI would ask before every MCP call. The bridge's tools are therefore
    // allowed as a whole: which tools a turn may use is decided by what the bridge exposes to it,
    // and which of their calls need approval by the hooks of the bridge.
    args.push("--allowedTools", `mcp__${bridgeServerName}`);
  }

  const childEnv = inheritedCliEnv();
  // Subagent calls over the bridge can run for a long time; the bridge reports progress while
  // they do, and the idle limit is switched off so a delayed report never aborts one.
  if (bridge) childEnv[MCP_TOOL_IDLE_TIMEOUT_ENV] = "0";
  if (input.baseUrl) {
    // Claude Code CLI appends /v1/messages itself, so strip any OpenAI-style /v1 suffix
    const cleanBase = input.baseUrl
      .trim()
      .replace(/\/v1(\/(messages|chat\/completions))?\/?$/i, "")
      .replace(/\/+$/, "");
    if (cleanBase) childEnv.ANTHROPIC_BASE_URL = cleanBase;
  }
  if (input.apiKey) childEnv.ANTHROPIC_AUTH_TOKEN = input.apiKey;
  if (input.caCertPath) childEnv.NODE_EXTRA_CA_CERTS = input.caCertPath;

  // A conversation the CLI holds no session for is carried into stdin: one that started on another
  // model or runtime, or one whose CLI session was dropped by a compaction.
  let promptToSend = input.prompt;
  if (!input.runtimeSessionId && input.history && input.history.length > 0) {
    const prior = renderPriorConversation(input.history);
    if (prior) {
      promptToSend = `Prior conversation context:\n${prior}\n\nCurrent user message:\n${input.prompt}`;
    }
  }

  const startedAt = Date.now();
  let firstTokenAt: number | undefined;
  let sawThinkingStatus = false;
  let sawStreamingStatus = false;
  let needParagraphBreak = false;
  let runtimeSessionId: string | undefined;
  let streamedText = "";
  let streamedThinking = "";
  let finalText = "";
  let stopReason = "end_turn";
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let costUsd: number | undefined;
  let ttftMs: number | undefined;
  let durationMs: number | undefined;
  let sawResult = false;
  let isError = false;
  let errorMessage: string | undefined;
  let structuredOutput: unknown;
  let stderrBuffer = "";
  const activeTools = new Map<string, { name: string; startedAt: number }>();

  input.onEvent({ type: "status", status: "connecting", detail: `Starting Claude CLI (${modelToSend})` });
  if (turnLimitNotice) {
    input.onEvent({ type: "status", status: "connecting", detail: turnLimitNotice });
  }

  const resolveTtftMs = (turnDurationMs: number | undefined): number | undefined =>
    clampTtftToDuration(ttftMs ?? (firstTokenAt ? firstTokenAt - startedAt : undefined), turnDurationMs);

  const launchFiles = prepareClaudeLaunchFiles({ systemContext: input.systemContext, bridge });
  const completion = new Promise<AdapterRunResult>((resolve, reject) => {
    const target = resolveCliSpawn(binaryPath, [...args, ...launchFiles.args]);

    const child = spawn(target.command, target.args, {
      cwd: normalizedCwd,
      env: childEnv,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });

    const onAbort = () => killProcessTree(child);
    if (input.signal) {
      if (input.signal.aborted) {
        killProcessTree(child);
        return reject(new Error("Execution aborted by user."));
      }
      input.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdin.on("error", () => {});
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrBuffer = (stderrBuffer + chunk).slice(-16384);
    });

    child.stdout.setEncoding("utf8");
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.replace(/\r$/, "").trim();
      if (!trimmed.startsWith("{")) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      if (typeof msg.session_id === "string") runtimeSessionId = msg.session_id;

      if (msg.type === "system" && msg.subtype === "init") {
        input.onEvent({
          type: "session.init",
          sessionId: input.sessionId,
          runtimeSessionId,
          runtime: "claude-code",
          model: typeof msg.model === "string" ? msg.model : input.modelId
        });
        return;
      }

      if (msg.type === "stream_event" && msg.event && typeof msg.event === "object") {
        const ev = msg.event as Record<string, unknown>;
        if (ev.type === "content_block_delta" && ev.delta && typeof ev.delta === "object") {
          const d = ev.delta as Record<string, unknown>;
          if (d.type === "thinking_delta" && typeof d.thinking === "string") {
            if (!firstTokenAt) firstTokenAt = Date.now();
            if (!sawThinkingStatus) {
              sawThinkingStatus = true;
              input.onEvent({ type: "status", status: "thinking", detail: "Reasoning" });
            }
            streamedThinking += d.thinking;
            input.onEvent({ type: "thinking.delta", text: d.thinking });
          } else if (d.type === "text_delta" && typeof d.text === "string") {
            if (!firstTokenAt) firstTokenAt = Date.now();
            if (!sawStreamingStatus) {
              sawStreamingStatus = true;
              input.onEvent({ type: "status", status: "streaming" });
            }
            if (needParagraphBreak && streamedText.length > 0 && !streamedText.endsWith("\n\n")) {
              const sep = streamedText.endsWith("\n") ? "\n" : "\n\n";
              streamedText += sep;
              input.onEvent({ type: "text.delta", text: sep });
            }
            needParagraphBreak = false;
            streamedText += d.text;
            input.onEvent({ type: "text.delta", text: d.text });
          }
        }
        return;
      }

      if (msg.type === "assistant" && msg.message && typeof msg.message === "object") {
        const content = Array.isArray((msg.message as Record<string, unknown>).content)
          ? ((msg.message as Record<string, unknown>).content as Array<Record<string, unknown>>)
          : [];
        for (const b of content) {
          if (b.type === "text" && typeof b.text === "string") finalText = b.text;
          if (b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
            needParagraphBreak = true;
            if (!activeTools.has(b.id)) {
              activeTools.set(b.id, { name: b.name, startedAt: Date.now() });
              input.onEvent({ type: "status", status: "running_tool", detail: b.name });
              input.onEvent({
                type: "tool.start",
                callId: b.id,
                name: b.name,
                inputSummary: JSON.stringify(b.input ?? {}).slice(0, 120)
              });
            }
          }
        }
        return;
      }

      if (msg.type === "user" && msg.message && typeof msg.message === "object") {
        const content = Array.isArray((msg.message as Record<string, unknown>).content)
          ? ((msg.message as Record<string, unknown>).content as Array<Record<string, unknown>>)
          : [];
        for (const b of content) {
          if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
            const meta = activeTools.get(b.tool_use_id);
            input.onEvent({
              type: "tool.end",
              callId: b.tool_use_id,
              name: meta?.name ?? "tool",
              ok: b.is_error !== true,
              durationMs: meta ? Date.now() - meta.startedAt : undefined,
              outputSummary: summarizeToolResultContent(b.content)
            });
            activeTools.delete(b.tool_use_id);
          }
        }
        return;
      }

      if (msg.type === "result") {
        sawResult = true;
        const summary = summarizeClaudeCliResult(msg, validateStructuredOutput);
        isError = summary.isError;
        stopReason = summary.stopReason;
        structuredOutput = summary.structuredOutput;
        costUsd = summary.costUsd;
        ttftMs = summary.ttftMs;
        durationMs = summary.durationMs;
        inputTokens = summary.usage.inputTokens;
        outputTokens = summary.usage.outputTokens;
        cacheReadTokens = summary.usage.cacheReadTokens;
        cacheWriteTokens = summary.usage.cacheWriteTokens;
        if (isError) {
          errorMessage = summary.errorMessage;
        } else {
          const rText = summary.resultText ?? finalText;
          if (!streamedText && rText) {
            streamedText = rText;
            input.onEvent({ type: "text.delta", text: rText });
          }
          const finalOutput = rText || finalText || streamedText;
          input.onEvent({
            type: "usage.update",
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            costUsd,
            ttftMs: resolveTtftMs(durationMs),
            durationMs
          });
          input.onEvent({
            type: "turn.complete",
            stopReason,
            resultText: finalOutput,
            runtimeSessionId,
            ...(structuredOutput !== undefined ? { structuredOutput } : {})
          });
        }
      }
    });

    child.stdin.write(promptToSend, "utf8");
    child.stdin.end();

    child.on("error", (err) => {
      input.signal?.removeEventListener("abort", onAbort);
      rl.close();
      reject(err);
    });

    child.on("close", (code) => {
      input.signal?.removeEventListener("abort", onAbort);
      rl.close();
      if (input.signal?.aborted) return reject(new Error("Execution aborted by user."));
      if (!sawResult) {
        return reject(new Error(stderrBuffer.trim().slice(0, 400) || `Claude CLI exited with code ${code ?? -1}`));
      }
      if (isError) return reject(new Error(errorMessage || "Claude CLI failed."));
      const turnDurationMs = durationMs ?? Date.now() - startedAt;
      resolve({
        runtime: "claude-code",
        runtimeSessionId,
        text: streamedText || finalText,
        thinking: streamedThinking,
        stopReason,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        costUsd,
        ttftMs: resolveTtftMs(turnDurationMs),
        durationMs: turnDurationMs,
        ...(structuredOutput !== undefined ? { structuredOutput } : {})
      });
    });
  });

  try {
    return await completion;
  } finally {
    // The files hold the turn's bridge token: they are removed however the turn ended.
    launchFiles.dispose();
  }
}
