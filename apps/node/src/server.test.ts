import assert from "node:assert/strict";
import fs from "node:fs";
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
