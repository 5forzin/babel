import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { createBabelNodeServer, isWorkspaceAllowed } from "../dist/server.js";

test("isWorkspaceAllowed blocks path traversal outside allowed roots", () => {
  const root = path.resolve(os.tmpdir(), "babel-allowed-root");
  assert.equal(isWorkspaceAllowed(root, [root]), true);
  assert.equal(isWorkspaceAllowed(path.join(root, "sub"), [root]), true);
  assert.equal(isWorkspaceAllowed(path.resolve(root, "..", "outside"), [root]), false);
});

test("babel-node rejects unauthorized tokens and runs scoped remote commands when paired", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "babel-node-test-"));
  const node = createBabelNodeServer({
    name: "test-node",
    bindHost: "127.0.0.1",
    port: 0,
    authToken: "secret-node-token",
    allowedWorkspaces: [tmp]
  });
  const port = await node.listen();

  try {
    // 1. Unauthorized connection must fail handshake with 401
    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { authorization: "Bearer wrong" } });
          ws.on("open", () => {
            ws.close();
            resolve();
          });
          ws.on("error", reject);
        }),
      /401/
    );

    // 2. Authorized connection receives telemetry and executes scoped task
    const output = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
        headers: { authorization: "Bearer secret-node-token" }
      });
      ws.on("open", () => {
        ws.send(
          JSON.stringify({
            type: "rpc.request",
            requestId: "r1",
            method: "node.spawn_task",
            params: { command: "echo babel-remote-ok", workspaceDir: tmp }
          })
        );
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { type: string; requestId?: string; result?: { output?: string } };
        if (msg.type === "rpc.response" && msg.requestId === "r1") {
          ws.close();
          resolve(msg.result?.output ?? "");
        }
      });
      ws.on("error", reject);
    });

    assert.match(output, /babel-remote-ok/);
  } finally {
    await node.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("node.tool_exec exposes babel_shell_exec only when the caller grants allowExec", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "babel-node-exec-"));
  const node = createBabelNodeServer({
    name: "test-node",
    bindHost: "127.0.0.1",
    port: 0,
    authToken: "secret-node-token",
    allowedWorkspaces: [tmp]
  });
  const port = await node.listen();

  interface RpcResponse {
    type: string;
    requestId?: string;
    ok?: boolean;
    error?: string;
    result?: { ok?: boolean; output?: string; workspaceDir?: string };
  }

  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { authorization: "Bearer secret-node-token" } });
  const waiters = new Map<string, (msg: RpcResponse) => void>();
  ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw)) as RpcResponse;
    if (msg.type === "rpc.response" && msg.requestId) waiters.get(msg.requestId)?.(msg);
  });
  const callTool = (requestId: string, params: Record<string, unknown>): Promise<RpcResponse> =>
    new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC ${requestId} timed out`)), 60_000);
      waiters.set(requestId, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      ws.send(JSON.stringify({ type: "rpc.request", requestId, method: "node.tool_exec", params }));
    });

  try {
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });
    const shellCall = { toolName: "babel_shell_exec", args: { command: "echo babel-remote-shell-ok" }, workspaceDir: tmp };

    const granted = await callTool("exec-granted", { ...shellCall, allowWrite: true, allowExec: true });
    assert.equal(granted.ok, true, granted.error);
    assert.equal(granted.result?.ok, true, granted.result?.output);
    assert.match(granted.result?.output ?? "", /babel-remote-shell-ok/);
    assert.equal(granted.result?.workspaceDir, tmp);

    const withheld = await callTool("exec-withheld", { ...shellCall, allowWrite: true });
    assert.equal(withheld.ok, false);
    assert.equal(withheld.error, "Unknown remote tool: babel_shell_exec");

    const explicitlyDenied = await callTool("exec-denied", { ...shellCall, allowWrite: true, allowExec: false });
    assert.equal(explicitlyDenied.ok, false);
    assert.equal(explicitlyDenied.error, "Unknown remote tool: babel_shell_exec");
  } finally {
    ws.terminate();
    await node.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("node.run_agent_turn offers mutating and shell tools only when the caller grants them", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "babel-node-turn-"));

  // OpenAI-compatible endpoint that records each request and answers with a short text reply.
  const advertised: string[][] = [];
  const provider = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as { tools?: Array<{ function: { name: string } }> };
      advertised.push((body.tools ?? []).map((tool) => tool.function.name));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const providerAddress = provider.address();
  const providerPort = typeof providerAddress === "object" && providerAddress ? providerAddress.port : 0;

  const node = createBabelNodeServer({
    name: "test-node",
    bindHost: "127.0.0.1",
    port: 0,
    authToken: "secret-node-token",
    allowedWorkspaces: [tmp]
  });
  const port = await node.listen();

  interface RpcResponse {
    type: string;
    requestId?: string;
    ok?: boolean;
    error?: string;
    result?: { text?: string; stopReason?: string };
  }

  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { authorization: "Bearer secret-node-token" } });
  const waiters = new Map<string, (msg: RpcResponse) => void>();
  ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw)) as RpcResponse;
    if (msg.type === "rpc.response" && msg.requestId) waiters.get(msg.requestId)?.(msg);
  });
  const runTurn = (requestId: string, grants: Record<string, unknown>): Promise<RpcResponse> =>
    new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC ${requestId} timed out`)), 60_000);
      waiters.set(requestId, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      ws.send(
        JSON.stringify({
          type: "rpc.request",
          requestId,
          method: "node.run_agent_turn",
          params: {
            prompt: "hello",
            workspaceDir: tmp,
            modelId: "scripted-model",
            baseUrl: `http://127.0.0.1:${providerPort}/v1`,
            apiKey: "scripted-key",
            ...grants
          }
        })
      );
    });

  const readTools = ["babel_fs_list", "babel_fs_glob", "babel_fs_grep", "babel_fs_read"];
  const writeTools = ["babel_fs_edit", "babel_fs_write"];

  try {
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", reject);
    });

    const cases: Array<[string, Record<string, unknown>, string[]]> = [
      ["nothing granted", {}, readTools],
      ["write granted", { allowWrite: true }, [...readTools, ...writeTools]],
      ["exec granted", { allowExec: true }, [...readTools, "babel_shell_exec"]],
      ["write and exec granted", { allowWrite: true, allowExec: true }, [...readTools, ...writeTools, "babel_shell_exec"]],
      ["exec explicitly denied", { allowWrite: true, allowExec: false }, [...readTools, ...writeTools]],
      ["truthy values that are not true", { allowWrite: "true", allowExec: 1 }, readTools]
    ];
    for (const [label, grants, expected] of cases) {
      const response = await runTurn(`turn-${advertised.length}`, grants);
      assert.equal(response.ok, true, response.error);
      assert.equal(response.result?.text, "done");
      assert.deepEqual(advertised[advertised.length - 1], expected, label);
    }
    assert.equal(advertised.length, cases.length);
  } finally {
    ws.terminate();
    await node.close();
    await new Promise<void>((resolve) => {
      provider.close(() => resolve());
      provider.closeAllConnections();
    });
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
