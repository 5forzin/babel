import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createServer } from "vite";
import {
  loadOrCreateDaemonToken,
  readDaemonToken,
  readDiscoveryToken,
  readPersistedDaemonToken,
  resolveBabelHome
} from "../../electron/daemon-auth.ts";
import { daemonAuthProxy, shouldAttachDaemonToken } from "../../vite.daemon-proxy.ts";

function makeHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "babel-desktop-auth-"));
}

function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function writeDiscovery(home: string, url: string, token: string): void {
  fs.writeFileSync(path.join(home, "daemon.json"), JSON.stringify({ pid: process.pid, url, token }));
}

test("resolveBabelHome honours BABEL_HOME and defaults to ~/.babel", () => {
  assert.equal(resolveBabelHome({ BABEL_HOME: "  /srv/babel-home  " }), "/srv/babel-home");
  assert.equal(resolveBabelHome({}), path.join(os.homedir(), ".babel"));
  assert.equal(resolveBabelHome({ BABEL_HOME: "   " }), path.join(os.homedir(), ".babel"));
});

test("loadOrCreateDaemonToken creates the shared token file once and reuses it", () => {
  const root = makeHome();
  const home = path.join(root, "nested", "home");
  try {
    assert.equal(readPersistedDaemonToken(home), "");

    const token = loadOrCreateDaemonToken(home);
    assert.match(token, /^[0-9a-f]{64}$/);
    const tokenPath = path.join(home, "daemon.token");
    assert.equal(fs.readFileSync(tokenPath, "utf8"), `${token}\n`, "same format the daemon writes");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);
    }

    assert.equal(loadOrCreateDaemonToken(home), token);
    assert.equal(readPersistedDaemonToken(home), token);

    fs.writeFileSync(tokenPath, "token-written-by-the-daemon\n");
    assert.equal(loadOrCreateDaemonToken(home), "token-written-by-the-daemon");

    fs.writeFileSync(tokenPath, "");
    const regenerated = loadOrCreateDaemonToken(home);
    assert.match(regenerated, /^[0-9a-f]{64}$/);
    assert.equal(readPersistedDaemonToken(home), regenerated);
  } finally {
    removeDir(root);
  }
});

test("readDaemonToken prefers the token published by the daemon at the requested address", () => {
  const home = makeHome();
  const daemonUrl = "http://127.0.0.1:8780";
  try {
    assert.equal(readDiscoveryToken(home, daemonUrl), "");
    assert.equal(readDaemonToken(home, daemonUrl), "");

    fs.writeFileSync(path.join(home, "daemon.token"), "persisted-token\n");
    assert.equal(readDaemonToken(home, daemonUrl), "persisted-token");

    writeDiscovery(home, "http://127.0.0.1:8780/", "published-token");
    assert.equal(readDiscoveryToken(home, daemonUrl), "published-token");
    assert.equal(readDaemonToken(home, daemonUrl), "published-token");

    // A discovery file written by a daemon at another address says nothing about this one.
    writeDiscovery(home, "http://127.0.0.1:9100", "other-daemon-token");
    assert.equal(readDiscoveryToken(home, daemonUrl), "");
    assert.equal(readDaemonToken(home, daemonUrl), "persisted-token");

    writeDiscovery(home, daemonUrl, "");
    assert.equal(readDaemonToken(home, daemonUrl), "persisted-token", "an empty published token is ignored");

    fs.writeFileSync(path.join(home, "daemon.json"), "{ not json");
    assert.equal(readDiscoveryToken(home, daemonUrl), "");
    fs.writeFileSync(path.join(home, "daemon.json"), JSON.stringify({ url: daemonUrl, token: 42 }));
    assert.equal(readDiscoveryToken(home, daemonUrl), "");
  } finally {
    removeDir(home);
  }
});

test("shouldAttachDaemonToken only accepts requests issued by the dev server's own pages", () => {
  const host = "127.0.0.1:5173";

  // Same-origin page traffic and non-browser clients.
  assert.equal(shouldAttachDaemonToken({ host }), true);
  assert.equal(shouldAttachDaemonToken({ host, "sec-fetch-site": "same-origin" }), true);
  assert.equal(shouldAttachDaemonToken({ host, "sec-fetch-site": "none" }), true);
  assert.equal(shouldAttachDaemonToken({ host, origin: "http://127.0.0.1:5173", "sec-fetch-site": "same-origin" }), true);
  assert.equal(shouldAttachDaemonToken({ host: "LOCALHOST:5173", origin: "http://localhost:5173" }), true);

  // A request that authenticates itself is never rewritten.
  assert.equal(shouldAttachDaemonToken({ host, authorization: "Bearer supplied-by-the-client" }), false);

  // Pages from any other origin, including another port on the same machine.
  assert.equal(shouldAttachDaemonToken({ host, origin: "https://example.com" }), false);
  assert.equal(shouldAttachDaemonToken({ host, origin: "http://127.0.0.1:3000" }), false);
  assert.equal(shouldAttachDaemonToken({ host, origin: "http://localhost:5173" }), false);
  assert.equal(shouldAttachDaemonToken({ host, origin: "null" }), false);
  assert.equal(shouldAttachDaemonToken({ host, origin: "" }), false);
  assert.equal(shouldAttachDaemonToken({ host, "sec-fetch-site": "cross-site" }), false);
  assert.equal(shouldAttachDaemonToken({ host, "sec-fetch-site": "same-site" }), false);
  assert.equal(shouldAttachDaemonToken({ origin: "http://127.0.0.1:5173" }), false, "an origin cannot be checked without a host");
});

