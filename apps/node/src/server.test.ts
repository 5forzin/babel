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
