import type { HandoffPacket } from "@babel-harness/contracts";
import { clampHeadTail, leadingChars, type ConversationMessage } from "@babel-harness/runtime-adapters";

/**
 * History replayed to a model at the start of a turn.
 *
 * The stored transcript of a session only grows, while a model's context window does not. The
 * replayed history therefore starts at a floor: a message of the session, persisted with it. The
 * floor moves only when the window above it no longer fits its budget, and then by about half of
 * that window at once. Between two moves every turn replays the history of the turn before it plus
 * what that turn added, which is the stable prefix provider prompt caches need. Everything in this
 * module is a pure function of its arguments.
 */

/** Context window assumed for a model whose window is not known. */
export const DEFAULT_CONTEXT_TOKENS = 128_000;

/**
 * Share of the context window that prior turns may occupy. The rest is left for the system prompt,
 * the tool definitions, the tool rounds of the running turn and the reply.
 */
export const HISTORY_CONTEXT_SHARE = 0.3;

/** Characters budgeted per token. Low on purpose: code and non-English text run well under four. */
export const HISTORY_CHARS_PER_TOKEN = 3;

/**
 * Ceiling of the history budget. Without it a model with a very large window would replay, and
 * bill, an ever larger transcript on every turn before the floor first moved.
 */
export const MAX_HISTORY_BUDGET_CHARS = 400_000;

/** Largest share of the budget a single replayed message may take; what exceeds it is cut with a marker. */
const MESSAGE_BUDGET_SHARE = 0.25;
const MIN_MESSAGE_CHARS = 400;

/** Character budget for the replayed history of a model with the given context window. */
export function resolveHistoryBudgetChars(contextTokens: number | null | undefined): number {
  const window =
    typeof contextTokens === "number" && Number.isFinite(contextTokens) && contextTokens > 0
      ? contextTokens
      : DEFAULT_CONTEXT_TOKENS;
  return Math.min(MAX_HISTORY_BUDGET_CHARS, Math.floor(window * HISTORY_CONTEXT_SHARE * HISTORY_CHARS_PER_TOKEN));
}

/** A recorded tool call, as far as a digest reads it. */
export interface DigestToolCall {
  name: string;
  inputSummary: string;
  ok?: boolean;
}

export const TOOL_DIGEST_HEADER = "[Tool activity recorded by Babel]";
const DIGEST_MAX_CALLS = 24;
const DIGEST_TARGET_MAX_CHARS = 140;

function oneLine(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= maxChars ? flat : `${leadingChars(flat, maxChars)}...`;
}

function digestLine(call: DigestToolCall): string {
  const target = oneLine(call.inputSummary ?? "", DIGEST_TARGET_MAX_CHARS);
  const outcome = call.ok === true ? "ok" : call.ok === false ? "failed" : "no result";
  return `- ${call.name}${target ? ` ${target}` : ""} (${outcome})`;
}

/**
 * What an assistant reply did with its tools: one line per call with the tool, its main argument
 * and the outcome. Replayed with the reply so a later turn still knows which files were changed
 * and which commands ran, although the tool results themselves are not replayed. Empty when the
 * reply called no tool.
 */
export function renderToolDigest(toolCalls: readonly DigestToolCall[]): string {
  if (toolCalls.length === 0) return "";
  const listed = toolCalls.slice(-DIGEST_MAX_CALLS);
  const omitted = toolCalls.length - listed.length;
  return [
    TOOL_DIGEST_HEADER,
    ...(omitted > 0 ? [`- (${omitted} earlier calls not listed)`] : []),
    ...listed.map(digestLine)
  ].join("\n");
}

/** A stored message of a session, as far as the history reads it. */
export interface HistorySourceMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  toolCalls?: readonly DigestToolCall[];
}

export interface BudgetedHistoryInput {
  /** Every message of the session, oldest first. */
  messages: readonly HistorySourceMessage[];
  /** Persisted floor: id of the message the replayed history starts at. Null replays from the start. */
  floorMessageId: string | null;
  /** Summary that stands in for the conversation below the floor, when the session was compacted. */
  compactionSummary: string | null;
  budgetChars: number;
}

export interface BudgetedHistory {
  history: ConversationMessage[];
  /** The floor after this build. The caller persists it when it differs from the one passed in. */
  floorMessageId: string | null;
  /** User and assistant messages below the floor, which are not replayed. */
  omittedMessages: number;
}

