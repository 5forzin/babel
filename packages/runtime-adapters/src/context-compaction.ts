/**
 * In-turn compaction for the HTTP tool loops.
 *
 * A turn that runs many tool rounds resends every earlier tool result with each request. Once the
 * prompt has grown past a share of the model's context window, the results of rounds that are no
 * longer recent are replaced by a short marker. Tool calls, and the ids that pair each call with
 * its result, are never touched, so the conversation stays valid for the provider.
 */

/** Share of the context window the latest prompt must exceed before tool results are elided. */
export const TOOL_RESULT_ELISION_THRESHOLD = 0.7;

/** Number of most recent tool rounds whose results always stay verbatim. */
export const TOOL_RESULT_ELISION_KEEP_ROUNDS = 3;

/** Results up to this length stay verbatim: replacing them would save next to nothing. */
export const TOOL_RESULT_ELISION_MIN_CHARS = 1_000;

const ELISION_MARKER_PREFIX = "[Tool result elided to save context: ";

/** The text that replaces an elided tool result. */
export function toolResultElisionMarker(toolName: string, originalChars: number): string {
  return `${ELISION_MARKER_PREFIX}${toolName} returned ${originalChars} characters. Call the tool again if its output is needed.]`;
}

/**
 * True when the prompt of the latest request took more than the threshold share of the context
 * window. Without a known window, or before the provider reported any usage, nothing is elided.
 */
export function shouldElideToolResults(
  lastPromptTokens: number | null | undefined,
  contextTokens: number | null | undefined
): boolean {
  if (typeof contextTokens !== "number" || !Number.isFinite(contextTokens) || contextTokens <= 0) return false;
  if (typeof lastPromptTokens !== "number" || !Number.isFinite(lastPromptTokens)) return false;
  return lastPromptTokens > contextTokens * TOOL_RESULT_ELISION_THRESHOLD;
}

export interface ToolResultElisionOptions {
  /** Most recent tool rounds to leave untouched. Defaults to `TOOL_RESULT_ELISION_KEEP_ROUNDS`. */
  keepRounds?: number;
  /** Results longer than this are replaced. Defaults to `TOOL_RESULT_ELISION_MIN_CHARS`. */
  minChars?: number;
}

export interface ToolResultElision<T> {
  /** The conversation with older results replaced. Messages that did not change are the input objects. */
  messages: T[];
  /** Results replaced by this pass. */
  elidedResults: number;
  /** Characters the replaced results held before this pass. */
  elidedChars: number;
}

interface ToolCallOrigin {
  name: string;
  /** Zero-based index of the tool round that issued the call. */
  round: number;
}

interface ElisionPass {
  /** The marker that replaces the result of `callId`, or null when the result stays as it is. */
  replacementFor(callId: unknown, content: unknown): string | null;
  elidedResults(): number;
  elidedChars(): number;
}

function createElisionPass(
  calls: ReadonlyMap<string, ToolCallOrigin>,
  totalRounds: number,
  options: ToolResultElisionOptions
): ElisionPass {
  const keepRounds = Math.max(0, Math.floor(options.keepRounds ?? TOOL_RESULT_ELISION_KEEP_ROUNDS));
  const minChars = Math.max(0, Math.floor(options.minChars ?? TOOL_RESULT_ELISION_MIN_CHARS));
  const firstKeptRound = totalRounds - keepRounds;
  let results = 0;
  let chars = 0;
  return {
    replacementFor(callId, content) {
      if (typeof callId !== "string" || typeof content !== "string") return null;
      const origin = calls.get(callId);
      if (!origin || origin.round >= firstKeptRound) return null;
      // A marker is never replaced again: it would lose the size of the original result.
      if (content.length <= minChars || content.startsWith(ELISION_MARKER_PREFIX)) return null;
      results += 1;
      chars += content.length;
      return toolResultElisionMarker(origin.name, content.length);
    },
    elidedResults: () => results,
    elidedChars: () => chars
  };
}

/** A message of an Anthropic Messages conversation, as far as elision reads it. */
export interface AnthropicLoopMessage {
  role: "user" | "assistant";
  content: string | Array<Record<string, unknown>>;
}

/**
 * Replaces the large `tool_result` blocks of every tool round except the most recent ones. A tool
 * round is one assistant message that holds `tool_use` blocks, together with the results that
 * answer them. Every block keeps its `tool_use_id` and `is_error` flag.
 */
export function elideAnthropicToolResults<T extends AnthropicLoopMessage>(
  messages: readonly T[],
  options: ToolResultElisionOptions = {}
): ToolResultElision<T> {
  const calls = new Map<string, ToolCallOrigin>();
  let rounds = 0;
  for (const message of messages) {
    if (message.role !== "assistant" || typeof message.content === "string") continue;
    let issuedCalls = false;
    for (const block of message.content) {
      if (block.type !== "tool_use" || typeof block.id !== "string") continue;
      calls.set(block.id, { name: typeof block.name === "string" && block.name ? block.name : "tool", round: rounds });
      issuedCalls = true;
    }
    if (issuedCalls) rounds += 1;
  }

  const pass = createElisionPass(calls, rounds, options);
  const next = messages.map((message) => {
    if (message.role !== "user" || typeof message.content === "string") return message;
    let changed = false;
    const blocks = message.content.map((block) => {
      if (block.type !== "tool_result") return block;
      const replacement = pass.replacementFor(block.tool_use_id, block.content);
      if (replacement === null) return block;
      changed = true;
      return { ...block, content: replacement };
    });
    return changed ? ({ ...message, content: blocks } as T) : message;
  });
  return { messages: next, elidedResults: pass.elidedResults(), elidedChars: pass.elidedChars() };
}

/** A message of an OpenAI chat-completions conversation, as far as elision reads it. */
export interface OpenAiLoopMessage {
  role: string;
  content?: string | null;
  tool_calls?: Array<{ id: string; function: { name: string } }>;
  tool_call_id?: string;
}

/**
 * Replaces the large `tool` messages of every tool round except the most recent ones. A tool round
 * is one assistant message that carries `tool_calls`, together with the `tool` messages that answer
 * them. Every message keeps its `tool_call_id`.
 */
export function elideOpenAiToolResults<T extends OpenAiLoopMessage>(
  messages: readonly T[],
  options: ToolResultElisionOptions = {}
): ToolResultElision<T> {
  const calls = new Map<string, ToolCallOrigin>();
  let rounds = 0;
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.tool_calls) || message.tool_calls.length === 0) continue;
    for (const call of message.tool_calls) {
      calls.set(call.id, { name: call.function?.name || "tool", round: rounds });
    }
    rounds += 1;
  }

  const pass = createElisionPass(calls, rounds, options);
  const next = messages.map((message) => {
    if (message.role !== "tool") return message;
    const replacement = pass.replacementFor(message.tool_call_id, message.content);
    return replacement === null ? message : ({ ...message, content: replacement } as T);
  });
  return { messages: next, elidedResults: pass.elidedResults(), elidedChars: pass.elidedChars() };
}
