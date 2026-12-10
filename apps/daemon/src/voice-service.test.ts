import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { createBabelDaemon } from "../dist/index.js";
import { DEFAULT_DICTATION_MODEL, DEFAULT_LIVE_MODEL, DEFAULT_LIVE_VOICE } from "../dist/voice-service.js";

function withTempHome<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "babel-voice-test-"));
  return fn(dir).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("daemon voice entitlement follows Babel Cloud plan with zero local API keys and proxies dictation & live WS", async () => {
  await withTempHome(async (dir) => {
    // Minimal mock Babel Cloud hub verifying Bearer token, plan gating, dictation proxy & Live Voice WS proxy
    let lastContextHeader = "";
    const mockCloud = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
      const auth = req.headers.authorization || "";

      if (req.url === "/api/auth/login" && req.method === "POST") {
        const isPro = body.email === "pro@babel.test";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            token: isPro ? "bc_pro_token" : "bc_free_token",
            account: {
              id: isPro ? "usr_pro" : "usr_free",
              email: String(body.email),
              name: isPro ? "Pro User" : "Free User",
              role: "user",
              plan: isPro ? "pro" : "free",
              relayNodeLimit: isPro ? 999 : 0,
              cloudSyncEnabled: isPro,
              cloudAutomationsEnabled: isPro,
              voiceEnabled: isPro,
              createdAt: new Date().toISOString()
            }
          })
        );
        return;
      }

      if (req.url === "/api/voice/transcribe" && req.method === "POST") {
        if (auth !== "Bearer bc_pro_token") {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Babel Plus or Pro required." }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            text: "Oi Babel, roda os testes",
            model: String(body.model || DEFAULT_DICTATION_MODEL),
            durationMs: 42,
            usage: { promptTokens: 50, outputTokens: 8, totalTokens: 58 }
          })
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const mockWss = new WebSocketServer({ noServer: true });
    mockCloud.on("upgrade", (req, socket, head) => {
      if (req.url?.startsWith("/ws/voice-live") && req.headers.authorization === "Bearer bc_pro_token") {
        lastContextHeader = String(req.headers["x-babel-voice-context"] || "");
        mockWss.handleUpgrade(req, socket, head, (ws) => {
          ws.send(JSON.stringify({ type: "ready", model: DEFAULT_LIVE_MODEL, voice: "Zephyr" }));
          ws.on("message", (raw) => {
            const msg = JSON.parse(String(raw)) as { type?: string; text?: string };
            if (msg.type === "text") {
              ws.send(JSON.stringify({ type: "transcript.output", text: `Echo: ${msg.text}` }));
              ws.send(JSON.stringify({ type: "turn.complete" }));
            }
          });
        });
        return;
      }
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
    });

    await new Promise<void>((resolve) => mockCloud.listen(0, "127.0.0.1", resolve));
    const cloudAddr = mockCloud.address();
    const cloudPort = typeof cloudAddr === "object" && cloudAddr ? cloudAddr.port : 0;

    const daemon = await createBabelDaemon({
      port: 0,
      bindHost: "127.0.0.1",
      babelHomeDir: dir,
      sqlitePath: path.join(dir, "babel.sqlite"),
      vaultKeyPath: path.join(dir, "vault.key"),
      userModulesDir: path.join(dir, "modules"),
      defaultWorkspaceDir: dir,
      embedded: true
    });
    const port = await daemon.listen();
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${daemon.config.authToken}`
    };

    try {
      // Point daemon cloud hub at local mock cloud
      await fetch(`${base}/api/cloud/hub-url`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ hubUrl: `http://127.0.0.1:${cloudPort}` })
      });

      // 1. Signed out -> not included, preferences still persist cleanly
      const initial = (await (await fetch(`${base}/api/voice/config`, { headers })).json()) as {
        voice: { included: boolean; signedIn: boolean; plan: string | null; liveVoice: string; dictationModel: string };
      };
      assert.equal(initial.voice.included, false);
      assert.equal(initial.voice.signedIn, false);
      assert.equal(initial.voice.plan, null);
      assert.equal(initial.voice.liveVoice, DEFAULT_LIVE_VOICE);
      assert.equal(initial.voice.dictationModel, DEFAULT_DICTATION_MODEL);

      const prefRes = (await (
        await fetch(`${base}/api/voice/config`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ liveVoice: "Zephyr", dictationClean: false })
        })
      ).json()) as { voice: { liveVoice: string; dictationClean: boolean } };
      assert.equal(prefRes.voice.liveVoice, "Zephyr");
      assert.equal(prefRes.voice.dictationClean, false);

      // 2. Free account -> signed in, voice NOT included, dictation rejected
      await fetch(`${base}/api/cloud/login`, {
        method: "POST",
        headers,
        body: JSON.stringify({ email: "free@babel.test", password: "password1234" })
      });
      const freeCfg = (await (await fetch(`${base}/api/voice/config`, { headers })).json()) as {
        voice: { included: boolean; signedIn: boolean; plan: string };
      };
      assert.equal(freeCfg.voice.signedIn, true);
      assert.equal(freeCfg.voice.plan, "free");
      assert.equal(freeCfg.voice.included, false);

      const freeTr = await fetch(`${base}/api/audio/transcribe`, {
        method: "POST",
        headers,
        body: JSON.stringify({ audioBase64: "AAAA", mimeType: "audio/wav" })
      });
      assert.notEqual(freeTr.status, 200);

      // 3. Pro account -> voice included, dictation & live WS proxy cleanly through Cloud!
      await fetch(`${base}/api/cloud/login`, {
        method: "POST",
        headers,
        body: JSON.stringify({ email: "pro@babel.test", password: "password1234" })
      });
      const proCfg = (await (await fetch(`${base}/api/voice/config`, { headers })).json()) as {
        voice: { included: boolean; signedIn: boolean; plan: string };
      };
      assert.equal(proCfg.voice.included, true);
      assert.equal(proCfg.voice.plan, "pro");

      const trRes = await fetch(`${base}/api/audio/transcribe`, {
        method: "POST",
        headers,
        body: JSON.stringify({ audioBase64: "AAAA", mimeType: "audio/wav" })
      });
      assert.equal(trRes.status, 200);
      const trJson = (await trRes.json()) as { text: string };
      assert.equal(trJson.text, "Oi Babel, roda os testes");

      const sess = daemon.sessions.createSession({ workspaceDir: dir, modelId: "test" });
      const liveReply = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws/voice-live?token=${encodeURIComponent(daemon.config.authToken)}&sessionId=${sess.id}`
        );
        let out = "";
        ws.on("message", (raw) => {
          const msg = JSON.parse(String(raw)) as { type?: string; text?: string };
          if (msg.type === "ready") {
            ws.send(JSON.stringify({ type: "text", text: "fala babel" }));
          } else if (msg.type === "transcript.output") {
            out += msg.text || "";
          } else if (msg.type === "turn.complete") {
            ws.close();
            resolve(out);
          }
        });
        ws.on("error", reject);
      });
      assert.equal(liveReply, "Echo: fala babel");
      assert.ok(Buffer.from(lastContextHeader, "base64").toString("utf8").includes("Workspace:"));

      const vtRes = await fetch(`${base}/api/sessions/${sess.id}/voice-transcript`, {
        method: "POST",
        headers,
        body: JSON.stringify({ userText: "fala babel", assistantText: "Echo: fala babel", modelId: DEFAULT_LIVE_MODEL })
      });
      assert.equal(vtRes.status, 201);
      assert.equal(daemon.sessions.listMessages(sess.id).length, 2);
    } finally {
      await daemon.close();
      mockWss.close();
      await new Promise<void>((resolve) => mockCloud.close(() => resolve()));
    }
  });
});