interface SeenRequest {
  kind: "http" | "ws";
  url: string;
  headers: http.IncomingHttpHeaders;
}

/** Stand-in daemon that records what the proxy forwards and accepts WebSocket upgrades. */
async function startUpstream() {
  const seen: SeenRequest[] = [];
  const sockets = new Set<Duplex>();
  const server = http.createServer((req, res) => {
    seen.push({ kind: "http", url: req.url ?? "", headers: req.headers });
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  server.on("upgrade", (req, socket) => {
    seen.push({ kind: "ws", url: req.url ?? "", headers: req.headers });
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    const accept = crypto
      .createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n")
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    last: (): SeenRequest => seen[seen.length - 1],
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
}

function httpGet(port: number, requestPath: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: requestPath, headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end();
  });
}

function wsUpgrade(port: number, requestPath: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: requestPath,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": crypto.randomBytes(16).toString("base64"),
        ...headers
      }
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

test("the dev proxy authenticates /api and /ws traffic with the token read on each request", async () => {
  const home = makeHome();
  const root = makeHome();
  const upstream = await startUpstream();
  const configure = daemonAuthProxy(upstream.url, () => home);
  const vite = await createServer({
    configFile: false,
    root,
    cacheDir: path.join(root, ".vite"),
    publicDir: false,
    logLevel: "silent",
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    server: {
      host: "127.0.0.1",
      port: 0,
      hmr: false,
      watch: null,
      proxy: {
        "/api": { target: upstream.url, configure },
        "/health": upstream.url,
        "/ws": { target: upstream.url.replace(/^http/, "ws"), ws: true, configure }
      }
    }
  });

  try {
    await vite.listen();
    const port = (vite.httpServer?.address() as AddressInfo).port;
    const ownOrigin = `http://127.0.0.1:${port}`;

    // No token exists yet: the request is forwarded without credentials.
    assert.equal(await httpGet(port, "/api/sessions"), 200);
    assert.equal(upstream.last().url, "/api/sessions");
    assert.equal(upstream.last().headers.authorization, undefined);

    // The persisted token is picked up without restarting the dev server.
    fs.writeFileSync(path.join(home, "daemon.token"), "persisted-token\n");
    await httpGet(port, "/api/sessions");
    assert.equal(upstream.last().headers.authorization, "Bearer persisted-token");
    await httpGet(port, "/api/sessions", { origin: ownOrigin, "sec-fetch-site": "same-origin" });
    assert.equal(upstream.last().headers.authorization, "Bearer persisted-token");

    // A daemon that publishes another token (BABEL_TOKEN override) takes precedence.
    writeDiscovery(home, upstream.url, "published-token");
    await httpGet(port, "/api/sessions");
    assert.equal(upstream.last().headers.authorization, "Bearer published-token");

    // Credentials supplied by the client are forwarded untouched.
    await httpGet(port, "/api/sessions", { authorization: "Bearer supplied-by-the-client" });
    assert.equal(upstream.last().headers.authorization, "Bearer supplied-by-the-client");

    // Pages from other origins get no credentials through the proxy.
    await httpGet(port, "/api/sessions", { origin: "https://example.com", "sec-fetch-site": "cross-site" });
    assert.equal(upstream.last().headers.authorization, undefined);
    await httpGet(port, "/api/sessions", { origin: "null" });
    assert.equal(upstream.last().headers.authorization, undefined);

    // /health needs no token and is forwarded as is.
    await httpGet(port, "/health");
    assert.equal(upstream.last().url, "/health");
    assert.equal(upstream.last().headers.authorization, undefined);

    // WebSocket upgrades follow the same rules.
    assert.equal(await wsUpgrade(port, "/ws/events", { origin: ownOrigin }), 101);
    assert.deepEqual([upstream.last().kind, upstream.last().url], ["ws", "/ws/events"]);
    assert.equal(upstream.last().headers.authorization, "Bearer published-token");
    assert.equal(await wsUpgrade(port, "/ws/events", { origin: "https://example.com" }), 101);
    assert.equal(upstream.last().headers.authorization, undefined);
    assert.equal(upstream.seen.filter((r) => r.kind === "ws").length, 2);
  } finally {
    await vite.close();
    await upstream.close();
    removeDir(home);
    removeDir(root);
  }
});
