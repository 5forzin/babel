import os from "node:os";
import path from "node:path";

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
}

export function loadDaemonConfig(overrides?: Partial<DaemonConfig>): DaemonConfig {
  const home = process.env.BABEL_HOME?.trim() || path.join(os.homedir(), ".babel");
  return {
    port: overrides?.port ?? Number(process.env.PORT || 8780),
    bindHost: overrides?.bindHost ?? (process.env.BIND_HOST?.trim() || "127.0.0.1"),
    babelHomeDir: overrides?.babelHomeDir ?? home,
    sqlitePath: overrides?.sqlitePath ?? (process.env.SQLITE_PATH?.trim() || path.join(home, "babel.sqlite")),
    vaultKeyPath: overrides?.vaultKeyPath ?? path.join(home, "vault.key"),
    userModulesDir: overrides?.userModulesDir ?? path.join(home, "modules"),
    defaultWorkspaceDir: overrides?.defaultWorkspaceDir ?? (process.env.BABEL_WORKSPACE?.trim() || process.cwd()),
    staticDir: overrides?.staticDir !== undefined ? overrides.staticDir : (process.env.STATIC_DIR?.trim() || null),
    authToken: overrides?.authToken ?? (process.env.BABEL_TOKEN?.trim() || ""),
    appVersion: overrides?.appVersion ?? "0.1.0"
  };
}
