import { fetchWithTls } from "./tls-fetch.js";
import {
  MAX_TOOL_RESULT_CHARS,
  TurnUsageAccumulator,
  clampHeadTail,
  extractLowerMaxTokensCeiling,
  readTokenCount,
  resolveMaxOutputTokens,
  summarizeToolArgs,
  type AdapterRunInput,
  type AdapterRunResult,
  type AgentToolDiffPreview,
  type AgentToolSpec
} from "./types.js";

type OpenAiChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    }
  | { role: "tool"; tool_call_id: string; content: string };

interface OpenAiPendingTool {
  id: string;
  name: string;
  arguments: string;
}

type OutputLimitParam = "max_tokens" | "max_completion_tokens";

// One-time capability fallbacks (output-limit parameter name, stream_options) plus ceiling retries.
const MAX_REQUEST_ATTEMPTS = 5;

export async function runOpenAiChatTurn(input: AdapterRunInput): Promise<AdapterRunResult> {
  const startedAt = Date.now();
  let firstTokenAt: number | undefined;
  let totalText = "";
  let totalThinking = "";
  let stopReason = "stop";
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

  const messages: OpenAiChatMessage[] = [];
  if (input.systemContext?.trim()) {
    messages.push({ role: "system", content: input.systemContext.trim() });
  }
  for (const h of input.history ?? []) {
    if (h.content.trim()) {
      messages.push({ role: h.role, content: h.content.trim() });
    }
  }
  messages.push({ role: "user", content: input.prompt.trim() });

  const trimmedBase = input.baseUrl.replace(/\/+$/, "");
  const endpoint = trimmedBase.endsWith("/chat/completions")
    ? trimmedBase
    : trimmedBase.endsWith("/v1")
      ? `${trimmedBase}/chat/completions`
      : `${trimmedBase}/v1/chat/completions`;

  let maxTokens = resolveMaxOutputTokens(input.effort, input.maxOutputTokens, input.contextTokens);
  let outputLimitParam: OutputLimitParam = "max_tokens";
  let includeStreamUsage = true;
  let completedNormally = false;

  for (let round = 0; round < maxRounds; round += 1) {
    if (input.signal?.aborted) throw new Error("Execution aborted by user.");
    let res: Response | null = null;
    for (let attempt = 0; attempt < MAX_REQUEST_ATTEMPTS; attempt += 1) {
      const payload: Record<string, unknown> = {
        model: modelToSend,
        stream: true,
        [outputLimitParam]: maxTokens,
        messages
      };
      if (includeStreamUsage) {
        payload.stream_options = { include_usage: true };
      }
      if (activeTools.length > 0) {
        payload.tools = activeTools.map((t) => ({
          type: "function",
          function: {
            name: t.name,
            description: t.description,
            parameters: t.inputSchema
          }
        }));
      }

      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...(input.customHeaders ?? {})
      };
      if (input.apiKey) {
        headers.authorization = `Bearer ${input.apiKey}`;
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
        // Reasoning models reject `max_tokens` and name `max_completion_tokens` as its replacement.
        if (outputLimitParam === "max_tokens" && /max_completion_tokens/i.test(detail)) {
          outputLimitParam = "max_completion_tokens";
          continue;
        }
        if (includeStreamUsage && /stream_options|include_usage|unknown|unrecognized/i.test(detail)) {
          includeStreamUsage = false;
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
      throw new Error("Provider returned empty response stream.");
    }

    let roundText = "";
    let requestPromptTokens = 0;
    let requestCachedTokens = 0;
    let requestCompletionTokens = 0;
    const pendingByIndex = new Map<number, OpenAiPendingTool>();
    let sawStreamingStatus = false;

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    const handleChunk = (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed || trimmed === "[DONE]") return;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      if (ev.usage && typeof ev.usage === "object") {
        // Usage is cumulative for the request; some providers repeat it on every chunk.
        const u = ev.usage as Record<string, unknown>;
        requestPromptTokens = Math.max(requestPromptTokens, readTokenCount(u.prompt_tokens) ?? 0);
        requestCompletionTokens = Math.max(requestCompletionTokens, readTokenCount(u.completion_tokens) ?? 0);
        if (u.prompt_tokens_details && typeof u.prompt_tokens_details === "object") {
          const details = u.prompt_tokens_details as Record<string, unknown>;
          requestCachedTokens = Math.max(requestCachedTokens, readTokenCount(details.cached_tokens) ?? 0);
        }
      }

      const choices = Array.isArray(ev.choices) ? ev.choices : [];
      const first = choices[0] as Record<string, unknown> | undefined;
      if (!first) return;

      if (typeof first.finish_reason === "string" && first.finish_reason) {
        stopReason = first.finish_reason;
      }

      const delta = first.delta as Record<string, unknown> | undefined;
      if (!delta) return;

      const reasoning =
        typeof delta.reasoning_content === "string"
          ? delta.reasoning_content
          : typeof delta.reasoning === "string"
            ? delta.reasoning
            : "";
      if (reasoning) {
        if (!firstTokenAt) firstTokenAt = Date.now();
        totalThinking += reasoning;
        input.onEvent({ type: "thinking.delta", text: reasoning });
      }

      if (typeof delta.content === "string" && delta.content) {
        if (!firstTokenAt) firstTokenAt = Date.now();
        if (!sawStreamingStatus) {
          sawStreamingStatus = true;
          input.onEvent({ type: "status", status: "streaming" });
        }
        roundText += delta.content;
        totalText += delta.content;
        input.onEvent({ type: "text.delta", text: delta.content });
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const item of delta.tool_calls) {
          if (!item || typeof item !== "object") continue;
          const tc = item as Record<string, unknown>;
          const idx = typeof tc.index === "number" ? tc.index : 0;
          const existing = pendingByIndex.get(idx) ?? {
            id: typeof tc.id === "string" ? tc.id : `call_${round}_${idx}`,
            name: "",
            arguments: ""
          };
          if (typeof tc.id === "string" && tc.id) existing.id = tc.id;
          if (tc.function && typeof tc.function === "object") {
            const fn = tc.function as Record<string, unknown>;
            if (typeof fn.name === "string") existing.name += fn.name;
            if (typeof fn.arguments === "string") existing.arguments += fn.arguments;
          }
          pendingByIndex.set(idx, existing);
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
          if (line.startsWith("data:")) handleChunk(line.slice(5));
        }
      }
      buffer += decoder.decode();
      if (buffer.startsWith("data:")) handleChunk(buffer.slice(5));
    } finally {
      await reader.cancel().catch(() => {});
    }
    // `prompt_tokens` includes cache hits; report them separately so totals match the shared contract.
    usage.commitRequest({
      inputTokens: Math.max(0, requestPromptTokens - requestCachedTokens),
      outputTokens: requestCompletionTokens,
      cacheReadTokens: requestCachedTokens,
      cacheWriteTokens: 0
    });

    const toolCalls = Array.from(pendingByIndex.values()).filter((t) => t.name.length > 0);
    if (toolCalls.length === 0) {
      completedNormally = true;
      break;
    }

    messages.push({
      role: "assistant",
      content: roundText || null,
      tool_calls: toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: tc.arguments || "{}" }
      }))
    });

    for (const tc of toolCalls) {
      if (input.signal?.aborted) throw new Error("Execution aborted by user.");
      let parsedArgs: Record<string, unknown> = {};
      if (tc.arguments.trim()) {
        try {
          parsedArgs = JSON.parse(tc.arguments) as Record<string, unknown>;
        } catch {
          parsedArgs = { raw: tc.arguments };
        }
      }

      const toolStarted = Date.now();
      input.onEvent({ type: "status", status: "running_tool", detail: tc.name });
      input.onEvent({
        type: "tool.start",
        callId: tc.id,
        name: tc.name,
        inputSummary: summarizeToolArgs(parsedArgs)
      });

      const spec = toolMap.get(tc.name);
      let ok = false;
      let output = `Unknown tool: ${tc.name}`;
      let diffPreview: AgentToolDiffPreview | undefined;
      if (spec) {
        try {
          const resTool = await spec.execute(parsedArgs, { signal: input.signal });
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

      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: clampHeadTail(output, MAX_TOOL_RESULT_CHARS)
      });
    }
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
