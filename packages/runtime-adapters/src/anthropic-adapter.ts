import { elideAnthropicToolResults, shouldElideToolResults } from "./context-compaction.js";
import { isTokenBudgetExhausted, prepareHttpTurn, resolveHttpStopReason } from "./guardrails.js";
import { fetchWithTls } from "./tls-fetch.js";
import { executeToolCalls, parseToolCallArguments } from "./tool-executor.js";
import {
  TurnUsageAccumulator,
  emptyRequestUsage,
  extractLowerMaxTokensCeiling,
  foldConversation,
  readTokenCount,
  resolveMaxOutputTokens,
  type AdapterRunInput,
  type AdapterRunResult,
  type AgentToolSpec,
  type RequestUsage,
  type ToolCallRequest
} from "./types.js";

type AnthropicBlock = Record<string, unknown>;

interface AnthropicMessage {
  role: "user" | "assistant";
  content: string | AnthropicBlock[];
}

interface PendingToolCall {
  id: string;
  name: string;
  jsonBuffer: string;
}

// One capability fallback (prompt-cache markers) plus retries that lower the output ceiling.
const MAX_REQUEST_ATTEMPTS = 4;

const CACHE_BREAKPOINT = { type: "ephemeral" } as const;

/** Content block types that may carry a cache breakpoint. */
const CACHEABLE_BLOCK_TYPES: ReadonlySet<unknown> = new Set(["text", "image", "document", "tool_use", "tool_result"]);

/**
 * Base URLs whose endpoint refused prompt-cache markers. Some proxies and gateways validate the
 * request body strictly and reject `cache_control`; once one has, no later request to it carries
 * the field for as long as this process runs.
 */
const endpointsWithoutPromptCaching = new Set<string>();

/** True when a provider's HTTP 400 names the prompt-cache markers as what it rejected. */
function rejectsPromptCacheMarkers(detail: string): boolean {
  return /cache[\s_-]?control|ephemeral/i.test(detail);
}

function isCacheableBlock(block: AnthropicBlock): boolean {
  if (!CACHEABLE_BLOCK_TYPES.has(block.type)) return false;
  return block.type !== "text" || (typeof block.text === "string" && block.text.length > 0);
}

/**
 * The conversation as sent while prompt caching is on. Every message is in block form, so a message
 * is serialized the same way whether or not it currently carries the breakpoint, and the last
 * content block of the last message is the breakpoint. The marker exists only in the copy that is
 * sent: the stored conversation never holds one, so the breakpoint moves forward with the
 * conversation instead of accumulating.
 */
function withConversationBreakpoint(messages: readonly AnthropicMessage[]): AnthropicMessage[] {
  return messages.map((message, index) => {
    const blocks: AnthropicBlock[] =
      typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    const last = blocks[blocks.length - 1];
    if (index !== messages.length - 1 || !last || !isCacheableBlock(last)) {
      return { role: message.role, content: blocks };
    }
    return { role: message.role, content: [...blocks.slice(0, -1), { ...last, cache_control: CACHE_BREAKPOINT }] };
  });
}

/**
 * Body of one Messages request. With prompt caching on it carries two breakpoints: one that covers
 * the tool definitions and the system prompt, which stay the same for the whole turn, and one at
 * the end of the conversation, which the next request reads back.
 */
function buildRequestBody(options: {
  model: string;
  maxTokens: number;
  systemContext: string;
  tools: readonly AgentToolSpec[];
  messages: readonly AnthropicMessage[];
  promptCaching: boolean;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: options.model,
    max_tokens: options.maxTokens,
    stream: true,
    messages: options.promptCaching ? withConversationBreakpoint(options.messages) : options.messages
  };
  if (options.systemContext) {
    body.system = options.promptCaching
      ? [{ type: "text", text: options.systemContext, cache_control: CACHE_BREAKPOINT }]
      : options.systemContext;
  }
  if (options.tools.length > 0) {
    const tools: AnthropicBlock[] = options.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema
    }));
    // Tool definitions render ahead of the system prompt, so its breakpoint covers them. Without a
    // system prompt the last definition carries that breakpoint itself.
    if (options.promptCaching && !options.systemContext) {
      tools[tools.length - 1] = { ...tools[tools.length - 1], cache_control: CACHE_BREAKPOINT };
    }
    body.tools = tools;
  }
  return body;
}

/**
 * Usage arrives in `message_start` and again, cumulatively, in `message_delta`. Taking the
 * maximum per field keeps one request's snapshot correct whichever event carries each counter.
 */
function mergeAnthropicUsage(target: RequestUsage, usage: Record<string, unknown>): void {
  target.inputTokens = Math.max(target.inputTokens, readTokenCount(usage.input_tokens) ?? 0);
  target.outputTokens = Math.max(target.outputTokens, readTokenCount(usage.output_tokens) ?? 0);
  target.cacheReadTokens = Math.max(target.cacheReadTokens, readTokenCount(usage.cache_read_input_tokens) ?? 0);
  target.cacheWriteTokens = Math.max(target.cacheWriteTokens, readTokenCount(usage.cache_creation_input_tokens) ?? 0);
}