interface RenderedTurn {
  id: string;
  /** Index of the message in the session. */
  position: number;
  role: "user" | "assistant";
  content: string;
}

export const EARLIER_CONVERSATION_OPEN = "[Earlier conversation]";
export const EARLIER_CONVERSATION_CLOSE = "[End of earlier conversation]";

/**
 * The entry that stands in for everything below the floor: the request that opened the session,
 * so the goal of the conversation is never lost, and the compaction summary when there is one.
 */
function renderEarlierConversation(openingRequest: string | null, summary: string | null): string | null {
  if (!openingRequest && !summary) return null;
  const sections = [`${EARLIER_CONVERSATION_OPEN}\nMessages before this point are not replayed in full.`];
  if (openingRequest) sections.push(`Request that opened the conversation:\n${openingRequest}`);
  if (summary) sections.push(`Summary of the compacted conversation:\n${summary}`);
  sections.push(EARLIER_CONVERSATION_CLOSE);
  return sections.join("\n\n");
}

/**
 * Index, within `window`, of the user message a window that no longer fits is cut down to: the
 * first one with at least half of the window's characters before it, or the last user message when
 * there is none. Null when the window cannot be shortened. Starting at a user message keeps a
 * reply together with the request it answers.
 */
function halfStepIndex(window: readonly RenderedTurn[]): number | null {
  const total = window.reduce((sum, turn) => sum + turn.content.length, 0);
  let before = 0;
  let lastUserIndex: number | null = null;
  for (let index = 1; index < window.length; index += 1) {
    before += window[index - 1].content.length;
    if (window[index].role !== "user") continue;
    if (before * 2 >= total) return index;
    lastUserIndex = index;
  }
  return lastUserIndex;
}

/**
 * Builds the history a turn replays. The result depends on the arguments alone, so an unchanged
 * transcript, floor and budget always give the same messages.
 */
export function buildBudgetedHistory(input: BudgetedHistoryInput): BudgetedHistory {
  const budget = Math.max(0, Math.floor(input.budgetChars));
  const maxMessageChars = Math.max(MIN_MESSAGE_CHARS, Math.floor(budget * MESSAGE_BUDGET_SHARE));

  const turns: RenderedTurn[] = [];
  input.messages.forEach((message, position) => {
    if (message.role !== "user" && message.role !== "assistant") return;
    const text = clampHeadTail(message.content.trim(), maxMessageChars);
    const digest = message.role === "assistant" ? renderToolDigest(message.toolCalls ?? []) : "";
    const content = text && digest ? `${text}\n\n${digest}` : text || digest;
    if (content) turns.push({ id: message.id, position, role: message.role, content });
  });

  const storedFloor = input.floorMessageId ? input.messages.findIndex((m) => m.id === input.floorMessageId) : -1;
  // A floor that names no stored message is dropped; the history then starts over from the top.
  let floorMessageId = storedFloor >= 0 ? input.floorMessageId : null;
  let floorPosition = Math.max(0, storedFloor);

  const openingTurn = turns.find((turn) => turn.role === "user") ?? null;
  const summary = input.compactionSummary?.trim()
    ? clampHeadTail(input.compactionSummary.trim(), maxMessageChars)
    : null;

  let window: RenderedTurn[] = [];
  let earlier: string | null = null;
  for (;;) {
    window = turns.filter((turn) => turn.position >= floorPosition);
    const openingRequest = openingTurn && openingTurn.position < floorPosition ? openingTurn.content : null;
    earlier = renderEarlierConversation(openingRequest, summary);
    const used = (earlier?.length ?? 0) + window.reduce((sum, turn) => sum + turn.content.length, 0);
    if (used <= budget) break;
    const next = halfStepIndex(window);
    if (next === null) break;
    floorPosition = window[next].position;
    floorMessageId = window[next].id;
  }

  const history: ConversationMessage[] = [];
  if (earlier) history.push({ role: "user", content: earlier, pinned: true });
  for (const turn of window) history.push({ role: turn.role, content: turn.content });
  // A conversation handed to a provider starts with a user message.
  while (history.length > 0 && history[0].role === "assistant") history.shift();

  return {
    history,
    floorMessageId,
    omittedMessages: turns.filter((turn) => turn.position < floorPosition).length
  };
}

