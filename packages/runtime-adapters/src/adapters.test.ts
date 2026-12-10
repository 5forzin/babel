import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  MAX_TOOL_RESULT_CHARS,
  TurnGuardrailError,
  createWorkspaceTools,
  extractLowerMaxTokensCeiling,
  resolveMaxOutputTokens,
  runAgentTurn,
  runAnthropicMessagesTurn,
  runOpenAiChatTurn
} from "../dist/index.js";
import type { AdapterRunInput, AdapterRunResult, AgentToolSpec } from "../dist/index.js";

interface RecordedRequest {
  url: string;
  body: Record<string, unknown>;
}

interface MockProvider {
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

async function startMockProvider(
  respond: (request: RecordedRequest, ordinal: number, res: http.ServerResponse) => void
): Promise<MockProvider> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      const recorded: RecordedRequest = { url: req.url ?? "", body: JSON.parse(raw || "{}") as Record<string, unknown> };
      requests.push(recorded);
      respond(recorded, requests.length, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function sendSse(res: http.ServerResponse, events: unknown[], terminator?: string): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  if (terminator) res.write(`data: ${terminator}\n\n`);
  res.end();
}

function openAiToolCall(id: string, name: string, args: Record<string, unknown>): unknown {
  return {
    choices: [
      {
        delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] },
        finish_reason: "tool_calls"
      }
    ]
  };
}

function openAiText(text: string): unknown {
  return { choices: [{ delta: { content: text }, finish_reason: "stop" }] };
}

const echoTool = {
  name: "echo_tool",
  description: "Echoes query",
  inputSchema: { type: "object", properties: { query: { type: "string" } } },
  async execute(args: Record<string, unknown>) {
    return { ok: true, output: `echo:${String(args.query)}` };
  }
};

test("resolveMaxOutputTokens and extractLowerMaxTokensCeiling respect caps", () => {
  assert.equal(resolveMaxOutputTokens("high", 16384, 128000), 16384);
  assert.equal(extractLowerMaxTokensCeiling("max_tokens must be <= 8192", 32768), 8192);
});

test("createWorkspaceTools blocks path traversal outside workspace", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "babel-ws-tool-"));
  fs.writeFileSync(path.join(tmp, "hello.txt"), "babel-ok");
  try {
    const tools = createWorkspaceTools(tmp, { allowWrite: true });
    const readTool = tools.find((t) => t.name === "babel_fs_read")!;
    const ok = await readTool.execute({ path: "hello.txt" });
    assert.equal(ok.ok, true);
    assert.equal(ok.output, "babel-ok");

    await assert.rejects(() => readTool.execute({ path: "../../etc/passwd" }), /outside workspace/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runOpenAiChatTurn streams tool-calling loop and final answer", async () => {
  let requestCount = 0;
  const server = http.createServer((_req, res) => {
    requestCount += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (requestCount === 1) {
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, id: "tc_1", function: { name: "echo_tool", arguments: '{"query":"hi"}' } }] }, finish_reason: "tool_calls" }]
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Tool returned: hi!" }, finish_reason: "stop" }] })}\n\n`);
      res.write("data: [DONE]\n\n");
    }
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  try {
    const events: string[] = [];
    const result = await runOpenAiChatTurn({
      sessionId: "s1",
      runtime: "openai-api",
      protocol: "openai",
      modelId: "openai/gpt-test",
      upstreamModelId: "gpt-test",
      prompt: "Call echo_tool",
      workspaceDir: process.cwd(),
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "test-key",
      tools: [
        {
          name: "echo_tool",
          description: "Echoes query",
          inputSchema: { type: "object", properties: { query: { type: "string" } } },
          async execute(args) {
            return { ok: true, output: `echo:${String(args.query)}` };
          }
        }
      ],
      onEvent(ev) {
        events.push(ev.type);
      }
    });

    assert.equal(requestCount, 2);
    assert.equal(result.text, "Tool returned: hi!");
    assert.ok(events.includes("tool.start"));
    assert.ok(events.includes("tool.end"));
    assert.ok(events.includes("turn.complete"));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("runAnthropicMessagesTurn accumulates usage and cache tokens across tool rounds", async () => {
  const provider = await startMockProvider((_request, ordinal, res) => {
    if (ordinal === 1) {
      sendSse(res, [
        {
          type: "message_start",
          message: {
            usage: { input_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300, output_tokens: 1 }
          }
        },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "echo_tool" } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"query":"hi"}' } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 40 } },
        { type: "message_stop" }
      ]);
      return;
    }
    sendSse(res, [
      {
        type: "message_start",
        message: {
          usage: { input_tokens: 150, cache_read_input_tokens: 2300, cache_creation_input_tokens: 50, output_tokens: 1 }
        }
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 25 } },
      { type: "message_stop" }
    ]);
  });

  try {
    const usageEvents: Array<Record<string, unknown>> = [];
    const result = await runAnthropicMessagesTurn({
      sessionId: "s1",
      runtime: "anthropic-api",
      protocol: "anthropic",
      modelId: "anthropic/claude-test",
      upstreamModelId: "claude-test",
      prompt: "Call echo_tool",
      workspaceDir: process.cwd(),
      baseUrl: provider.baseUrl,
      apiKey: "test-key",
      tools: [echoTool],
      onEvent(ev) {
        if (ev.type === "usage.update") usageEvents.push(ev as unknown as Record<string, unknown>);
      }
    });

    assert.equal(provider.requests.length, 2);
    assert.equal(result.text, "done");
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.inputTokens, 250);
    assert.equal(result.outputTokens, 65);
    assert.equal(result.cacheReadTokens, 4300);
    assert.equal(result.cacheWriteTokens, 350);
    assert.equal(result.lastPromptTokens, 2500);

    assert.equal(usageEvents.length, 1);
    assert.equal(usageEvents[0].inputTokens, 250);
    assert.equal(usageEvents[0].outputTokens, 65);
    assert.equal(usageEvents[0].cacheReadTokens, 4300);
    assert.equal(usageEvents[0].cacheWriteTokens, 350);
  } finally {
    await provider.close();
  }
});

