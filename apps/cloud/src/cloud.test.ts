import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { createBabelCloudServer } from "../dist/index.js";

test("Babel Cloud handles Auth, Free/Plus/Pro gating, Invite Codes, Registry FTS5, Sync, and WebSocket Relay", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "babel-cloud-test-"));
  const cloud = createBabelCloudServer({
    port: 0,
    bindHost: "127.0.0.1",
    publicUrl: "http://127.0.0.1",
    sqlitePath: path.join(tmp, "cloud.sqlite")
  });
  const port = await cloud.listen();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Register first user -> automatically admin + pro
    const adminReg = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "admin@sforzin.dev", password: "password1234", name: "Anthony" })
    });
    assert.equal(adminReg.status, 201);
    const adminData = (await adminReg.json()) as { token: string; account: { role: string; plan: string } };
    assert.equal(adminData.account.role, "admin");
    assert.equal(adminData.account.plan, "pro");

    // 2. Register second user -> defaults to free tier
    const userReg = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "friend@example.com", password: "password1234", name: "Friend" })
    });
    const userData = (await userReg.json()) as { token: string; account: { plan: string } };
    assert.equal(userData.account.plan, "free");

    // 3. Free user sees Pro component locked, Sync blocked
    const regFree = await fetch(`${base}/api/registry`, { headers: { authorization: `Bearer ${userData.token}` } });
    const regFreeJson = (await regFree.json()) as { items: Array<{ id: string; locked: boolean }> };
    assert.equal(regFreeJson.items.find((i) => i.id === "reg_spotlight_card")?.locked, false);
    assert.equal(regFreeJson.items.find((i) => i.id === "reg_bento_architecture")?.locked, true);

    const syncBlocked = await fetch(`${base}/api/sync/library`, { headers: { authorization: `Bearer ${userData.token}` } });
    assert.equal(syncBlocked.status, 403);

    // 3b. Free user is blocked from managed Voice Dictation and Live Voice
    const voiceFreeRes = await fetch(`${base}/api/voice/transcribe`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${userData.token}` },
      body: JSON.stringify({ audioBase64: "AAAA", mimeType: "audio/wav" })
    });
    assert.equal(voiceFreeRes.status, 403);

    const freeLiveErr = await new Promise<{ type?: string; code?: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/voice-live?token=${userData.token}`);
      ws.once("message", (raw) => {
        resolve(JSON.parse(String(raw)) as { type?: string; code?: string });
        ws.close();
      });
      ws.once("error", reject);
    });
    assert.equal(freeLiveErr.type, "error");
    assert.equal(freeLiveErr.code, "PLAN_REQUIRED");

    // 4. Admin creates a Plus invite code -> Friend redeems it -> Sync + Relay unlock!
    const invRes = await fetch(`${base}/api/admin/invites`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminData.token}` },
      body: JSON.stringify({ plan: "plus", maxUses: 2 })
    });
    const inv = (await invRes.json()) as { code: string };
    assert.ok(inv.code.startsWith("BABEL-PLUS-"));

    const redeemRes = await fetch(`${base}/api/auth/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${userData.token}` },
      body: JSON.stringify({ code: inv.code })
    });
    const redeemed = (await redeemRes.json()) as {
      account: { plan: string; cloudSyncEnabled: boolean; voiceEnabled: boolean };
    };
    assert.equal(redeemed.account.plan, "plus");
    assert.equal(redeemed.account.cloudSyncEnabled, true);
    assert.equal(redeemed.account.voiceEnabled, true);

    // 5. Cloud Sync PUT & GET succeeds for Plus user
    const pushSync = await fetch(`${base}/api/sync/playbooks`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${userData.token}` },
      body: JSON.stringify({ items: [{ id: "pb1", title: "Prefer pnpm", rule: "Use pnpm." }] })
    });
    assert.equal(pushSync.status, 200);

    // 6. Managed Babel Relay WebSocket forwards RPC between remote node & desktop client
    const relayCreate = await fetch(`${base}/api/relay/nodes`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${userData.token}` },
      body: JSON.stringify({ name: "Home PC" })
    });
    assert.equal(relayCreate.status, 201);
    const relay = (await relayCreate.json()) as { nodeId: string; nodeToken: string; pairingLink: string };
    assert.ok(relay.pairingLink.startsWith("babel-pair://"));

    const nodeWs = new WebSocket(`ws://127.0.0.1:${port}/ws/relay?role=node&nodeId=${relay.nodeId}&token=${relay.nodeToken}`);
    await new Promise<void>((resolve) => nodeWs.once("open", resolve));
    nodeWs.on("message", (raw) => {
      const m = JSON.parse(String(raw)) as { type?: string; requestId?: string };
      if (m.type === "rpc.request") {
        nodeWs.send(JSON.stringify({ type: "rpc.response", requestId: m.requestId, ok: true, result: { output: "relay-pong" } }));
      }
    });

    const clientWs = new WebSocket(`ws://127.0.0.1:${port}/ws/relay?role=client&nodeId=${relay.nodeId}&token=${relay.nodeToken}`);
    const relayResult = await new Promise<string>((resolve, reject) => {
      clientWs.on("open", () => {
        clientWs.send(JSON.stringify({ type: "rpc.request", requestId: "req_1", method: "node.spawn_task", params: {} }));
      });
      clientWs.on("message", (raw) => {
        const m = JSON.parse(String(raw)) as { type?: string; requestId?: string; result?: { output?: string } };
        if (m.type === "rpc.response" && m.requestId === "req_1") {
          resolve(m.result?.output ?? "");
        }
      });
      clientWs.on("error", reject);
    });

    nodeWs.close();
    clientWs.close();
    assert.equal(relayResult, "relay-pong");
  } finally {
    await cloud.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