/** User and assistant messages at or above the floor: what a compaction moves below it. */
export function countReplayedMessages(messages: readonly HistorySourceMessage[], floorMessageId: string | null): number {
  const storedFloor = floorMessageId ? messages.findIndex((m) => m.id === floorMessageId) : -1;
  const floorPosition = Math.max(0, storedFloor);
  return messages.filter(
    (message, position) => position >= floorPosition && (message.role === "user" || message.role === "assistant")
  ).length;
}

const SUMMARY_MAX_CHARS = 12_000;
const SUMMARY_GOAL_MAX_CHARS = 1_200;
const SUMMARY_REQUEST_LIMIT = 12;
const SUMMARY_REQUEST_MAX_CHARS = 280;
const SUMMARY_FILE_LIMIT = 40;
const SUMMARY_PROGRESS_LIMIT = 3;
const SUMMARY_PROGRESS_MAX_CHARS = 500;
const SUMMARY_TOOL_CALL_LIMIT = 12;

/** Tools whose successful call changes a file, with the argument that names the file. */
const FILE_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "babel_fs_write",
  "babel_fs_edit",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit"
]);

/**
 * The file a recorded call changed, read from its input summary: Babel's own tools summarize a
 * call by its path, the Claude CLI by the start of its JSON arguments. Null when the call changed
 * no file or the summary does not hold the whole path.
 */
function touchedFile(call: DigestToolCall): string | null {
  if (call.ok === false || !FILE_MUTATING_TOOLS.has(call.name)) return null;
  const summary = (call.inputSummary ?? "").trim();
  if (!summary) return null;
  if (!summary.startsWith("{")) return summary;
  const match = /"(?:file_path|notebook_path|path)"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(summary);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]) as unknown;
    return typeof parsed === "string" && parsed.trim() ? parsed.trim() : null;
  } catch {
    return null;
  }
}

export interface CompactionSummaryInput {
  /** Every message of the session, oldest first. */
  messages: readonly HistorySourceMessage[];
  /** State of the workspace as collected for a handoff: changed files and git branch. */
  packet: Pick<HandoffPacket, "touchedFiles" | "gitBranch">;
}

/**
 * Summary that replaces a compacted conversation: its goal, the requests and decisions that
 * followed, the files it touched and its most recent progress. It is extracted from the stored
 * transcript without a model request, so the same transcript always gives the same summary.
 */
export function renderCompactionSummary(input: CompactionSummaryInput): string {
  const userTexts = input.messages
    .filter((m) => m.role === "user")
    .map((m) => m.content.trim())
    .filter(Boolean);
  const assistants = input.messages.filter((m) => m.role === "assistant");
  const toolCalls = assistants.flatMap((m) => [...(m.toolCalls ?? [])]);

  const sections: string[] = [];
  if (userTexts.length > 0) {
    sections.push(`Goal:\n${clampHeadTail(userTexts[0], SUMMARY_GOAL_MAX_CHARS)}`);
  }

  const requests = userTexts.slice(1).slice(-SUMMARY_REQUEST_LIMIT);
  if (requests.length > 0) {
    sections.push(
      `Requests and decisions since, oldest first:\n${requests.map((text) => `- ${oneLine(text, SUMMARY_REQUEST_MAX_CHARS)}`).join("\n")}`
    );
  }

  const files: string[] = [];
  for (const file of [...input.packet.touchedFiles, ...toolCalls.map(touchedFile)]) {
    if (file && !files.includes(file)) files.push(file);
  }
  if (files.length > 0) {
    const listed = files.slice(0, SUMMARY_FILE_LIMIT).map((file) => `- ${file}`);
    if (files.length > listed.length) listed.push(`- (${files.length - listed.length} more files not listed)`);
    sections.push(`Files touched:\n${listed.join("\n")}`);
  }

  const progress = assistants
    .map((m) => m.content.trim())
    .filter(Boolean)
    .slice(-SUMMARY_PROGRESS_LIMIT)
    .map((text) => `- ${oneLine(text, SUMMARY_PROGRESS_MAX_CHARS)}`);
  const recentCalls = toolCalls.slice(-SUMMARY_TOOL_CALL_LIMIT).map(digestLine);
  if (progress.length > 0 || recentCalls.length > 0) {
    const lines = [...progress];
    if (recentCalls.length > 0) lines.push("Most recent tool calls:", ...recentCalls);
    sections.push(`Recent progress, oldest first:\n${lines.join("\n")}`);
  }

  if (input.packet.gitBranch) sections.push(`Git branch: ${input.packet.gitBranch}`);

  return clampHeadTail(sections.join("\n\n"), SUMMARY_MAX_CHARS);
}