test("runOpenAiChatTurn accumulates usage and reports cached prompt tokens separately", async () => {
  const provider = await startMockProvider((_request, ordinal, res) => {
    if (ordinal === 1) {
      sendSse(
        res,
        [
          openAiToolCall("tc_1", "echo_tool", { query: "hi" }),
          { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 600 } } }
        ],
        "[DONE]"
      );
      return;
    }
    sendSse(
      res,
      [
        openAiText("done"),
        { choices: [], usage: { prompt_tokens: 1300, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 1000 } } }
      ],
      "[DONE]"
    );
  });

  try {
    const usageEvents: Array<Record<string, unknown>> = [];
    const result = await runOpenAiChatTurn({
      sessionId: "s1",
      runtime: "openai-api",
      protocol: "openai",
      modelId: "openai/gpt-test",
      upstreamModelId: "gpt-test",
      prompt: "Call echo_tool",
      workspaceDir: process.cwd(),
      baseUrl: `${provider.baseUrl}/v1`,
      apiKey: "test-key",
      tools: [echoTool],
      onEvent(ev) {
        if (ev.type === "usage.update") usageEvents.push(ev as unknown as Record<string, unknown>);
      }
    });

    assert.equal(provider.requests.length, 2);
    assert.deepEqual(provider.requests[0].body.stream_options, { include_usage: true });
    assert.equal(result.text, "done");
    assert.equal(result.inputTokens, 700);
    assert.equal(result.outputTokens, 50);
    assert.equal(result.cacheReadTokens, 1600);
    assert.equal(result.cacheWriteTokens, 0);
    assert.equal(result.lastPromptTokens, 1300);

    assert.equal(usageEvents.length, 1);
    assert.equal(usageEvents[0].inputTokens, 700);
    assert.equal(usageEvents[0].outputTokens, 50);
    assert.equal(usageEvents[0].cacheReadTokens, 1600);
    assert.equal(usageEvents[0].cacheWriteTokens, 0);
  } finally {
    await provider.close();
  }
});

