import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createWorkspaceTools,
  extractLowerMaxTokensCeiling,
  resolveMaxOutputTokens,
  runOpenAiChatTurn
} from "../dist/index.js";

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
