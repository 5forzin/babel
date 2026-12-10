import crypto from "node:crypto";
import type {
  NormalizedAgentEvent,
  PendingPermissionRequest,
  PermissionDecision,
  PermissionMode
} from "@babel-harness/contracts";
import {
  MAX_TOOL_RESULT_CHARS,
  summarizeToolArgs,
  type AgentToolSpec,
  type ToolGateDecision
} from "@babel-harness/runtime-adapters";

/**
 * The permission gate of the daemon: it decides, call by call, whether a tool that changes files
 * or runs commands may execute, and asks a person when the permission mode of the turn says so.
 *
 * The same gate serves both kinds of runtime. Tools that Babel executes itself (every tool of an
 * HTTP runtime, and the Babel tools a Claude CLI turn calls over its bridge) reach it through the
 * `beforeToolExecute` hook of the tool execution seam. The built-in tools of the Claude CLI reach
 * it through the permission prompt tool that the CLI calls before it runs them.
 *
 * | mode   | file edits        | commands          |
 * | ------ | ----------------- | ----------------- |
 * | review | tools not offered | tools not offered |
 * | ask    | asks              | asks              |
 * | auto   | allowed           | asks              |
 * | full   | allowed           | allowed           |
 *
 * "Asks" needs a client that answers. A turn started without one is refused whatever would have
 * asked, at once, so that a turn nobody watches never waits.
 */

export type PermissionEvent = Extract<NormalizedAgentEvent, { type: "permission.request" | "permission.resolved" }>;

/** Bridge tool through which the Claude CLI asks for approval of its built-in tools. */
export const PERMISSION_PROMPT_TOOL_NAME = "babel_approve";

/** What a tool call does, as far as approval is concerned. */
export type PermissionToolKind = "edit" | "exec" | "other";

const EDIT_TOOLS: ReadonlySet<string> = new Set(["babel_fs_edit", "babel_fs_write", "Edit", "Write", "NotebookEdit"]);
const SHELL_TOOLS: ReadonlySet<string> = new Set(["babel_shell_exec", "Bash", "PowerShell"]);
/** Tool that runs a command on a paired Babel Node, whatever node the turn itself works on. */
export const REMOTE_SPAWN_TOOL_NAME = "babel_remote_spawn";

/**
 * The tools of Babel's own that need approval below full mode. They are exactly the tools a review
 * turn is not offered; every other Babel tool is available to a read-only turn and is never gated.
 */
export const GATED_BABEL_TOOLS: ReadonlySet<string> = new Set([
  "babel_fs_edit",
  "babel_fs_write",
  "babel_shell_exec",
  REMOTE_SPAWN_TOOL_NAME
]);

export function classifyPermissionTool(toolName: string): PermissionToolKind {
  if (EDIT_TOOLS.has(toolName)) return "edit";
  if (SHELL_TOOLS.has(toolName) || toolName === REMOTE_SPAWN_TOOL_NAME) return "exec";
  return "other";
}

/** True when `mode` lets a call of `kind` run without asking anybody. */
export function permissionModeAllows(mode: PermissionMode, kind: PermissionToolKind): boolean {
  if (mode === "full") return true;
  return mode === "auto" && kind === "edit";
}

const MAX_TOOL_NAME_CHARS = 120;
const MAX_SUMMARY_CHARS = 240;
const MAX_DETAIL_CHARS = 2_000;
const MAX_REASON_CHARS = 2_000;
const MAX_KEYED_COMMAND_CHARS = 2_000;

/**
 * True for a character that could redraw, reorder or hide part of an approval prompt: control
 * characters other than tab and line feed, zero-width characters, directional marks and overrides,
 * and the line and paragraph separators.
 */
function isUnsafePreviewChar(code: number): boolean {
  return (
    code <= 0x08 ||
    (code >= 0x0b && code <= 0x1f) ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2069) ||
    code === 0xfeff
  );
}

/** Makes text from a tool call safe to display: line ends are normalized and unsafe characters escaped. */
export function sanitizePreviewText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[^\x20-\x7e\n\t]/g, (char) => {
    const code = char.charCodeAt(0);
    return isUnsafePreviewChar(code) ? `\\u${code.toString(16).padStart(4, "0")}` : char;
  });
}