test("runOpenAiChatTurn retries with max_completion_tokens when max_tokens is rejected", async () => {
  let accepted = 0;
  const provider = await startMockProvider((request, _ordinal, res) => {
    if ("max_tokens" in request.body) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
            type: "invalid_request_error",
            param: "max_tokens",
            code: "unsupported_parameter"
          }
        })
      );
      return;
    }
    accepted += 1;
    sendSse(res, [accepted === 1 ? openAiToolCall("tc_1", "echo_tool", { query: "hi" }) : openAiText("done")], "[DONE]");
  });

  try {
    const result = await runOpenAiChatTurn({
      sessionId: "s1",
      runtime: "openai-api",
      protocol: "openai",
      modelId: "openai/reasoning-test",
      upstreamModelId: "reasoning-test",
      prompt: "Call echo_tool",
      workspaceDir: process.cwd(),
      baseUrl: `${provider.baseUrl}/v1`,
      apiKey: "test-key",
      effort: "medium",
      tools: [echoTool],
      onEvent() {}
    });

    assert.equal(result.text, "done");
    assert.equal(provider.requests.length, 3, "one rejected request, then one accepted request per round");
    const [rejected, retried, nextRound] = provider.requests.map((request) => request.body);
    assert.equal(rejected.max_tokens, 16384);
    assert.equal("max_completion_tokens" in rejected, false);
    assert.equal(retried.max_completion_tokens, 16384);
    assert.equal("max_tokens" in retried, false);
    assert.equal(nextRound.max_completion_tokens, 16384);
    assert.equal("max_tokens" in nextRound, false);
  } finally {
    await provider.close();
  }
});

test("adapters hand the turn signal to tools, forward diff previews, and bound tool results", async () => {
  const provider = await startMockProvider((_request, ordinal, res) => {
    sendSse(res, [ordinal === 1 ? openAiToolCall("tc_1", "patch_tool", { path: "a.txt" }) : openAiText("done")], "[DONE]");
  });

  try {
    const controller = new AbortController();
    const events: string[] = [];
    const previews: Array<Record<string, unknown>> = [];
    let receivedSignal: AbortSignal | undefined;
    const oversized = `${"h".repeat(60_000)}${"t".repeat(60_000)}`;

    await runOpenAiChatTurn({
      sessionId: "s1",
      runtime: "openai-api",
      protocol: "openai",
      modelId: "openai/gpt-test",
      upstreamModelId: "gpt-test",
      prompt: "Patch the file",
      workspaceDir: process.cwd(),
      baseUrl: `${provider.baseUrl}/v1`,
      apiKey: "test-key",
      signal: controller.signal,
      tools: [
        {
          name: "patch_tool",
          description: "Returns a diff preview and a very large output",
          inputSchema: { type: "object", properties: { path: { type: "string" } } },
          async execute(_args, ctx) {
            receivedSignal = ctx?.signal;
            return {
              ok: true,
              output: oversized,
              diff: { filePath: "a.txt", additions: 1, deletions: 1, unifiedDiff: "--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-a\n+b" }
            };
          }
        }
      ],
      onEvent(ev) {
        events.push(ev.type);
        if (ev.type === "diff.preview") previews.push(ev as unknown as Record<string, unknown>);
      }
    });

    assert.equal(receivedSignal, controller.signal);
    assert.deepEqual(previews, [
      {
        type: "diff.preview",
        filePath: "a.txt",
        additions: 1,
        deletions: 1,
        unifiedDiff: "--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-a\n+b"
      }
    ]);
    assert.ok(events.indexOf("diff.preview") > events.indexOf("tool.start"));
    assert.ok(events.indexOf("diff.preview") < events.indexOf("tool.end"));

    const followUp = provider.requests[1].body.messages as Array<{ role: string; content: string }>;
    const toolMessage = followUp[followUp.length - 1];
    assert.equal(toolMessage.role, "tool");
    const omitted = oversized.length - MAX_TOOL_RESULT_CHARS;
    assert.ok(toolMessage.content.includes(`\n[... ${omitted} chars omitted ...]\n`));
    assert.ok(toolMessage.content.startsWith("hhhh"));
    assert.ok(toolMessage.content.endsWith("tttt"));
    assert.ok(toolMessage.content.length < MAX_TOOL_RESULT_CHARS + 64);
  } finally {
    await provider.close();
  }
});

