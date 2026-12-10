import { isTokenBudgetExhausted, prepareHttpTurn, resolveHttpStopReason } from "./guardrails.js";
import { fetchWithTls } from "./tls-fetch.js";
import { executeToolCalls, parseToolCallArguments } from "./tool-executor.js";
import {
  TurnUsageAccumulator,
  emptyRequestUsage,
  extractLowerMaxTokensCeiling,
  readTokenCount,
  resolveMaxOutputTokens,
  type AdapterRunInput,
  type AdapterRunResult,
  type RequestUsage,
  type ToolCallRequest
} from "./types.js";

interface AnthropicMessage {
  role: "user" | "assistant";
  content: string | Array<Record<string, unknown>>;
}

interface PendingToolCall {
  id: string;
  name: string;
  jsonBuffer: string;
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

  const normalizedHistory: AnthropicMessage[] = [];
  for (const m of [
    ...(input.history ?? []).map((x) => ({ role: x.role, content: x.content.trim() })),
    { role: "user" as const, content: input.prompt.trim() }
  ]) {
    if (!m.content) continue;
    const prev = normalizedHistory[normalizedHistory.length - 1];
    if (prev && prev.role === m.role && typeof prev.content === "string") {
      prev.content = `${prev.content}\n\n${m.content}`;
    } else {
      normalizedHistory.push({ role: m.role, content: m.content });
    }
  }

  const endpoint = `${input.baseUrl.replace(/\/+$/, "")}/v1/messages`;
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
    let res: Response | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const payload: Record<string, unknown> = {
        model: modelToSend,
        max_tokens: maxTokens,
        stream: true,
        messages: normalizedHistory
      };
      if (turn.systemContext) {
        payload.system = turn.systemContext;
      }
      if (activeTools.length > 0) {
        payload.tools = activeTools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema
        }));
      }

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

      if (candidate.status === 400 && attempt < 2) {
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
