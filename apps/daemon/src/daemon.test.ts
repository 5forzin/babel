import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createBabelNodeServer } from "../../node/dist/server.js";
import { matchesCronExpression } from "../dist/automation-service.js";
import { createBabelDaemon } from "../dist/index.js";

test("cron expression matcher evaluates standard 5-field expressions accurately", () => {
  const dt = new Date(2026, 11, 8, 9, 30, 0); // Dec 8, 2026 09:30 (Tuesday = 2)
  assert.equal(matchesCronExpression("30 9 * * *", dt), true);
  assert.equal(matchesCronExpression("*/15 9 * * 1-5", dt), true);
  assert.equal(matchesCronExpression("0 10 * * *", dt), false);
});

test("Babel daemon boots, seeds Living Library FTS5, stores encrypted BYOK providers, playbooks, nodes, and automations", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "babel-daemon-test-"));
  const daemon = await createBabelDaemon({
    port: 0,
    babelHomeDir: tmp,
    sqlitePath: path.join(tmp, "babel.sqlite"),
    vaultKeyPath: path.join(tmp, "vault.key"),
    userModulesDir: path.join(tmp, "modules"),
    defaultWorkspaceDir: tmp,
    authToken: "test-launch-token"
  });
  const port = await daemon.listen();
  const base = `http://127.0.0.1:${port}`;
  const headers = {
    "content-type": "application/json",
    authorization: "Bearer test-launch-token"
  };

  try {
    // Unauthorized API request rejected
    const unauth = await fetch(`${base}/api/bootstrap`);
    assert.equal(unauth.status, 401);

    // Bootstrap succeeds with built-in modules & Studio Frontend UI Pack
    const bootRes = await fetch(`${base}/api/bootstrap`, { headers });
    assert.equal(bootRes.status, 200);
    const boot = (await bootRes.json()) as { manifest: { appName: string; modules: unknown[]; nodes: unknown[] } };
    assert.equal(boot.manifest.appName, "Babel");
    assert.ok(boot.manifest.modules.length >= 3);
    assert.ok(boot.manifest.nodes.length >= 1);

    // Living Library FTS5 search finds seeded Spotlight Surface Card
    const libRes = await fetch(`${base}/api/library?q=spotlight`, { headers });
    const libData = (await libRes.json()) as { items: Array<{ id: string; title: string }> };
    assert.ok(libData.items.some((i) => i.id === "studio-spotlight-card"));

    // BYOK provider key stored encrypted (not leaked in public list)
    const provRes = await fetch(`${base}/api/providers`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "My OpenAI",
        kind: "openai",
        apiKey: "sk-proj-secret1234567890"
      })
    });
    assert.equal(provRes.status, 201);
    const provData = (await provRes.json()) as { provider: { hasApiKey: boolean; apiKey?: string } };
    assert.equal(provData.provider.hasApiKey, true);
    assert.equal("apiKey" in provData.provider, false);

    // Playbook creation & retrieval
    const pbRes = await fetch(`${base}/api/playbooks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Always use Geist font",
        rule: "Never use monospace font in UI chrome."
      })
    });
    assert.equal(pbRes.status, 201);

    // Automation creation
    const autoRes = await fetch(`${base}/api/automations`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Daily CVE Check",
        triggerKind: "cron",
        triggerConfig: { expression: "0 9 * * *" },
        prompt: "Check CISA KEV for new Node CVEs",
        modelId: "openai/gpt-5"
      })
    });
    assert.equal(autoRes.status, 201);

    // End-to-end Babel Nodes pairing + remote task spawn over loopback WebSocket
    const remoteNode = createBabelNodeServer({
      name: "Loopback Lab Node",
      bindHost: "127.0.0.1",
      port: 0,
      authToken: "bn_e2e_test_token",
      allowedWorkspaces: [tmp]
    });
    const nodePort = await remoteNode.listen();
    try {
      const regRes = await fetch(`${base}/api/nodes`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Loopback Lab Node",
          endpoint: `ws://127.0.0.1:${nodePort}`,
          transport: "ws",
          authToken: "bn_e2e_test_token",
          defaultWorkspace: tmp
        })
      });
      assert.equal(regRes.status, 201);
      const regData = (await regRes.json()) as { node: { id: string } };

      const connRes = await fetch(`${base}/api/nodes/${regData.node.id}/connect`, { method: "POST", headers });
      assert.equal(connRes.status, 200);
      const connData = (await connRes.json()) as { node: { status: string; telemetry?: { hostname?: string } } };
      assert.equal(connData.node.status, "online");
      assert.ok(connData.node.telemetry?.hostname);

      const spawnRes = await fetch(`${base}/api/nodes/${regData.node.id}/spawn`, {
        method: "POST",
        headers,
        body: JSON.stringify({ command: "echo babel-mesh-e2e-ok", workspaceDir: tmp })
      });
      assert.equal(spawnRes.status, 200);
      const spawnData = (await spawnRes.json()) as { ok: boolean; output: string };
      assert.equal(spawnData.ok, true);
      assert.match(spawnData.output, /babel-mesh-e2e-ok/);
    } finally {
      await remoteNode.close();
    }
  } finally {
    await daemon.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