function clip(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

/**
 * The name of a tool as a request shows it. The Claude CLI names the tool it asks about, and that
 * name can come from an MCP server outside Babel, so it is displayed as one bounded, escaped line.
 */
function displayToolName(toolName: string): string {
  return clip(sanitizePreviewText(toolName).replace(/\s+/g, " ").trim(), MAX_TOOL_NAME_CHARS) || "(unnamed tool)";
}

function summaryLine(text: string): string {
  const clean = sanitizePreviewText(text).trim();
  const lineEnd = clean.indexOf("\n");
  return clip(lineEnd === -1 ? clean : `${clean.slice(0, lineEnd).trimEnd()} …`, MAX_SUMMARY_CHARS);
}

function detailText(text: string): string {
  const clean = sanitizePreviewText(text).trim();
  if (clean.length <= MAX_DETAIL_CHARS) return clean;
  return `${clean.slice(0, MAX_DETAIL_CHARS)}\n… (${clean.length - MAX_DETAIL_CHARS} more characters)`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Lists the arguments of a call, one per entry, leaving out the keys in `omit`. */
function renderArguments(args: Record<string, unknown>, omit: readonly string[]): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (omit.includes(key) || value === undefined) continue;
    if (typeof value === "string") {
      parts.push(value.includes("\n") || value.length > 80 ? `${key}:\n${value}` : `${key}: ${value}`);
    } else {
      parts.push(`${key}: ${JSON.stringify(value)}`);
    }
  }
  return parts.join("\n");
}