test("runAgentTurn rejects runtimes that have no adapter yet", async () => {
  for (const runtime of ["codex", "opencode"] as const) {
    const events: string[] = [];
    await assert.rejects(
      () =>
        runAgentTurn({
          sessionId: "s1",
          runtime,
          protocol: "cli",
          modelId: `${runtime}/default`,
          prompt: "hello",
          workspaceDir: process.cwd(),
          baseUrl: "",
          apiKey: "",
          onEvent(ev) {
            events.push(ev.type);
          }
        }),
      new RegExp(`Runtime "${runtime}" is not supported yet`)
    );
    assert.deepEqual(events, [], "no CLI process may be started for an unsupported runtime");
  }
});

type ScriptedBlock = { text: string } | { id: string; name: string; args: Record<string, unknown> };

interface ScriptedResponse {
  blocks: ScriptedBlock[];
  /** Token usage reported for the request; left out to imitate a provider that reports none. */
  usage?: { input: number; output: number };
}

interface ToolResultView {
  callId: string;
  content: string;
  isError?: boolean;
}

/** What differs between the two HTTP protocols, so each guardrail test runs against both adapters. */
interface ProtocolHarness {
  label: string;
  naturalStopReason: string;
  run: (input: AdapterRunInput) => Promise<AdapterRunResult>;
  target: (provider: MockProvider) => Pick<AdapterRunInput, "runtime" | "protocol" | "modelId" | "upstreamModelId" | "baseUrl">;
  send: (res: http.ServerResponse, response: ScriptedResponse) => void;
  advertisedTools: (body: Record<string, unknown>) => Array<{ name: string; schema: unknown }>;
  systemPrompt: (body: Record<string, unknown>) => string;
  /** Tool results the adapter appended for the most recent round. */
  toolResults: (body: Record<string, unknown>) => ToolResultView[];
}

function isToolBlock(block: ScriptedBlock): block is { id: string; name: string; args: Record<string, unknown> } {
  return !("text" in block);
}

const openAiHarness: ProtocolHarness = {
  label: "runOpenAiChatTurn",
  naturalStopReason: "stop",
  run: runOpenAiChatTurn,
  target: (provider) => ({
    runtime: "openai-api",
    protocol: "openai",
    modelId: "openai/gpt-test",
    upstreamModelId: "gpt-test",
    baseUrl: `${provider.baseUrl}/v1`
  }),
  send(res, response) {
    const chunks: unknown[] = [];
    for (const block of response.blocks) {
      if (!isToolBlock(block)) chunks.push({ choices: [{ delta: { content: block.text } }] });
    }
    const toolCalls = response.blocks.filter(isToolBlock);
    if (toolCalls.length > 0) {
      chunks.push({
        choices: [
          {
            delta: {
              tool_calls: toolCalls.map((call, index) => ({
                index,
                id: call.id,
                function: { name: call.name, arguments: JSON.stringify(call.args) }
              }))
            },
            finish_reason: "tool_calls"
          }
        ]
      });
    } else {
      chunks.push({ choices: [{ delta: {}, finish_reason: "stop" }] });
    }
    if (response.usage) {
      chunks.push({ choices: [], usage: { prompt_tokens: response.usage.input, completion_tokens: response.usage.output } });
    }
    sendSse(res, chunks, "[DONE]");
  },
  advertisedTools: (body) =>
    ((body.tools as Array<{ function: { name: string; parameters: unknown } }> | undefined) ?? []).map((tool) => ({
      name: tool.function.name,
      schema: tool.function.parameters
    })),
  systemPrompt(body) {
    const [first] = body.messages as Array<{ role: string; content: string }>;
    return first.role === "system" ? first.content : "";
  },
  toolResults(body) {
    const messages = body.messages as Array<Record<string, unknown>>;
    const results: ToolResultView[] = [];
    for (let index = messages.length - 1; index >= 0 && messages[index].role === "tool"; index -= 1) {
      results.unshift({ callId: String(messages[index].tool_call_id), content: String(messages[index].content) });
    }
    return results;
  }
};

