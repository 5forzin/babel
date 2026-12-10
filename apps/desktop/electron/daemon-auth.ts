import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DAEMON_TOKEN_FILE = "daemon.token";
const DAEMON_DISCOVERY_FILE = "daemon.json";

/** Directory that holds the daemon's token and discovery files: BABEL_HOME when set, else ~/.babel. */
export function resolveBabelHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.BABEL_HOME?.trim() || path.join(os.homedir(), ".babel");
}

function readTrimmed(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf8").trim();
  } catch {
    return "";
  }
}

function withoutTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/** The stable token stored in `<babelHome>/daemon.token`, or "" when none has been created yet. */
export function readPersistedDaemonToken(babelHome: string): string {
  return readTrimmed(path.join(babelHome, DAEMON_TOKEN_FILE));
}

/**
 * The token published in `<babelHome>/daemon.json` by the daemon serving `daemonUrl`, or "" when
 * the file is missing, malformed, or describes a daemon at another address.
 */
export function readDiscoveryToken(babelHome: string, daemonUrl: string): string {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(babelHome, DAEMON_DISCOVERY_FILE), "utf8")) as {
      url?: unknown;
      token?: unknown;
    };
    if (typeof info.url !== "string" || typeof info.token !== "string") return "";
    return withoutTrailingSlash(info.url) === withoutTrailingSlash(daemonUrl) ? info.token.trim() : "";
  } catch {
    return "";
  }
}

/**
 * The token a local client should present to the daemon at `daemonUrl`. The record published by
 * that daemon wins over the persisted token because the daemon may run with a BABEL_TOKEN override.
 */
export function readDaemonToken(babelHome: string, daemonUrl: string): string {
  return readDiscoveryToken(babelHome, daemonUrl) || readPersistedDaemonToken(babelHome);
}

/**
 * Returns the stable token from `<babelHome>/daemon.token`, creating it with mode 0o600 on first
 * use. The daemon reads and creates the same file (loadOrCreateDaemonToken in
 * apps/daemon/src/config.ts), so the file name and format must stay identical in both places.
 */
export function loadOrCreateDaemonToken(babelHome: string): string {
  const tokenPath = path.join(babelHome, DAEMON_TOKEN_FILE);
  const existing = readTrimmed(tokenPath);
  if (existing) return existing;

  fs.mkdirSync(babelHome, { recursive: true });
  const token = crypto.randomBytes(32).toString("hex");
  try {
    fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o600, flag: "wx" });
    return token;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }

  // Another process created the file first, or an empty file was left behind.
  const concurrent = readTrimmed(tokenPath);
  if (concurrent) return concurrent;
  fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  return token;
}
