import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LocalSecretVault } from "../dist/crypto-vault.js";
import { openBabelDatabase } from "../dist/db.js";
import { createBabelDaemon } from "../dist/index.js";
import { DEFAULT_DICTATION_MODEL, DEFAULT_LIVE_MODEL, DEFAULT_LIVE_VOICE, VoiceService } from "../dist/voice-service.js";

function withTempHome<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "babel-voice-test-"));
  return fn(dir).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("VoiceService encrypts and masks the Gemini API key and persists voice preferences", async () => {
  await withTempHome(async (dir) => {
    const prevEnv = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      const db = openBabelDatabase(path.join(dir, "babel.sqlite"));
      const vault = new LocalSecretVault(path.join(dir, "vault.key"));
      const voice = new VoiceService(db, vault);

      const initial = voice.getPublicConfig();
      assert.equal(initial.hasApiKey, false);
      assert.equal(initial.keySource, "none");
      assert.equal(initial.dictationModel, DEFAULT_DICTATION_MODEL);
      assert.equal(initial.liveModel, DEFAULT_LIVE_MODEL);
      assert.equal(initial.liveVoice, DEFAULT_LIVE_VOICE);
      assert.equal(initial.dictationClean, true);

      const updated = voice.updateConfig({
        apiKey: "babel-test-gemini-key-7890",
        liveVoice: "Zephyr",
        dictationClean: false
      });
      assert.equal(updated.hasApiKey, true);
      assert.equal(updated.keySource, "vault");
      assert.equal(updated.keyHint, "babe…7890");
      assert.equal(updated.liveVoice, "Zephyr");
      assert.equal(updated.dictationClean, false);

      // Raw row in SQLite must never contain plaintext API key
      const raw = db.prepare("SELECT gemini_api_key_enc FROM voice_settings WHERE id = 1").get() as {
        gemini_api_key_enc: string;
      };
      assert.ok(raw.gemini_api_key_enc.length > 0);
      assert.equal(raw.gemini_api_key_enc.includes("babel-test-gemini-key"), false);

      const cleared = voice.updateConfig({ clearApiKey: true });
      assert.equal(cleared.hasApiKey, false);
      assert.equal(cleared.keyHint, "");
      db.close();
    } finally {
      if (prevEnv !== undefined) process.env.GEMINI_API_KEY = prevEnv;
    }
  });
});

test("daemon exposes authenticated voice config and voice-transcript endpoints", async () => {
  await withTempHome(async (dir) => {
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
      const patchRes = await fetch(`${base}/api/voice/config`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ apiKey: "babel-demo-gemini-key-1111", liveVoice: "Puck" })
      });
      assert.equal(patchRes.status, 200);
      const patched = (await patchRes.json()) as { voice: { hasApiKey: boolean; keyHint: string; liveVoice: string } };
      assert.equal(patched.voice.hasApiKey, true);
      assert.equal(patched.voice.keyHint, "babe…1111");
      assert.equal(patched.voice.liveVoice, "Puck");

      const sess = daemon.sessions.createSession({ workspaceDir: dir, modelId: "test" });
      const vtRes = await fetch(`${base}/api/sessions/${sess.id}/voice-transcript`, {
        method: "POST",
        headers,
        body: JSON.stringify({ userText: "Oi Babel, tudo bem?", assistantText: "Tudo ótimo! Como posso ajudar?", modelId: "gemini-4-live" })
      });
      assert.equal(vtRes.status, 201);
      const msgs = daemon.sessions.listMessages(sess.id);
      assert.equal(msgs.length, 2);
      assert.equal(msgs[0].role, "user");
      assert.equal(msgs[0].content, "Oi Babel, tudo bem?");
      assert.equal(msgs[1].role, "assistant");
      assert.equal(msgs[1].content, "Tudo ótimo! Como posso ajudar?");
    } finally {
      await daemon.close();
    }
  });
});
