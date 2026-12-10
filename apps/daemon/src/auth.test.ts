import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { DAEMON_TOKEN_FILE, loadDaemonConfig, loadOrCreateDaemonToken } from "../dist/config.js";
import { createBabelDaemon } from "../dist/index.js";

function daemonOptions(home: string) {
  return {
    port: 0,
    babelHomeDir: home,
    sqlitePath: path.join(home, "babel.sqlite"),
    vaultKeyPath: path.join(home, "vault.key"),
    userModulesDir: path.join(home, "modules"),
    defaultWorkspaceDir: home
  };
}

/** Runs `fn` with BABEL_TOKEN set to `value` (or removed when undefined) and restores it afterwards. */
async function withTokenEnv<T>(value: string | undefined, fn: () => T | Promise<T>): Promise<T> {
  const previous = process.env.BABEL_TOKEN;
  if (value === undefined) delete process.env.BABEL_TOKEN;
  else process.env.BABEL_TOKEN = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.BABEL_TOKEN;
    else process.env.BABEL_TOKEN = previous;
  }
}

function request(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string> }
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method: options.method ?? "GET", path: options.path, headers: options.headers },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

/** Resolves with the first frame when the upgrade is accepted, or with the HTTP status that refused it. */
function openSocket(url: string, headers?: Record<string, string>): Promise<{ accepted: boolean; status?: number; first?: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`WebSocket ${url} did not settle`));
    }, 10_000);
    ws.on("unexpected-response", (req, res) => {
      clearTimeout(timer);
      req.destroy();
      resolve({ accepted: false, status: res.statusCode });
    });
    ws.on("message", (raw) => {
      clearTimeout(timer);
      ws.close();
      resolve({ accepted: true, first: String(raw) });
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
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

test("loadOrCreateDaemonToken creates one private token and reuses it", () => {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "babel-token-")), "nested", "home");
  try {
    const first = loadOrCreateDaemonToken(home);
    assert.match(first, /^[0-9a-f]{64}$/);

    const tokenPath = path.join(home, DAEMON_TOKEN_FILE);
    assert.equal(fs.readFileSync(tokenPath, "utf8"), `${first}\n`);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);
    }

    assert.equal(loadOrCreateDaemonToken(home), first);
    assert.equal(fs.readFileSync(tokenPath, "utf8"), `${first}\n`, "an existing token is never rewritten");

    // A token placed by the operator is used verbatim.
    fs.writeFileSync(tokenPath, "operator-chosen-token\n");
    assert.equal(loadOrCreateDaemonToken(home), "operator-chosen-token");

    // An empty file left behind by an interrupted write is replaced by a fresh token.
    fs.writeFileSync(tokenPath, "  \n");
    const regenerated = loadOrCreateDaemonToken(home);
    assert.match(regenerated, /^[0-9a-f]{64}$/);
    assert.notEqual(regenerated, first);
    assert.equal(loadOrCreateDaemonToken(home), regenerated);
  } finally {
    fs.rmSync(path.resolve(home, "..", ".."), { recursive: true, force: true });
  }
});

