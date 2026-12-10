import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  MAX_TOOL_RESULT_CHARS,
  createWorkspaceTools,
  extractLowerMaxTokensCeiling,
  resolveMaxOutputTokens,
  runAgentTurn,
  runAnthropicMessagesTurn,
  runOpenAiChatTurn
} from "../dist/index.js";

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