// Every character below can start a second command, substitute one, group commands or redirect a
// stream in at least one of the shells the tools run (sh, bash, PowerShell): separators and
// background jobs (; & |), substitution and grouping (` ( ) { }), redirection (< >), and every
// line break or other control character except the tab. Quoting is deliberately not interpreted:
// a command that merely contains one of them is treated as compound.
const SHELL_COMPOUND_PATTERN = /[;&|`<>(){}\x00-\x08\x0a-\x1f\x7f]/;

// Line breaks outside ASCII, which PowerShell reads like a line feed: next line, line separator
// and paragraph separator.
const UNICODE_LINE_BREAKS: readonly number[] = [0x85, 0x2028, 0x2029];

function isCompoundCommand(text: string): boolean {
  if (SHELL_COMPOUND_PATTERN.test(text)) return true;
  for (let index = 0; index < text.length; index += 1) {
    if (UNICODE_LINE_BREAKS.includes(text.charCodeAt(index))) return true;
  }
  return false;
}

// Programs whose first argument names a subcommand. An approval for the session covers such a
// program together with that subcommand, whatever arguments follow (`git status`, `pnpm test`).
// For every other program a first argument is as likely an operand as a subcommand (`rm build`),
// so an approval covers the exact command only. The list names common tools and is not exhaustive.
const SUBCOMMAND_PROGRAMS: ReadonlySet<string> = new Set([
  "git", "gh", "npm", "pnpm", "yarn", "bun", "npx", "deno", "cargo", "go", "dotnet", "pip", "pip3", "uv", "poetry",
  "make", "docker", "kubectl"
]);

// Subcommands that run what their next argument names (`npm run build`, `pnpm exec tsc`), so the
// key reaches one argument further.
const PASS_THROUGH_SUBCOMMANDS: ReadonlySet<string> = new Set(["run", "run-script", "exec", "dlx", "x"]);

const PLAIN_WORD_PATTERN = /^[A-Za-z][A-Za-z0-9_.:/\\@+-]*$/;

/**
 * Names the commands that an approval "for the session" of `command` covers, or returns null when
 * the command has to be approved every time. A later command is covered only when its own key
 * equals an approved one, so a compound command, which has no key, is never covered.
 *
 * - `git status --short` and other subcommands of a known tool: the tool and the subcommand.
 * - `npm run build --watch`: the tool, the subcommand and what it runs.
 * - any other plain command: its exact text.
 */
export function shellApprovalKey(command: string): string | null {
  const text = command.trim();
  if (!text || text.length > MAX_KEYED_COMMAND_CHARS || isCompoundCommand(text)) return null;

  const words = text.split(/[ \t]+/);
  // The program has to be named exactly as listed: a path to it, or another spelling, is not
  // taken for the same program.
  const program = (words[0] ?? "").replace(/\.(exe|cmd|bat)$/i, "");
  const subcommand = words[1];
  if (!SUBCOMMAND_PROGRAMS.has(program) || subcommand === undefined || !PLAIN_WORD_PATTERN.test(subcommand)) {
    return `exact ${text}`;
  }
  if (!PASS_THROUGH_SUBCOMMANDS.has(subcommand)) return `prefix ${program} ${subcommand}`;
  const target = words[2];
  return target !== undefined && PLAIN_WORD_PATTERN.test(target)
    ? `prefix ${program} ${subcommand} ${target}`
    : `exact ${text}`;
}

export interface PermissionSubject {
  kind: PermissionToolKind;
  /** One line that identifies the call: the command, or the path of the file. */
  inputSummary: string;
  /** Longer preview, present when it shows more than the summary. */
  detail?: string;
  /** Key of a session-wide approval, or null when the call has to be approved every time. */
  alwaysKey: string | null;
}

/** Describes a tool call to the person who approves it, and names what an "always" would cover. */
export function describePermissionSubject(toolName: string, args: Record<string, unknown>): PermissionSubject {
  const kind = classifyPermissionTool(toolName);

  if (kind === "exec") {
    const command = typeof args.command === "string" ? args.command : "";
    if (!command.trim()) {
      return { kind, inputSummary: summaryLine(JSON.stringify(args)), alwaysKey: null };
    }
    const inputSummary = summaryLine(command);
    if (toolName !== REMOTE_SPAWN_TOOL_NAME) {
      const preview = detailText(command);
      const key = shellApprovalKey(command);
      return {
        kind,
        inputSummary,
        ...(preview !== inputSummary ? { detail: preview } : {}),
        alwaysKey: key === null ? null : `${toolName}\n${key}`
      };
    }
    // A command delegated to a paired node is approved for that node and that workspace only.
    const node = typeof args.nodeId === "string" ? args.nodeId.trim() : "";
    const remoteDir = typeof args.workspaceDir === "string" ? args.workspaceDir.trim() : "";
    const key = node ? shellApprovalKey(command) : null;
    return {
      kind,
      inputSummary,
      detail: detailText(`Babel Node: ${node || "(none named)"}${remoteDir ? `\nWorkspace: ${remoteDir}` : ""}\n${command}`),
      alwaysKey: key === null ? null : [toolName, node, remoteDir, key].join("\n")
    };
  }

  if (kind === "edit") {
    const pathKey = ["path", "file_path", "notebook_path"].find((key) => typeof args[key] === "string" && args[key]);
    const rest = renderArguments(args, pathKey ? [pathKey] : []);
    return {
      kind,
      inputSummary: summaryLine(pathKey ? String(args[pathKey]) : summarizeToolArgs(args)),
      ...(rest ? { detail: detailText(rest) } : {}),
      // An approval for the session covers the tool as a whole.
      alwaysKey: toolName
    };
  }

  const inputSummary = summaryLine(summarizeToolArgs(args));
  const rest = detailText(renderArguments(args, []));
  return {
    kind,
    inputSummary,
    ...(rest && rest !== inputSummary ? { detail: rest } : {}),
    alwaysKey: toolName
  };
}

/** Where the permission requests of a turn are shown, and on whose behalf they are made. */
export interface PermissionRoute {
  /** Session whose clients answer: requests are listed under it and its approvals apply. */
  sessionId: string;
  /** Sends an event into the turn stream of that session. */
  emit: (event: PermissionEvent) => void;
  /** Set when the call is not made by the session's own turn, for example by one of its subagents. */
  requestedBy?: string;
}

export interface PermissionOutcome {
  decision: PermissionDecision;
  /** Text a client gave with a refusal. */
  reason?: string;
  /**
   * How the request ended: a client answered it, an approval given to another request covered it,
   * or it was cancelled because its turn was aborted, its session was removed or the daemon stopped.
   */
  settledBy: "client" | "session-approval" | "abort" | "session-cleared" | "shutdown";
}

export interface PermissionRequestInput {
  sessionId: string;
  toolName: string;
  inputSummary: string;
  detail?: string;
  /** Key under which "always" is remembered; null makes the request one that cannot be remembered. */
  alwaysKey: string | null;
  /** Cancels the request: it is then refused at once. */
  signal?: AbortSignal;
  /** Receives the events of this request in addition to the broadcast, typically the turn stream. */
  emit?: (event: PermissionEvent) => void;
}

/** One call that asks the gate whether it may run. */
export interface PermissionCheck {
  /** Session whose clients are asked and whose session-wide approvals apply. */
  sessionId: string;
  permissionMode: PermissionMode;
  /** True when a client of the session answers permission requests. */
  interactive: boolean;
  toolName: string;
  args: Record<string, unknown>;
  /**
   * True when the runtime that executes the tool has already decided that this call needs
   * approval, as the Claude CLI has when it calls its permission prompt tool. The mode then no
   * longer lets the call pass by itself: only a remembered approval or an answer does.
   */
  escalated?: boolean;
  /**
   * Babel Node the tools of the turn run on, when it is not this machine. The request names it,
   * and an approval for the session then covers that node only.
   */
  remoteNodeId?: string;
  requestedBy?: string;
  signal?: AbortSignal;
  emit?: (event: PermissionEvent) => void;
}

export interface PermissionGateOptions {
  /** Receives every permission event of every session, for clients that follow the daemon as a whole. */
  broadcast?: (event: PermissionEvent) => void;
}

interface PendingEntry {
  request: PendingPermissionRequest;
  alwaysKey: string | null;
  emit?: (event: PermissionEvent) => void;
  finish: (outcome: PermissionOutcome) => void;
}

const ABORTED_REASON = "Execution aborted by user.";

function describeRefusal(outcome: PermissionOutcome, toolName: string): string {
  if (outcome.settledBy === "abort") return ABORTED_REASON;
  if (outcome.settledBy !== "client") {
    return `Permission request cancelled: the session was closed before "${toolName}" was approved. The call was not executed.`;
  }
  return (
    `Permission denied by the user: "${toolName}" was not executed.` +
    (outcome.reason ? ` Reason: ${outcome.reason}` : "") +
    " Do not retry the call unless the user asks for it."
  );
}

function describeUnattendedRefusal(toolName: string, mode: PermissionMode): string {
  return (
    `Permission denied: "${toolName}" needs approval in "${mode}" mode, and nobody can be asked in this turn. ` +
    "The call was not executed. Do not retry it or work around it: finish what does not need approval and report what was blocked. " +
    'The user can allow it by running the turn in "full" mode, or from a client that answers permission requests.'
  );
}

export class PermissionGateService {
  private readonly pending = new Map<string, Map<string, PendingEntry>>();
  private readonly approvals = new Map<string, Set<string>>();
  private closed = false;

  constructor(private readonly options: PermissionGateOptions = {}) {}

  /** Requests that still wait for an answer, across all sessions. */
  get pendingCount(): number {
    let count = 0;
    for (const requests of this.pending.values()) count += requests.size;
    return count;
  }

  listPending(sessionId: string): PendingPermissionRequest[] {
    return Array.from(this.pending.get(sessionId)?.values() ?? [], (entry) => ({ ...entry.request }));
  }

  hasSessionApproval(sessionId: string, alwaysKey: string): boolean {
    return this.approvals.get(sessionId)?.has(alwaysKey) === true;
  }

  /**
   * Shows a request to the clients of its session and resolves with their answer. The promise
   * never rejects and never stays open: when the signal fires, the session is cleared or the gate
   * is closed, it resolves with a refusal.
   */
  requestApproval(input: PermissionRequestInput): Promise<PermissionOutcome> {
    if (this.closed) return Promise.resolve({ decision: "deny", settledBy: "shutdown" });
    if (input.signal?.aborted) return Promise.resolve({ decision: "deny", settledBy: "abort" });

    return new Promise<PermissionOutcome>((resolve) => {
      const request: PendingPermissionRequest = {
        requestId: `perm_${crypto.randomBytes(8).toString("hex")}`,
        sessionId: input.sessionId,
        toolName: displayToolName(input.toolName),
        inputSummary: input.inputSummary,
        ...(input.detail ? { detail: input.detail } : {}),
        canAlwaysAllow: input.alwaysKey !== null,
        createdAt: new Date().toISOString()
      };
      const onAbort = (): void => {
        this.settle(input.sessionId, request.requestId, { decision: "deny", settledBy: "abort" });
      };
      const entry: PendingEntry = {
        request,
        alwaysKey: input.alwaysKey,
        emit: input.emit,
        finish: (outcome) => {
          input.signal?.removeEventListener("abort", onAbort);
          resolve(outcome);
        }
      };

      let requests = this.pending.get(input.sessionId);
      if (!requests) {
        requests = new Map();
        this.pending.set(input.sessionId, requests);
      }
      requests.set(request.requestId, entry);
      input.signal?.addEventListener("abort", onAbort, { once: true });

      this.publish(entry, {
        type: "permission.request",
        requestId: request.requestId,
        sessionId: request.sessionId,
        toolName: request.toolName,
        inputSummary: request.inputSummary,
        ...(request.detail ? { detail: request.detail } : {}),
        canAlwaysAllow: request.canAlwaysAllow
      });
    });
  }

  /**
   * Answers a pending request. Returns false when the session has no such request, which is also
   * the case once it has been answered or cancelled. "always" on a request that cannot be
   * remembered counts as "allow".
   */
  resolve(sessionId: string, requestId: string, decision: PermissionDecision, reason?: string): boolean {
    const entry = this.pending.get(sessionId)?.get(requestId);
    if (!entry) return false;
    const effective: PermissionDecision = decision === "always" && entry.alwaysKey === null ? "allow" : decision;
    const text = effective === "deny" ? reason?.trim() : undefined;
    return this.settle(sessionId, requestId, {
      decision: effective,
      settledBy: "client",
      ...(text ? { reason: clip(sanitizePreviewText(text), MAX_REASON_CHARS) } : {})
    });
  }

  /** Refuses what the session still waits for and forgets its session-wide approvals. */
  clearSession(sessionId: string): void {
    this.cancelPending(sessionId, "session-cleared");
    this.approvals.delete(sessionId);
  }

  /** Refuses every pending request and forgets every approval. Later requests are refused at once. */
  close(): void {
    this.closed = true;
    for (const sessionId of Array.from(this.pending.keys())) this.cancelPending(sessionId, "shutdown");
    this.approvals.clear();
  }

  /**
   * Decides whether a call may run: by the permission mode, by an approval remembered for the
   * session, or by asking. Without a client that answers, a call that would have asked is refused.
   */
  async authorize(check: PermissionCheck): Promise<ToolGateDecision> {
    const subject = describePermissionSubject(check.toolName, check.args);
    if (!check.escalated && permissionModeAllows(check.permissionMode, subject.kind)) return { allow: true };
    if (check.permissionMode === "review") {
      return {
        allow: false,
        reason: `Permission denied: "${check.toolName}" is not available in "review" mode, which is read-only. The call was not executed.`
      };
    }
    const alwaysKey =
      subject.alwaysKey !== null && check.remoteNodeId ? `node ${check.remoteNodeId}\n${subject.alwaysKey}` : subject.alwaysKey;
    if (alwaysKey !== null && this.hasSessionApproval(check.sessionId, alwaysKey)) return { allow: true };
    if (!check.interactive) {
      return { allow: false, reason: describeUnattendedRefusal(check.toolName, check.permissionMode) };
    }

    const notes = [
      check.requestedBy ? `Requested by ${summaryLine(check.requestedBy)}.` : "",
      check.remoteNodeId ? `Runs on Babel Node ${summaryLine(check.remoteNodeId)}.` : "",
      subject.detail ?? ""
    ];
    const detail = notes.filter(Boolean).join("\n");
    const outcome = await this.requestApproval({
      sessionId: check.sessionId,
      toolName: check.toolName,
      inputSummary: subject.inputSummary,
      ...(detail ? { detail } : {}),
      alwaysKey,
      signal: check.signal,
      emit: check.emit
    });
    return outcome.decision === "deny"
      ? { allow: false, reason: describeRefusal(outcome, check.toolName) }
      : { allow: true };
  }

  private cancelPending(sessionId: string, settledBy: "session-cleared" | "shutdown"): void {
    for (const requestId of Array.from(this.pending.get(sessionId)?.keys() ?? [])) {
      this.settle(sessionId, requestId, { decision: "deny", settledBy });
    }
  }

  private settle(sessionId: string, requestId: string, outcome: PermissionOutcome): boolean {
    const requests = this.pending.get(sessionId);
    const entry = requests?.get(requestId);
    if (!requests || !entry) return false;
    requests.delete(requestId);
    if (requests.size === 0) this.pending.delete(sessionId);

    this.publish(entry, { type: "permission.resolved", requestId, sessionId, decision: outcome.decision });
    entry.finish(outcome);

    if (outcome.decision === "always" && entry.alwaysKey !== null) {
      let approved = this.approvals.get(sessionId);
      if (!approved) {
        approved = new Set();
        this.approvals.set(sessionId, approved);
      }
      approved.add(entry.alwaysKey);
      // Requests the new approval covers no longer need an answer of their own.
      for (const [otherId, other] of Array.from(this.pending.get(sessionId)?.entries() ?? [])) {
        if (other.alwaysKey === entry.alwaysKey) {
          this.settle(sessionId, otherId, { decision: "allow", settledBy: "session-approval" });
        }
      }
    }
    return true;
  }

  private publish(entry: PendingEntry, event: PermissionEvent): void {
    for (const sink of [entry.emit, this.options.broadcast]) {
      if (!sink) continue;
      try {
        sink(event);
      } catch {
        // A listener that fails must not decide the request.
      }
    }
  }
}

/** What the Claude CLI accepts as the text result of its permission prompt tool (verified on 2.1.341). */
type PermissionPromptResult =
  | { behavior: "allow"; updatedInput?: Record<string, unknown> }
  | { behavior: "deny"; message: string };

/**
 * The permission prompt tool of a Claude CLI turn. The CLI calls it with `{ tool_name, input,
 * tool_use_id }` before it runs a built-in tool that needs approval in the turn's mode, and reads
 * the answer from the text of the result: `{"behavior":"allow","updatedInput":{...}}` runs the
 * tool with that input, `{"behavior":"deny","message":"..."}` hands the message to the model.
 *
 * The tool is declared read-only because it changes nothing itself: on the bridge it must neither
 * wait behind the turn's mutating calls nor count as the first mutation of the turn.
 */
export function createPermissionPromptTool(options: {
  gate: PermissionGateService;
  sessionId: string;
  permissionMode: PermissionMode;
  requestedBy?: string;
  /** Fires when the turn has ended; a request still open is then cancelled. */
  signal: AbortSignal;
  emit: (event: PermissionEvent) => void;
}): AgentToolSpec {
  const answer = (result: PermissionPromptResult) => ({ ok: true, output: JSON.stringify(result) });

  return {
    name: PERMISSION_PROMPT_TOOL_NAME,
    description:
      "Answers the permission prompts of the Claude CLI turn this bridge belongs to. It is called by the CLI itself, never by the model.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        tool_name: { type: "string", description: "Name of the tool that needs approval" },
        input: { type: "object", description: "Input the tool would run with" },
        tool_use_id: { type: "string" }
      },
      required: ["tool_name", "input"]
    },
    async execute(args, ctx) {
      const toolName = typeof args.tool_name === "string" ? args.tool_name.trim() : "";
      const input = isRecord(args.input) ? args.input : null;
      if (!toolName || !input) {
        return answer({ behavior: "deny", message: "Permission denied: the permission request named no tool or carried no input." });
      }

      const verdict = await options.gate.authorize({
        sessionId: options.sessionId,
        permissionMode: options.permissionMode,
        interactive: true,
        toolName,
        args: input,
        escalated: true,
        requestedBy: options.requestedBy,
        signal: ctx?.signal ? AbortSignal.any([ctx.signal, options.signal]) : options.signal,
        emit: options.emit
      });
      if (!verdict.allow) return answer({ behavior: "deny", message: verdict.reason });

      // The input is returned unchanged. A result longer than the bridge forwards would be cut
      // and no longer parse, so an input of that size is confirmed without being repeated.
      const echoed = JSON.stringify({ behavior: "allow", updatedInput: input });
      return echoed.length <= MAX_TOOL_RESULT_CHARS ? { ok: true, output: echoed } : answer({ behavior: "allow" });
    }
  };
}
