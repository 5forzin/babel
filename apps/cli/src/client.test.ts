import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createBabelDaemon } from "@babel-harness/daemon";
import { connectBabelClient, readDiscoveryFile } from "../dist/client.js";

const ISOLATED_ENV = ["BABEL_HOME", "BABEL_TOKEN", "BABEL_DAEMON_URL", "SQLITE_PATH"];

/** Runs `fn` with a private Babel home and without daemon-related environment overrides. */
async function withIsolatedHome(fn: (home: string) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "babel-cli-client-"));
  const saved = new Map(ISOLATED_ENV.map((name) => [name, process.env[name]]));
  for (const name of ISOLATED_ENV) delete process.env[name];
  process.env.BABEL_HOME = home;
  try {
    await fn(home);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const addr = probe.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

test("the CLI pairs with the daemon published in daemon.json and authenticates with its token", async () => {
  await withIsolatedHome(async (home) => {
    const port = await findFreePort();
    const daemonUrl = `http://127.0.0.1:${port}`;
    const daemon = await createBabelDaemon({
      port,
      babelHomeDir: home,
      sqlitePath: path.join(home, "babel.sqlite"),
      vaultKeyPath: path.join(home, "vault.key"),
      userModulesDir: path.join(home, "modules"),
      defaultWorkspaceDir: home,
      staticDir: null
    });
    await daemon.listen();

    try {
      const token = daemon.config.authToken;
      assert.match(token, /^[0-9a-f]{64}$/, "the daemon runs with its persisted token");
      const discovery = readDiscoveryFile();
      assert.equal(discovery.info?.url, daemonUrl);
      assert.equal(discovery.info?.token, token);
      assert.equal((await fetch(`${daemonUrl}/api/sessions`)).status, 401, "the daemon refuses requests without the token");

      const paired = await connectBabelClient();
      try {
        assert.equal(paired.mode, "paired");
        assert.equal(paired.baseUrl, daemonUrl);
        assert.deepEqual(await paired.listSessions(), []);
      } finally {
        await paired.close();
      }

      // An explicit URL pairs only when the matching token is supplied.
      const explicit = await connectBabelClient({ url: daemonUrl, token });
      try {
        assert.equal(explicit.mode, "paired");
        assert.deepEqual(await explicit.listSessions(), []);
      } finally {
        await explicit.close();
      }
      await assert.rejects(() => connectBabelClient({ url: daemonUrl, token: "wrong-token" }), /Could not connect to Babel daemon/);
      await assert.rejects(() => connectBabelClient({ url: daemonUrl }), /Could not connect to Babel daemon/);
    } finally {
      await daemon.close();
    }
  });
});

test("standalone mode runs a private embedded daemon and leaves the shared token and discovery files alone", async () => {
  await withIsolatedHome(async (home) => {
    const client = await connectBabelClient({ standalone: true, workspaceDir: home });
    try {
      assert.equal(client.mode, "embedded");
      assert.match(client.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.deepEqual(await client.listSessions(), []);
      assert.equal((await fetch(`${client.baseUrl}/api/sessions`)).status, 401, "the embedded daemon also requires its token");
      assert.equal(fs.existsSync(path.join(home, "daemon.json")), false);
      assert.equal(fs.existsSync(path.join(home, "daemon.token")), false);
    } finally {
      await client.close();
    }
  });
});
