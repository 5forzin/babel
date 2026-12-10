import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserActionRequest } from "@babel-harness/contracts";
import { app, BrowserWindow, dialog, ipcMain, session, shell } from "electron";
import { EmbeddedBrowserManager } from "./browser-manager.js";
import { loadOrCreateDaemonToken, readDiscoveryToken, resolveBabelHome } from "./daemon-auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_PORT = Number(process.env.PORT || 8780);
const DAEMON_URL = `http://127.0.0.1:${DAEMON_PORT}`;
const DEV_RENDERER_URL = process.env.VITE_DEV_SERVER_URL || "";
const BABEL_HOME = resolveBabelHome();
const DAEMON_STARTUP_POLLS = 40;
const DAEMON_STARTUP_POLL_MS = 200;
const DAEMON_SPAWN_ATTEMPT_LIMIT = 3;
const DAEMON_RETRY_MIN_DELAY_MS = 1_000;
const DAEMON_RETRY_MAX_DELAY_MS = 10_000;

// Static page shown while no daemon answers. It is a data: URL, not a file, so the renderer is
// only ever served from an http origin the daemon accepts.
const DAEMON_WAITING_PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(
  [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
    "<title>Babel</title>",
    "<style>html,body{height:100%;margin:0}body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;background:#0D0E11;color:#A2A5AA;font:14px/1.5 system-ui,sans-serif;text-align:center;-webkit-app-region:drag}h1{margin:0;font-size:16px;font-weight:600;color:#E6E7E9}p{margin:0;max-width:420px}</style>",
    "</head><body>",
    "<h1>Waiting for the Babel daemon</h1>",
    `<p>No daemon is answering at ${DAEMON_URL} yet. This window connects automatically as soon as it responds.</p>`,
    "</body></html>"
  ].join("")
)}`;

function resolveLaunchToken(): string {
  const fromEnv = process.env.BABEL_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    return loadOrCreateDaemonToken(BABEL_HOME);
  } catch {
    // The Babel home directory is not writable: use a token that lasts for this launch only.
    return crypto.randomBytes(32).toString("hex");
  }
}

let LAUNCH_API_TOKEN = resolveLaunchToken();
process.env.BABEL_TOKEN = LAUNCH_API_TOKEN;

let mainWindow: BrowserWindow | null = null;
let embeddedDaemon: ChildProcess | null = null;
let browserManager: EmbeddedBrowserManager | null = null;
let daemonSpawnAttempts = 0;
let quitting = false;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function killProcessTree(child: ChildProcess | null): void {
  if (!child || !child.pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    // ignore cleanup errors
  }
}

async function isDaemonHealthy(): Promise<boolean> {
  try {
    const res = await fetch(`${DAEMON_URL}/health`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

/** A daemon that is already running keeps its own token: it may have been started with a BABEL_TOKEN override. */
function adoptRunningDaemonToken(): void {
  const published = readDiscoveryToken(BABEL_HOME, DAEMON_URL);
  if (!published) return;
  LAUNCH_API_TOKEN = published;
  process.env.BABEL_TOKEN = published;
}

/** Starts the bundled daemon as a child process. Returns false when no daemon build is available. */
function spawnEmbeddedDaemon(): boolean {
  const packagedDaemon = path.join(process.resourcesPath, "babel-daemon.mjs");
  const packagedRenderer = path.join(process.resourcesPath, "renderer");
  const repoRoot = path.resolve(__dirname, "..", "..", "..");
  const devDaemon = path.join(repoRoot, "apps", "daemon", "dist", "index.js");
  const devRenderer = path.resolve(__dirname, "..", "dist");

  const usePackaged = app.isPackaged && fs.existsSync(packagedDaemon);
  const daemonEntry = usePackaged ? packagedDaemon : devDaemon;
  const rendererDist = usePackaged ? packagedRenderer : devRenderer;
  if (!fs.existsSync(daemonEntry)) return false;

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    BIND_HOST: "127.0.0.1",
    PORT: String(DAEMON_PORT),
    BABEL_TOKEN: LAUNCH_API_TOKEN,
    ...(fs.existsSync(rendererDist) ? { STATIC_DIR: rendererDist } : {})
  };
  delete childEnv.NODE_OPTIONS;

  let runtimeBin: string;
  if (usePackaged) {
    // Reuse Electron's built-in Node 24 runtime (with native node:sqlite) for zero external dependencies
    runtimeBin = process.execPath;
    childEnv.ELECTRON_RUN_AS_NODE = "1";
  } else {
    delete childEnv.ELECTRON_RUN_AS_NODE;
    runtimeBin = process.platform === "win32" ? "node.exe" : "node";
  }

  const child = spawn(runtimeBin, [daemonEntry], {
    cwd: usePackaged ? app.getPath("home") : repoRoot,
    env: childEnv,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout?.resume();
  child.stderr?.resume();
  const release = (): void => {
    if (embeddedDaemon === child) embeddedDaemon = null;
  };
  child.once("exit", release);
  child.once("error", release);
  embeddedDaemon = child;
  return true;
}

/**
 * Resolves true once a daemon answers at DAEMON_URL. Starts the bundled daemon when none is
 * running, never more than one at a time, and gives up starting it after
 * DAEMON_SPAWN_ATTEMPT_LIMIT consecutive failures.
 */
async function ensureDaemonRunning(): Promise<boolean> {
  if (await isDaemonHealthy()) {
    adoptRunningDaemonToken();
    daemonSpawnAttempts = 0;
    return true;
  }
  if (quitting) return false;

  if (!embeddedDaemon) {
    if (daemonSpawnAttempts >= DAEMON_SPAWN_ATTEMPT_LIMIT) return false;
    daemonSpawnAttempts += 1;
    if (!spawnEmbeddedDaemon()) return false;
  }

  for (let i = 0; i < DAEMON_STARTUP_POLLS; i += 1) {
    if (await isDaemonHealthy()) {
      daemonSpawnAttempts = 0;
      return true;
    }
    if (!embeddedDaemon) return false;
    await delay(DAEMON_STARTUP_POLL_MS);
  }
  return false;
}

/**
 * Loads the renderer from the dev server, or from the daemon once it answers. While the daemon is
 * unreachable the window shows a waiting page and the daemon URL is retried with a growing delay.
 */
async function loadRenderer(win: BrowserWindow, daemonReady: boolean): Promise<void> {
  if (DEV_RENDERER_URL) {
    await win.loadURL(DEV_RENDERER_URL);
    return;
  }

  let ready = daemonReady;
  let waitingPageShown = false;
  for (let delayMs = DAEMON_RETRY_MIN_DELAY_MS; ; delayMs = Math.min(delayMs * 2, DAEMON_RETRY_MAX_DELAY_MS)) {
    if (win.isDestroyed()) return;
    if (ready) {
      try {
        await win.loadURL(`${DAEMON_URL}/`);
        return;
      } catch {
        // loadURL also rejects when a later navigation replaced the page. Only a daemon that
        // stopped answering is a reason to load it again.
        if (win.isDestroyed() || (await isDaemonHealthy())) return;
        waitingPageShown = false;
      }
    }
    if (win.isDestroyed()) return;
    if (!waitingPageShown) {
      waitingPageShown = true;
      await win.loadURL(DAEMON_WAITING_PAGE).catch(() => {});
    }
    await delay(delayMs);
    ready = await ensureDaemonRunning();
  }
}

async function createWindow(): Promise<void> {
  const daemonReady = await ensureDaemonRunning();

  const isWin = process.platform === "win32";
  const isMac = process.platform === "darwin";

  const iconCandidates = [
    path.join(process.resourcesPath, "icon.ico"),
    path.resolve(__dirname, "..", "build", "icon.ico"),
    path.resolve(__dirname, "..", "build", "icon.png")
  ];
  const windowIcon = iconCandidates.find((p) => fs.existsSync(p));

  mainWindow = new BrowserWindow({
    width: 1460,
    height: 920,
    minWidth: 1040,
    minHeight: 680,
    backgroundColor: "#0D0E11",
    show: false,
    title: "Babel",
    ...(windowIcon ? { icon: windowIcon } : {}),
    ...(isWin
      ? {
          titleBarStyle: "hidden" as const,
          titleBarOverlay: { color: "#0D0E11", symbolColor: "#A2A5AA", height: 38 }
        }
      : isMac
        ? {
            titleBarStyle: "hidden" as const,
            trafficLightPosition: { x: 16, y: 15 }
          }
        : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });

  browserManager = new EmbeddedBrowserManager(mainWindow, (state) => {
    mainWindow?.webContents.send("browser:state", state);
  });

  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
    mainWindow?.focus();
  });
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
      mainWindow.focus();
    }
  }, 1500);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });

  const allowedNavOrigins = new Set<string>([new URL(DAEMON_URL).origin]);
  if (DEV_RENDERER_URL) {
    try {
      allowedNavOrigins.add(new URL(DEV_RENDERER_URL).origin);
    } catch {
      // ignore
    }
  }
  mainWindow.webContents.on("will-navigate", (event, url) => {
    let origin = "";
    try {
      origin = new URL(url).origin;
    } catch {
      origin = "";
    }
    if (!allowedNavOrigins.has(origin)) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    }
  });

  // Registered before the renderer loads: the load may keep retrying until the window is closed.
  mainWindow.on("closed", () => {
    browserManager?.destroy();
    browserManager = null;
    mainWindow = null;
  });

  await loadRenderer(mainWindow, daemonReady);
}

ipcMain.on("app:bootstrap-config", (ev) => {
  ev.returnValue = {
    serverUrl: DAEMON_URL,
    apiToken: LAUNCH_API_TOKEN
  };
});

ipcMain.handle("workspace:pick-folder", async () => {
  if (!mainWindow) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Select workspace directory",
    properties: ["openDirectory"]
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle("window:set-titlebar-overlay", (_ev, opts: { color: string; symbolColor: string }) => {
  if (process.platform === "win32" && mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.setTitleBarOverlay({
        color: opts.color,
        symbolColor: opts.symbolColor,
        height: 38
      });
    } catch {
      /* ignore */
    }
  }
  return true;
});

ipcMain.handle("app:info", () => ({
  platform: process.platform,
  appVersion: app.getVersion(),
  serverUrl: DAEMON_URL,
  isElectron: true
}));

ipcMain.handle("browser:set-visible", (_ev, visible: boolean, bounds?: { x: number; y: number; width: number; height: number }) => {
  browserManager?.setVisible(visible, bounds);
  return true;
});

ipcMain.handle("browser:update-bounds", (_ev, bounds: { x: number; y: number; width: number; height: number }) => {
  browserManager?.updateBounds(bounds);
  return true;
});

ipcMain.handle("browser:action", async (_ev, req: BrowserActionRequest) => {
  if (!browserManager) return { ok: false, error: "Browser manager not initialized." };
  return browserManager.execute(req);
});

ipcMain.handle("browser:devtools", () => {
  browserManager?.toggleDevTools();
  return true;
});

app.whenReady().then(() => {
  // Allow microphone capture for the local Babel renderer origin (dictation and Live Voice)
  const trustedAudioOrigins = new Set<string>([new URL(DAEMON_URL).origin]);
  if (DEV_RENDERER_URL) {
    try {
      trustedAudioOrigins.add(new URL(DEV_RENDERER_URL).origin);
    } catch {
      /* ignore invalid dev URL */
    }
  }
  const isTrustedAppOrigin = (originUrl: string | undefined): boolean => {
    if (!originUrl) return false;
    try {
      return trustedAudioOrigins.has(new URL(originUrl).origin);
    } catch {
      return false;
    }
  };
  const trustedPermissions = new Set<string>(["media", "clipboard-read", "clipboard-sanitized-write", "fullscreen"]);
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const reqUrl = details?.requestingUrl || webContents.getURL();
    if (!trustedPermissions.has(permission) || !isTrustedAppOrigin(reqUrl)) {
      callback(false);
      return;
    }
    if (permission === "media" && details && "mediaTypes" in details && Array.isArray(details.mediaTypes)) {
      callback(details.mediaTypes.every((t) => t === "audio"));
      return;
    }
    callback(true);
  });
  session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    const origin = requestingOrigin || webContents?.getURL();
    return trustedPermissions.has(permission) && isTrustedAppOrigin(origin);
  });

  void createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

app.on("before-quit", () => {
  quitting = true;
  browserManager?.destroy();
  killProcessTree(embeddedDaemon);
  embeddedDaemon = null;
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