const anthropicHarness: ProtocolHarness = {
  label: "runAnthropicMessagesTurn",
  naturalStopReason: "end_turn",
  run: runAnthropicMessagesTurn,
  target: (provider) => ({
    runtime: "anthropic-api",
    protocol: "anthropic",
    modelId: "anthropic/claude-test",
    upstreamModelId: "claude-test",
    baseUrl: provider.baseUrl
  }),
  send(res, response) {
    const events: unknown[] = [
      { type: "message_start", message: { usage: { input_tokens: response.usage?.input ?? 0, output_tokens: 0 } } }
    ];
    response.blocks.forEach((block, index) => {
      if (isToolBlock(block)) {
        events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name } });
        events.push({
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(block.args) }
        });
      } else {
        events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
        events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
      }
      events.push({ type: "content_block_stop", index });
    });
    events.push({
      type: "message_delta",
      delta: { stop_reason: response.blocks.some(isToolBlock) ? "tool_use" : "end_turn" },
      usage: { output_tokens: response.usage?.output ?? 0 }
    });
    events.push({ type: "message_stop" });
    sendSse(res, events);
  },
  advertisedTools: (body) =>
    ((body.tools as Array<{ name: string; input_schema: unknown }> | undefined) ?? []).map((tool) => ({
      name: tool.name,
      schema: tool.input_schema
    })),
  systemPrompt: (body) => (typeof body.system === "string" ? body.system : ""),
  toolResults(body) {
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    const last = messages[messages.length - 1];
    if (!last || !Array.isArray(last.content)) return [];
    return (last.content as Array<Record<string, unknown>>)
      .filter((block) => block.type === "tool_result")
      .map((block) => ({
        callId: String(block.tool_use_id),
        content: String(block.content),
        isError: block.is_error === true
      }));
  }
};

