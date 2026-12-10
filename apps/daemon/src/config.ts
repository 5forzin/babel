import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PermissionMode } from "@babel-harness/contracts";

const PERMISSION_MODES: readonly PermissionMode[] = ["review", "ask", "auto", "full"];

/** Environment variable that sets `DaemonConfig.mcpMaxPermissionMode`. */
export const MCP_MAX_PERMISSION_MODE_ENV = "BABEL_MCP_MAX_PERMISSION_MODE";

export interface DaemonConfig {
  port: number;
  bindHost: string;
  babelHomeDir: string;
  sqlitePath: string;
  vaultKeyPath: string;
  userModulesDir: string;
  defaultWorkspaceDir: string;
  staticDir: string | null;
  authToken: string;
  appVersion: string;
  embedded?: boolean;
  trustWorkspaceModules?: boolean;
  /**
   * Highest permission mode with which a client of the MCP endpoint can run a session or a swarm.
   * A request for a higher mode is lowered to it. Defaults to "auto".
   */
  mcpMaxPermissionMode: PermissionMode;
}

/**
 * Reads the permission ceiling of the MCP endpoint from the environment. A value that is not a
 * permission mode is an error rather than a fallback to the default: a misspelled restriction must
 * not leave the endpoint more permissive than the operator intended.
 */
function readMcpMaxPermissionMode(): PermissionMode {
  const raw = process.env[MCP_MAX_PERMISSION_MODE_ENV]?.trim().toLowerCase();
  if (!raw) return "auto";
  const mode = PERMISSION_MODES.find((candidate) => candidate === raw);
  if (!mode) {
    throw new Error(
      `Invalid ${MCP_MAX_PERMISSION_MODE_ENV} "${raw}": expected one of ${PERMISSION_MODES.join(", ")}.`
    );
  }
  return mode;
}

export const DAEMON_TOKEN_FILE = "daemon.token";

function readTokenFile(tokenPath: string): string {
  try {
    return fs.readFileSync(tokenPath, "utf8").trim();
  } catch {
    return "";
  }
}

/**
 * Returns the stable daemon token stored in `<babelHomeDir>/daemon.token`, creating it with a
 * random value on first use. The file is created with mode 0o600 and is never rewritten while it
 * holds a token, so Desktop, the CLI and the Vite dev proxy can share one credential across restarts.
 */
export function loadOrCreateDaemonToken(babelHomeDir: string): string {
  const tokenPath = path.join(babelHomeDir, DAEMON_TOKEN_FILE);
  const existing = readTokenFile(tokenPath);
  if (existing) return existing;

  fs.mkdirSync(babelHomeDir, { recursive: true });
  const token = crypto.randomBytes(32).toString("hex");
  try {
    fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o600, flag: "wx" });
    return token;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }

  // Another process created the file first, or an empty file was left behind.
  const concurrent = readTokenFile(tokenPath);
  if (concurrent) return concurrent;
  fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  return token;
}

export function loadDaemonConfig(overrides?: Partial<DaemonConfig>): DaemonConfig {
  const home = process.env.BABEL_HOME?.trim() || path.join(os.homedir(), ".babel");
  const babelHomeDir = overrides?.babelHomeDir ?? home;
  // The daemon never runs without a token: an explicit override wins, then BABEL_TOKEN, then the
  // persisted token (created on first use).
  const authToken =
    overrides?.authToken?.trim() || process.env.BABEL_TOKEN?.trim() || loadOrCreateDaemonToken(babelHomeDir);
  return {
    port: overrides?.port ?? Number(process.env.PORT || 8780),
    bindHost: overrides?.bindHost ?? (process.env.BIND_HOST?.trim() || "127.0.0.1"),
    babelHomeDir,
    sqlitePath: overrides?.sqlitePath ?? (process.env.SQLITE_PATH?.trim() || path.join(home, "babel.sqlite")),
    vaultKeyPath: overrides?.vaultKeyPath ?? path.join(home, "vault.key"),
    userModulesDir: overrides?.userModulesDir ?? path.join(home, "modules"),
    defaultWorkspaceDir: overrides?.defaultWorkspaceDir ?? (process.env.BABEL_WORKSPACE?.trim() || process.cwd()),
    staticDir: overrides?.staticDir !== undefined ? overrides.staticDir : (process.env.STATIC_DIR?.trim() || null),
    authToken,
    appVersion: overrides?.appVersion ?? "0.1.0",
    embedded: overrides?.embedded ?? false,
    trustWorkspaceModules: overrides?.trustWorkspaceModules ?? process.env.BABEL_TRUST_WORKSPACE === "1",
    mcpMaxPermissionMode: overrides?.mcpMaxPermissionMode ?? readMcpMaxPermissionMode()
  };
}
