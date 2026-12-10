import type { PermissionDecision, PermissionMode } from "@babel-harness/contracts";

/** A permission request as the turn stream delivers it. */
export interface PermissionPromptRequest {
  requestId: string;
  sessionId: string;
  toolName: string;
  inputSummary: string;
  detail?: string;
  canAlwaysAllow: boolean;
}

/** What each permission mode does in a turn whose permission requests somebody answers. */
export const PERMISSION_MODE_SUMMARY: Readonly<Record<PermissionMode, string>> = {
  review: "read-only: no edits, no commands",
  ask: "asks before every edit and every command",
  auto: "edits files freely, asks before commands",
  full: "never asks"
};

/** What a line typed at the permission prompt means. */
export type PermissionAnswer =
  | { kind: "decision"; decision: PermissionDecision; reason?: string }
  | { kind: "unclear"; hint: string };

/** Longest refusal reason the daemon accepts. */
const MAX_REASON_CHARS = 2_000;

const ALLOW_WORDS: ReadonlySet<string> = new Set(["a", "allow", "y", "yes"]);
const SESSION_WORDS: ReadonlySet<string> = new Set(["s", "session", "always"]);
const DENY_WORDS: ReadonlySet<string> = new Set(["d", "deny", "n", "no"]);

/** The answers a request offers, in the order they are shown. */
export function permissionChoices(canAlwaysAllow: boolean): string {
  return canAlwaysAllow ? "[a] Allow once   [s] Allow for session   [d] Deny" : "[a] Allow once   [d] Deny";
}

/**
 * Reads the answer to a permission request. An approval must be the answer and nothing else, so
 * that text typed for another purpose never approves a call; a refusal may carry a reason for the
 * model after the answer.
 */
export function parsePermissionAnswer(line: string, canAlwaysAllow: boolean): PermissionAnswer {
  const text = line.trim();
  const split = text.search(/\s/);
  const word = (split === -1 ? text : text.slice(0, split)).toLowerCase();
  const rest = split === -1 ? "" : text.slice(split).trim();

  if (DENY_WORDS.has(word)) {
    return rest
      ? { kind: "decision", decision: "deny", reason: rest.slice(0, MAX_REASON_CHARS) }
      : { kind: "decision", decision: "deny" };
  }
  if (!rest && ALLOW_WORDS.has(word)) return { kind: "decision", decision: "allow" };
  if (!rest && SESSION_WORDS.has(word)) {
    return canAlwaysAllow
      ? { kind: "decision", decision: "always" }
      : {
          kind: "unclear",
          hint: "This request cannot be allowed for the session. Type a to allow it once or d to deny it, then Enter."
        };
  }
  return { kind: "unclear", hint: canAlwaysAllow ? "Type a, s or d, then Enter." : "Type a or d, then Enter." };
}

/** One line that tells how a request ended, for the terminal that showed it. */
export function describePermissionOutcome(decision: PermissionDecision, answeredHere: boolean): string {
  if (decision === "deny") return answeredHere ? "Denied" : "Denied or cancelled outside this terminal";
  const allowed = decision === "always" ? "Allowed for this session" : "Allowed once";
  return answeredHere ? allowed : `${allowed} from another client`;
}

/**
 * True for a character that could redraw, reorder or hide part of the prompt: control characters
 * other than tab and line feed, zero-width characters, directional marks and overrides, and the
 * line and paragraph separators.
 */
function isUnsafeTerminalChar(code: number): boolean {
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

/** Text from a request with its line ends normalized and every unsafe character written as an escape. */
function printable(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[^\x20-\x7e\n\t]/g, (char) => {
    const code = char.charCodeAt(0);
    return isUnsafeTerminalChar(code) ? `\\u${code.toString(16).padStart(4, "0")}` : char;
  });
}

function singleLine(text: string): string {
  return printable(text).replace(/\s+/g, " ").trim();
}

function clipLine(text: string, width: number): string {
  return text.length <= width ? text : `${text.slice(0, Math.max(1, width - 1))}…`;
}

/** A permission request laid out for a terminal: every line is safe to print and fits the width. */
export interface PermissionPromptView {
  toolName: string;
  /** The command or file the call is about, on one line. */
  summary: string;
  /** The rest of the preview, line by line. */
  detail: string[];
  /** The answers on offer. */
  choices: string;
}

export function describePermissionPrompt(
  request: PermissionPromptRequest,
  options: { columns?: number; maxDetailLines?: number } = {}
): PermissionPromptView {
  const width = Math.max(20, (options.columns ?? 100) - 6);
  const maxDetailLines = Math.max(1, options.maxDetailLines ?? 12);

  const lines = request.detail ? printable(request.detail).split("\n").map((line) => line.replace(/\t/g, "  ").trimEnd()) : [];
  while (lines.length > 0 && !lines[lines.length - 1]) lines.pop();
  const detail = lines.slice(0, maxDetailLines).map((line) => clipLine(line, width));
  if (lines.length > maxDetailLines) detail.push(`… (${lines.length - maxDetailLines} more lines)`);

  return {
    toolName: clipLine(singleLine(request.toolName), 80) || "(unnamed tool)",
    summary: clipLine(singleLine(request.inputSummary), width) || "(no preview)",
    detail,
    choices: permissionChoices(request.canAlwaysAllow)
  };
}

/**
 * The permission requests of a turn that still wait for an answer, in the order they arrived. The
 * first one is the request on screen; the others are shown one by one as it is answered.
 */
export class PermissionPromptQueue {
  private readonly requests: PermissionPromptRequest[] = [];

  get current(): PermissionPromptRequest | null {
    return this.requests[0] ?? null;
  }

  /** Requests behind the current one. */
  get waiting(): number {
    return Math.max(0, this.requests.length - 1);
  }

  /** Adds a request. Returns false when it is already queued. */
  add(request: PermissionPromptRequest): boolean {
    if (this.requests.some((queued) => queued.requestId === request.requestId)) return false;
    this.requests.push(request);
    return true;
  }

  /** Removes a request and tells where it was, or null when it was not queued. */
  remove(requestId: string): "current" | "waiting" | null {
    const index = this.requests.findIndex((queued) => queued.requestId === requestId);
    if (index === -1) return null;
    this.requests.splice(index, 1);
    return index === 0 ? "current" : "waiting";
  }

  /** Empties the queue and returns what it held. */
  clear(): PermissionPromptRequest[] {
    return this.requests.splice(0);
  }
}