/** Replies to request `n` with the n-th scripted response; an unscripted request fails the turn. */
function startScriptedProvider(
  harness: ProtocolHarness,
  script: ScriptedResponse[] | ((ordinal: number) => ScriptedResponse)
): Promise<MockProvider> {
  return startMockProvider((_request, ordinal, res) => {
    const response = typeof script === "function" ? script(ordinal) : script[ordinal - 1];
    if (!response) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Unscripted request ${ordinal}` } }));
      return;
    }
    harness.send(res, response);
  });
}

function scriptedTurn(
  harness: ProtocolHarness,
  provider: MockProvider,
  events: Array<Record<string, unknown>>,
  extra: Partial<AdapterRunInput> = {}
): AdapterRunInput {
  return {
    sessionId: "s1",
    ...harness.target(provider),
    prompt: "Run the scripted turn",
    workspaceDir: process.cwd(),
    apiKey: "test-key",
    onEvent(event) {
      events.push(event as unknown as Record<string, unknown>);
    },
    ...extra
  };
}

const answerSchema = {
  type: "object",
  properties: { answer: { type: "string" }, count: { type: "integer" } },
  required: ["answer", "count"],
  additionalProperties: false
};

for (const harness of [openAiHarness, anthropicHarness]) {
  test(`${harness.label} returns structured output once a rejected submission has been corrected`, async () => {
    const provider = await startScriptedProvider(harness, [
      { blocks: [{ id: "call_1", name: "babel_submit_result", args: { answer: 42 } }] },
      { blocks: [{ id: "call_2", name: "babel_submit_result", args: { answer: "ok", count: 3 } }] }
    ]);

    try {
      const events: Array<Record<string, unknown>> = [];
      const result = await harness.run(
        scriptedTurn(harness, provider, events, {
          tools: [echoTool],
          systemContext: "Base instructions.",
          outputSchema: answerSchema
        })
      );

      assert.equal(provider.requests.length, 2, "an accepted submission ends the turn without another request");
      const [first, second] = provider.requests.map((request) => request.body);

      assert.deepEqual(harness.advertisedTools(first), [
        { name: "echo_tool", schema: echoTool.inputSchema },
        { name: "babel_submit_result", schema: answerSchema }
      ]);
      const systemPrompt = harness.systemPrompt(first);
      assert.ok(systemPrompt.startsWith("Base instructions.\n\n[Structured Result]\n"), systemPrompt);
      assert.match(systemPrompt, /only an accepted `babel_submit_result` call completes the turn/);

      const [rejection, ...others] = harness.toolResults(second);
      assert.deepEqual(others, []);
      assert.equal(rejection.callId, "call_1");
      if (rejection.isError !== undefined) assert.equal(rejection.isError, true);
      assert.deepEqual(JSON.parse(rejection.content), {
        accepted: false,
        errors: [
          { path: "$", message: 'Missing required property "count".' },
          { path: "$.answer", message: "Expected type string but received number." }
        ],
        instruction: "Correct every listed issue and call babel_submit_result again with the complete result."
      });

      assert.deepEqual(result.structuredOutput, { answer: "ok", count: 3 });
      assert.equal(result.stopReason, "structured_output");
      assert.equal(result.text, '{"answer":"ok","count":3}', "the result is the reply when the model wrote no prose");

      const init = events.find((event) => event.type === "session.init");
      assert.deepEqual(init?.tools, ["echo_tool", "babel_submit_result"]);
      assert.deepEqual(
        events.filter((event) => event.type === "tool.end").map((event) => [event.callId, event.name, event.ok]),
        [
          ["call_1", "babel_submit_result", false],
          ["call_2", "babel_submit_result", true]
        ]
      );
      assert.deepEqual(
        events.filter((event) => event.type === "text.delta"),
        [{ type: "text.delta", text: '{"answer":"ok","count":3}' }]
      );
      assert.deepEqual(events[events.length - 1], {
        type: "turn.complete",
        stopReason: "structured_output",
        resultText: '{"answer":"ok","count":3}',
        structuredOutput: { answer: "ok", count: 3 }
      });
    } finally {
      await provider.close();
    }
  });

  test(`${harness.label} keeps the model's prose and skips calls issued after the accepted result`, async () => {
    const provider = await startScriptedProvider(harness, [
      {
        blocks: [
          { text: "Checked the inputs. " },
          { id: "call_1", name: "echo_tool", args: { query: "before" } },
          { id: "call_2", name: "babel_submit_result", args: { answer: "ok", count: 1 } },
          { id: "call_3", name: "echo_tool", args: { query: "after" } }
        ]
      }
    ]);

    try {
      const echoed: string[] = [];
      const events: Array<Record<string, unknown>> = [];
      const result = await harness.run(
        scriptedTurn(harness, provider, events, {
          tools: [
            {
              ...echoTool,
              async execute(args: Record<string, unknown>) {
                echoed.push(String(args.query));
                return { ok: true, output: `echo:${String(args.query)}` };
              }
            }
          ],
          outputSchema: answerSchema
        })
      );

      assert.equal(provider.requests.length, 1);
      assert.deepEqual(echoed, ["before"]);
      assert.deepEqual(result.structuredOutput, { answer: "ok", count: 1 });
      assert.equal(result.stopReason, "structured_output");
      assert.equal(result.text, "Checked the inputs. ");
      assert.deepEqual(
        events.filter((event) => event.type === "tool.start").map((event) => event.callId),
        ["call_1", "call_2"]
      );
      const completion = events[events.length - 1];
      assert.equal(completion.type, "turn.complete");
      assert.equal(completion.resultText, '{"answer":"ok","count":1}');
      assert.deepEqual(completion.structuredOutput, { answer: "ok", count: 1 });
    } finally {
      await provider.close();
    }
  });

  test(`${harness.label} reports structured_output_missing when the model never submits a result`, async () => {
    const provider = await startScriptedProvider(harness, [{ blocks: [{ text: "The answer is ok." }] }]);

    try {
      const events: Array<Record<string, unknown>> = [];
      const result = await harness.run(scriptedTurn(harness, provider, events, { outputSchema: answerSchema }));

      assert.equal(provider.requests.length, 1);
      assert.equal(result.stopReason, "structured_output_missing");
      assert.equal("structuredOutput" in result, false);
      assert.equal(result.text, "The answer is ok.");
      assert.deepEqual(events[events.length - 1], {
        type: "turn.complete",
        stopReason: "structured_output_missing",
        resultText: "The answer is ok."
      });
    } finally {
      await provider.close();
    }
  });

  test(`${harness.label} stops with budget_exceeded once the token budget is reached between rounds`, async () => {
    // Every reply asks for another tool call and reports 600 tokens, so only the budget can end the turn.
    const provider = await startScriptedProvider(harness, (ordinal) => ({
      blocks: [{ id: `call_${ordinal}`, name: "echo_tool", args: { query: `round ${ordinal}` } }],
      usage: { input: 500, output: 100 }
    }));

    try {
      const events: Array<Record<string, unknown>> = [];
      const result = await harness.run(
        scriptedTurn(harness, provider, events, { tools: [echoTool], maxBudgetTokens: 1000 })
      );

      assert.equal(provider.requests.length, 2, "600 tokens allow a second request, 1200 tokens forbid a third");
      assert.equal(result.stopReason, "budget_exceeded");
      assert.equal(result.inputTokens, 1000);
      assert.equal(result.outputTokens, 200);
      assert.deepEqual(
        events.filter((event) => event.type === "tool.end").map((event) => event.callId),
        ["call_1", "call_2"],
        "tool calls of the last permitted request still run"
      );
      const completion = events[events.length - 1];
      assert.equal(completion.type, "turn.complete");
      assert.equal(completion.stopReason, "budget_exceeded");
    } finally {
      await provider.close();
    }
  });

  test(`${harness.label} completes normally while the token budget is not reached`, async () => {
    const provider = await startScriptedProvider(harness, [
      { blocks: [{ id: "call_1", name: "echo_tool", args: { query: "hi" } }], usage: { input: 500, output: 100 } },
      { blocks: [{ text: "done" }], usage: { input: 700, output: 50 } }
    ]);

    try {
      const result = await harness.run(
        scriptedTurn(harness, provider, [], { tools: [echoTool], maxBudgetTokens: 1_000_000 })
      );
      assert.equal(provider.requests.length, 2);
      assert.equal(result.stopReason, harness.naturalStopReason);
      assert.equal(result.text, "done");
    } finally {
      await provider.close();
    }
  });

  test(`${harness.label} refuses to continue under a token budget when the provider reports no usage`, async () => {
    const provider = await startScriptedProvider(harness, () => ({
      blocks: [{ id: "call_1", name: "echo_tool", args: { query: "hi" } }]
    }));

    try {
      await assert.rejects(
        () => harness.run(scriptedTurn(harness, provider, [], { tools: [echoTool], maxBudgetTokens: 1000 })),
        /The provider reported no token usage for this turn, so the token budget cannot be enforced\./
      );
      assert.equal(provider.requests.length, 1, "no further request is sent once the budget cannot be checked");
    } finally {
      await provider.close();
    }
  });

  test(`${harness.label} rejects a USD budget and an unsupported output schema before contacting the provider`, async () => {
    const provider = await startScriptedProvider(harness, []);

    try {
      const events: Array<Record<string, unknown>> = [];
      await assert.rejects(
        () => harness.run(scriptedTurn(harness, provider, events, { maxBudgetUsd: 0.5 })),
        (err: unknown) => {
          assert.ok(err instanceof TurnGuardrailError);
          assert.match(err.message, /^USD spend caps require a runtime that reports USD cost, such as the Claude CLI\./);
          assert.match(err.message, /set a token budget instead \(--max-budget-tokens \/ maxBudgetTokens\)\.$/);
          return true;
        }
      );
      await assert.rejects(
        () => runAgentTurn(scriptedTurn(harness, provider, events, { maxBudgetUsd: 0.5 })),
        /^TurnGuardrailError: USD spend caps require a runtime that reports USD cost/
      );

      await assert.rejects(
        () =>
          harness.run(
            scriptedTurn(harness, provider, events, {
              outputSchema: { type: "object", properties: { id: { type: "string", pattern: "^[a-z]+$" } } }
            })
          ),
        (err: unknown) => {
          assert.ok(err instanceof TurnGuardrailError);
          assert.match(err.message, /- \$\.properties\.id: Unsupported keyword "pattern"\./);
          return true;
        }
      );
      await assert.rejects(
        () => harness.run(scriptedTurn(harness, provider, events, { outputSchema: { type: "array" } })),
        /The output schema must declare "type": "object" at its root/
      );

      assert.equal(provider.requests.length, 0, "a refused turn never reaches the provider");
      assert.deepEqual(events, [], "a refused turn emits no events");
    } finally {
      await provider.close();
    }
  });

  test(`${harness.label} runs consecutive read-only calls concurrently and returns results in call order`, async () => {
    const provider = await startScriptedProvider(harness, [
      {
        blocks: [
          { id: "call_1", name: "slow_read", args: { query: "a", delayMs: 60 } },
          { id: "call_2", name: "slow_read", args: { query: "b", delayMs: 20 } },
          { id: "call_3", name: "slow_read", args: { query: "c", delayMs: 1 } },
          { id: "call_4", name: "write_tool", args: { query: "d" } }
        ]
      },
      { blocks: [{ text: "done" }] }
    ]);

    try {
      let running = 0;
      let peak = 0;
      let readsRunningDuringWrite = -1;
      const finished: string[] = [];
      const inputSchema = { type: "object", properties: { query: { type: "string" }, delayMs: { type: "number" } } };
      const tools: AgentToolSpec[] = [
        {
          name: "slow_read",
          description: "Waits, then echoes query",
          inputSchema,
          readOnly: true,
          async execute(args) {
            running += 1;
            peak = Math.max(peak, running);
            await new Promise((resolve) => setTimeout(resolve, Number(args.delayMs)));
            running -= 1;
            finished.push(String(args.query));
            return { ok: true, output: `read:${String(args.query)}` };
          }
        },
        {
          name: "write_tool",
          description: "Records how many reads are still running",
          inputSchema,
          async execute() {
            readsRunningDuringWrite = running;
            return { ok: true, output: "written" };
          }
        }
      ];

      const result = await harness.run(scriptedTurn(harness, provider, [], { tools }));

      assert.equal(result.text, "done");
      assert.equal(peak, 3, "the three read-only calls overlap");
      assert.deepEqual(finished, ["c", "b", "a"], "they finish in a different order than they were issued in");
      assert.equal(readsRunningDuringWrite, 0, "the mutating call waits for every read-only call before it");
      assert.deepEqual(
        harness.toolResults(provider.requests[1].body).map((entry) => [entry.callId, entry.content]),
        [
          ["call_1", "read:a"],
          ["call_2", "read:b"],
          ["call_3", "read:c"],
          ["call_4", "written"]
        ]
      );
    } finally {
      await provider.close();
    }
  });

  test(`${harness.label} applies the tool hooks of the turn`, async () => {
    const provider = await startScriptedProvider(harness, [
      {
        blocks: [
          { id: "call_1", name: "echo_tool", args: { query: "blocked" } },
          { id: "call_2", name: "write_tool", args: { query: "first" } },
          { id: "call_3", name: "write_tool", args: { query: "second" } }
        ]
      },
      { blocks: [{ text: "done" }] }
    ]);

    try {
      const prepared: string[] = [];
      const written: string[] = [];
      const writeTool: AgentToolSpec = {
        name: "write_tool",
        description: "Records query",
        inputSchema: echoTool.inputSchema,
        async execute(args) {
          written.push(String(args.query));
          return { ok: true, output: "written" };
        }
      };

      await harness.run(
        scriptedTurn(harness, provider, [], {
          tools: [{ ...echoTool, readOnly: true }, writeTool],
          toolHooks: {
            beforeToolExecute: (info) =>
              info.tool.name === "echo_tool" ? { allow: false, reason: "Denied by policy." } : { allow: true },
            onBeforeFirstMutation(info) {
              prepared.push(info.call.callId);
            }
          }
        })
      );

      assert.deepEqual(written, ["first", "second"]);
      assert.deepEqual(prepared, ["call_2"], "the first mutation of the turn is announced exactly once");
      assert.deepEqual(
        harness.toolResults(provider.requests[1].body).map((entry) => [entry.callId, entry.content]),
        [
          ["call_1", "Denied by policy."],
          ["call_2", "written"],
          ["call_3", "written"]
        ]
      );
    } finally {
      await provider.close();
    }
  });
}