export async function runAnthropicMessagesTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
  const turn = prepareHttpTurn(input);
  const startedAt = Date.now();
  let firstTokenAt: number | undefined;
  let totalText = "";
  let totalThinking = "";
  let stopReason = "end_turn";
  const usage = new TurnUsageAccumulator();

  const activeTools = turn.tools;
  const maxRounds = Math.max(1, input.maxToolRounds ?? 20);
  const modelToSend = input.upstreamModelId || input.modelId;

  input.onEvent({
    type: "session.init",
    sessionId: input.sessionId,
    runtime: input.runtime,
    model: input.modelId,
    tools: activeTools.map((t) => t.name)
  });
  input.onEvent({
    type: "status",
    status: "connecting",
    detail: `Connecting (${modelToSend})`
  });

  let normalizedHistory: AnthropicMessage[] = foldConversation(input.history, input.prompt);

  const baseUrl = input.baseUrl.replace(/\/+$/, "");
  const endpoint = `${baseUrl}/v1/messages`;
  let maxTokens = resolveMaxOutputTokens(input.effort, input.maxOutputTokens, input.contextTokens);
  let completedNormally = false;
  let budgetExhausted = false;
  let structuredOutput: Record<string, unknown> | undefined;

  for (let round = 0; round < maxRounds; round += 1) {
    if (input.signal?.aborted) throw new Error("Execution aborted by user.");
    if (round > 0 && isTokenBudgetExhausted(usage, input.maxBudgetTokens)) {
      budgetExhausted = true;
      break;
    }
    if (round > 0 && shouldElideToolResults(usage.lastPromptTokens, input.contextTokens)) {
      normalizedHistory = elideAnthropicToolResults(normalizedHistory).messages;
    }
    let res: Response | null = null;
    for (let attempt = 0; attempt < MAX_REQUEST_ATTEMPTS; attempt += 1) {
      const promptCaching = !endpointsWithoutPromptCaching.has(baseUrl);
      const payload = buildRequestBody({
        model: modelToSend,
        maxTokens,
        systemContext: turn.systemContext,
        tools: activeTools,
        messages: normalizedHistory,
        promptCaching
      });

      const headers: Record<string, string> = {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        ...(input.customHeaders ?? {})
      };
      if (input.apiKey) {
        headers["x-api-key"] = input.apiKey;
        headers["authorization"] = `Bearer ${input.apiKey}`;
      }

      const candidate = await fetchWithTls(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: input.signal,
        caCertPath: input.caCertPath,
        allowInsecureTls: input.allowInsecureTls
      });

      if (candidate.ok) {
        res = candidate;
        break;
      }

      const errText = await candidate.text().catch(() => `HTTP ${candidate.status}`);
      let detail = errText.slice(0, 320);
      try {
        const parsed = JSON.parse(errText) as { error?: { message?: string } };
        if (parsed.error?.message) detail = parsed.error.message;
      } catch {
        /* raw text */
      }

      if (candidate.status === 400 && attempt < MAX_REQUEST_ATTEMPTS - 1) {
        if (promptCaching && rejectsPromptCacheMarkers(detail)) {
          endpointsWithoutPromptCaching.add(baseUrl);
          input.onEvent({
            type: "status",
            status: "connecting",
            detail: "The provider rejected prompt-cache markers; continuing without them."
          });
          continue;
        }
        const lower = extractLowerMaxTokensCeiling(detail, maxTokens);
        if (lower !== null && lower < maxTokens) {
          maxTokens = lower;
          continue;
        }
      }
      if (/only authorized for use with claude code/i.test(detail)) {
        throw new Error(
          `This Claude credential only authorizes official Claude Code CLI requests. Install "claude" CLI on PATH (Babel routes Claude Code API models through it automatically) or configure a standard Anthropic Console API key.`
        );
      }
      throw new Error(`Provider HTTP ${candidate.status}: ${detail}`);
    }

    if (!res || !res.body) {
      throw new Error("Provider returned empty response body.");
    }

    let roundText = "";
    const requestUsage = emptyRequestUsage();
    const pendingToolsByIndex = new Map<number, PendingToolCall>();
    const completedToolCalls: ToolCallRequest[] = [];

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    const handleData = (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed || trimmed === "[DONE]") return;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      if (ev.type === "error") {
        const errObj = ev.error as { message?: string } | undefined;
        throw new Error(errObj?.message || "Upstream stream error.");
      }

      if (ev.type === "message_start" && ev.message && typeof ev.message === "object") {
        const m = ev.message as Record<string, unknown>;
        if (m.usage && typeof m.usage === "object") {
          mergeAnthropicUsage(requestUsage, m.usage as Record<string, unknown>);
        }
        return;
      }

      if (ev.type === "content_block_start" && ev.content_block && typeof ev.content_block === "object") {
        const idx = typeof ev.index === "number" ? ev.index : 0;
        const cb = ev.content_block as Record<string, unknown>;
        if (cb.type === "thinking" || cb.type === "redacted_thinking") {
          input.onEvent({ type: "status", status: "thinking", detail: "Reasoning" });
        } else if (cb.type === "text") {
          input.onEvent({ type: "status", status: "streaming" });
        } else if (cb.type === "tool_use" && typeof cb.id === "string" && typeof cb.name === "string") {
          pendingToolsByIndex.set(idx, { id: cb.id, name: cb.name, jsonBuffer: "" });
          input.onEvent({ type: "status", status: "running_tool", detail: cb.name });
        }
        return;
      }

      if (ev.type === "content_block_delta" && ev.delta && typeof ev.delta === "object") {
        const idx = typeof ev.index === "number" ? ev.index : 0;
        const d = ev.delta as Record<string, unknown>;
        if (d.type === "thinking_delta" && typeof d.thinking === "string") {
          if (!firstTokenAt) firstTokenAt = Date.now();
          totalThinking += d.thinking;
          input.onEvent({ type: "thinking.delta", text: d.thinking });
        } else if (d.type === "reasoning_delta" && typeof d.reasoning === "string") {
          if (!firstTokenAt) firstTokenAt = Date.now();
          totalThinking += d.reasoning;
          input.onEvent({ type: "thinking.delta", text: d.reasoning });
        } else if (d.type === "text_delta" && typeof d.text === "string") {
          if (!firstTokenAt) firstTokenAt = Date.now();
          roundText += d.text;
          totalText += d.text;
          input.onEvent({ type: "text.delta", text: d.text });
        } else if (d.type === "input_json_delta" && typeof d.partial_json === "string") {
          const pending = pendingToolsByIndex.get(idx);
          if (pending) pending.jsonBuffer += d.partial_json;
        }
        return;
      }

      if (ev.type === "content_block_stop") {
        const idx = typeof ev.index === "number" ? ev.index : 0;
        const pending = pendingToolsByIndex.get(idx);
        if (pending) {
          completedToolCalls.push({
            callId: pending.id,
            name: pending.name,
            ...parseToolCallArguments(pending.jsonBuffer)
          });
          pendingToolsByIndex.delete(idx);
        }
        return;
      }

      if (ev.type === "message_delta") {
        if (ev.delta && typeof ev.delta === "object") {
          const d = ev.delta as Record<string, unknown>;
          if (typeof d.stop_reason === "string") stopReason = d.stop_reason;
        }
        if (ev.usage && typeof ev.usage === "object") {
          mergeAnthropicUsage(requestUsage, ev.usage as Record<string, unknown>);
        }
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).replace(/\r$/, "");
          buffer = buffer.slice(nl + 1);
          if (line.startsWith("data:")) handleData(line.slice(5));
        }
      }
      buffer += decoder.decode();
      if (buffer.startsWith("data:")) handleData(buffer.slice(5));
    } finally {
      await reader.cancel().catch(() => {});
    }
    usage.commitRequest(requestUsage);

    if (completedToolCalls.length === 0) {
      completedNormally = true;
      break;
    }

    const batch = await executeToolCalls(completedToolCalls, turn.toolContext);
    if (batch.structuredOutput) {
      structuredOutput = batch.structuredOutput;
      completedNormally = true;
      break;
    }

    const assistantBlocks: Array<Record<string, unknown>> = [];
    if (roundText.trim()) {
      assistantBlocks.push({ type: "text", text: roundText });
    }
    for (const call of completedToolCalls) {
      assistantBlocks.push({ type: "tool_use", id: call.callId, name: call.name, input: call.args });
    }
    normalizedHistory.push({ role: "assistant", content: assistantBlocks });
    normalizedHistory.push({
      role: "user",
      content: batch.outcomes.map((outcome) => ({
        type: "tool_result",
        tool_use_id: outcome.callId,
        is_error: !outcome.ok,
        content: outcome.output
      }))
    });
  }

  stopReason = resolveHttpStopReason({
    providerStopReason: stopReason,
    roundsExhausted: !completedNormally && !budgetExhausted,
    budgetExhausted,
    structuredOutputAccepted: structuredOutput !== undefined,
    outputSchemaRequested: input.outputSchema !== undefined
  });
  // An accepted result is reported as JSON text; it also becomes the reply when the model wrote no prose.
  const structuredText = structuredOutput ? JSON.stringify(structuredOutput) : undefined;
  if (structuredText !== undefined && !totalText.trim()) {
    totalText = structuredText;
    input.onEvent({ type: "text.delta", text: structuredText });
  }
  const durationMs = Date.now() - startedAt;
  const ttftMs = firstTokenAt ? firstTokenAt - startedAt : durationMs;

  input.onEvent({
    type: "usage.update",
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    ttftMs,
    durationMs
  });
  input.onEvent({
    type: "turn.complete",
    stopReason,
    resultText: structuredText ?? totalText,
    ...(structuredOutput ? { structuredOutput } : {})
  });

  return {
    runtime: input.runtime,
    text: totalText,
    thinking: totalThinking,
    stopReason,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    lastPromptTokens: usage.lastPromptTokens,
    ttftMs,
    durationMs,
    ...(structuredOutput ? { structuredOutput } : {})
  };
}