test("loadDaemonConfig prefers an explicit token, then BABEL_TOKEN, then the persisted token", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "babel-token-order-"));
  try {
    const persisted = await withTokenEnv(undefined, () => loadDaemonConfig({ babelHomeDir: home }).authToken);
    assert.match(persisted, /^[0-9a-f]{64}$/);
    assert.equal(fs.readFileSync(path.join(home, DAEMON_TOKEN_FILE), "utf8").trim(), persisted);

    await withTokenEnv("token-from-env", () => {
      assert.equal(loadDaemonConfig({ babelHomeDir: home }).authToken, "token-from-env");
      assert.equal(loadDaemonConfig({ babelHomeDir: home, authToken: "explicit-token" }).authToken, "explicit-token");
      // An empty override is not a way to run without a token.
      assert.equal(loadDaemonConfig({ babelHomeDir: home, authToken: "" }).authToken, "token-from-env");
    });

    await withTokenEnv("   ", () => {
      assert.equal(loadDaemonConfig({ babelHomeDir: home, authToken: "" }).authToken, persisted);
    });
    assert.equal(
      fs.readFileSync(path.join(home, DAEMON_TOKEN_FILE), "utf8").trim(),
      persisted,
      "BABEL_TOKEN overrides the persisted token without replacing it"
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the daemon always requires its token and rejects opaque or foreign origins", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "babel-auth-"));
  const daemon = await withTokenEnv(undefined, () => createBabelDaemon(daemonOptions(home)));
  const port = await daemon.listen();
  const token = daemon.config.authToken;
  const bearer = { authorization: `Bearer ${token}` };

  try {
    assert.match(token, /^[0-9a-f]{64}$/, "a daemon started without a token generates one");
    assert.equal(fs.readFileSync(path.join(home, DAEMON_TOKEN_FILE), "utf8").trim(), token);

    // Token gate on /api and on the reserved /mcp prefix; /health stays public.
    assert.equal((await request(port, { path: "/health" })).status, 200);
    assert.equal((await request(port, { path: "/api/bootstrap" })).status, 401);
    assert.equal((await request(port, { path: "/api/bootstrap", headers: { authorization: "Bearer wrong" } })).status, 401);
    assert.equal((await request(port, { path: "/api/bootstrap", headers: { authorization: "Bearer " } })).status, 401);
    assert.equal((await request(port, { path: `/api/bootstrap?token=${token}` })).status, 401, "query tokens are WebSocket-only");
    assert.equal((await request(port, { path: "/api/sessions", headers: bearer })).status, 200);
    assert.equal((await request(port, { path: "/mcp" })).status, 401);
    assert.equal((await request(port, { method: "POST", path: "/mcp/messages" })).status, 401);
    // The MCP endpoint itself is served, over POST only; nothing else lives under its prefix.
    assert.equal((await request(port, { path: "/mcp", headers: bearer })).status, 405);
    assert.equal((await request(port, { path: "/mcp/messages", headers: bearer })).status, 404);

    const doctor = await request(port, { path: "/api/doctor", headers: bearer });
    assert.equal((JSON.parse(doctor.body) as { authEnabled: boolean }).authEnabled, true);

    // Origin policy: opaque ("null"), file:// and non-loopback origins are refused even with the token.
    for (const origin of ["null", "file://", "https://example.com", "http://127.0.0.1.example.com", ""]) {
      const res = await request(port, { path: "/api/sessions", headers: { ...bearer, origin } });
      assert.equal(res.status, 403, `origin ${JSON.stringify(origin)} must be rejected`);
      assert.equal(res.headers["access-control-allow-origin"], undefined);
    }
    assert.equal((await request(port, { path: "/health", headers: { origin: "null" } })).status, 403);

    const loopback = await request(port, { path: "/api/sessions", headers: { ...bearer, origin: "http://localhost:5173" } });
    assert.equal(loopback.status, 200);
    assert.equal(loopback.headers["access-control-allow-origin"], "http://localhost:5173");
    assert.equal(
      (await request(port, { path: "/api/sessions", headers: { origin: "http://127.0.0.1:5173" } })).status,
      401,
      "a loopback origin still needs the token"
    );

    // WebSocket upgrades follow the same rules and may carry the token as a query parameter.
    const wsBase = `ws://127.0.0.1:${port}/ws/events`;
    assert.deepEqual(await openSocket(wsBase), { accepted: false, status: 401 });
    assert.deepEqual(await openSocket(`${wsBase}?token=wrong`), { accepted: false, status: 401 });
    assert.deepEqual(await openSocket(`${wsBase}?token=${token}`, { origin: "null" }), { accepted: false, status: 401 });
    const viaQuery = await openSocket(`${wsBase}?token=${token}`);
    assert.equal(viaQuery.accepted, true);
    assert.match(viaQuery.first ?? "", /"sync\.init"/);
    const viaHeader = await openSocket(wsBase, { ...bearer, origin: "http://127.0.0.1:5173" });
    assert.equal(viaHeader.accepted, true);
  } finally {
    await daemon.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("the persisted token survives restarts and is published in the discovery file", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "babel-auth-restart-"));
  try {
    const first = await withTokenEnv(undefined, () => createBabelDaemon(daemonOptions(home)));
    const firstToken = first.config.authToken;
    await first.close();

    const port = await findFreePort();
    const second = await withTokenEnv(undefined, () => createBabelDaemon({ ...daemonOptions(home), port }));
    try {
      assert.equal(second.config.authToken, firstToken);
      await second.listen();
      const discovery = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8")) as {
        url: string;
        token: string;
        pid: number;
      };
      assert.equal(discovery.token, firstToken);
      assert.equal(discovery.url, `http://127.0.0.1:${port}`);
      assert.equal(discovery.pid, process.pid);
    } finally {
      await second.close();
    }
    assert.equal(fs.existsSync(path.join(home, "daemon.json")), false, "the discovery file is removed on shutdown");
    assert.equal(fs.readFileSync(path.join(home, DAEMON_TOKEN_FILE), "utf8").trim(), firstToken);

    const overridden = await withTokenEnv("token-from-env", () => createBabelDaemon(daemonOptions(home)));
    try {
      assert.equal(overridden.config.authToken, "token-from-env");
    } finally {
      await overridden.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
