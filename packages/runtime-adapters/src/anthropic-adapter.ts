import { fetchWithTls } from "./tls-fetch.js";
import {
  MAX_TOOL_RESULT_CHARS,
  TurnUsageAccumulator,
  clampHeadTail,
  emptyRequestUsage,
  extractLowerMaxTokensCeiling,
  readTokenCount,
  resolveMaxOutputTokens,
  summarizeToolArgs,
  type AdapterRunInput,
  type AdapterRunResult,
  type AgentToolDiffPreview,
  type AgentToolSpec,
  type RequestUsage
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
  const startedAt = Date.now();
  let firstTokenAt: number | undefined;
  let totalText = "";
  let totalThinking = "";
  let stopReason = "end_turn";
  const usage = new TurnUsageAccumulator();

  const activeTools = input.enableTools === false ? [] : (input.tools ?? []);
  const toolMap = new Map<string, AgentToolSpec>(activeTools.map((t) => [t.name, t]));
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

  for (let round = 0; round < maxRounds; round += 1) {
    if (input.signal?.aborted) throw new Error("Execution aborted by user.");
    let res: Response | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const payload: Record<string, unknown> = {
        model: modelToSend,
        max_tokens: maxTokens,
        stream: true,
        messages: normalizedHistory
      };
      if (input.systemContext?.trim()) {
        payload.system = input.systemContext.trim();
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
    const completedToolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }> = [];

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
          let parsedInput: Record<string, unknown> = {};
          if (pending.jsonBuffer.trim()) {
            try {
              parsedInput = JSON.parse(pending.jsonBuffer) as Record<string, unknown>;
            } catch {
              parsedInput = { raw: pending.jsonBuffer };
            }
          }
          completedToolCalls.push({ id: pending.id, name: pending.name, input: parsedInput });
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

    const assistantBlocks: Array<Record<string, unknown>> = [];
    if (roundText.trim()) {
      assistantBlocks.push({ type: "text", text: roundText });
    }
    for (const tc of completedToolCalls) {
      assistantBlocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.input });
    }
    normalizedHistory.push({ role: "assistant", content: assistantBlocks });

    const toolResultBlocks: Array<Record<string, unknown>> = [];
    for (const tc of completedToolCalls) {
      if (input.signal?.aborted) throw new Error("Execution aborted by user.");
      const toolStarted = Date.now();
      input.onEvent({
        type: "tool.start",
        callId: tc.id,
        name: tc.name,
        inputSummary: summarizeToolArgs(tc.input)
      });

      const spec = toolMap.get(tc.name);
      let ok = false;
      let output = `Unknown tool: ${tc.name}`;
      let diffPreview: AgentToolDiffPreview | undefined;
      if (spec) {
        try {
          const resTool = await spec.execute(tc.input, { signal: input.signal });
          ok = resTool.ok;
          output = resTool.output;
          diffPreview = resTool.diff;
        } catch (err) {
          ok = false;
          output = err instanceof Error ? err.message : String(err);
        }
      }

      if (diffPreview) {
        input.onEvent({ type: "diff.preview", ...diffPreview });
      }
      input.onEvent({
        type: "tool.end",
        callId: tc.id,
        name: tc.name,
        ok,
        durationMs: Date.now() - toolStarted,
        outputSummary: output.slice(0, 400)
      });

      toolResultBlocks.push({
        type: "tool_result",
        tool_use_id: tc.id,
        is_error: !ok,
        content: clampHeadTail(output, MAX_TOOL_RESULT_CHARS)
      });
    }

    normalizedHistory.push({ role: "user", content: toolResultBlocks });
  }

  if (!completedNormally) {
    stopReason = "max_tool_rounds";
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
    resultText: totalText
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
    durationMs
  };
}
