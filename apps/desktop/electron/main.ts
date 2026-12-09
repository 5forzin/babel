import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserActionRequest } from "@babel-harness/contracts";
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { EmbeddedBrowserManager } from "./browser-manager.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_PORT = Number(process.env.PORT || 8780);
const DAEMON_URL = `http://127.0.0.1:${DAEMON_PORT}`;
const DEV_RENDERER_URL = process.env.VITE_DEV_SERVER_URL || "";
let LAUNCH_API_TOKEN = process.env.BABEL_TOKEN?.trim() || crypto.randomBytes(32).toString("hex");
process.env.BABEL_TOKEN = LAUNCH_API_TOKEN;

let mainWindow: BrowserWindow | null = null;
let embeddedDaemon: ChildProcess | null = null;
let browserManager: EmbeddedBrowserManager | null = null;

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

async function ensureDaemonRunning(): Promise<void> {
  if (await isDaemonHealthy()) {
    try {
      const discPath = path.join(app.getPath("home"), ".babel", "daemon.json");
      if (fs.existsSync(discPath)) {
        const info = JSON.parse(fs.readFileSync(discPath, "utf8")) as { url?: string; token?: string };
        if (info.url === DAEMON_URL && typeof info.token === "string") {
          LAUNCH_API_TOKEN = info.token;
          process.env.BABEL_TOKEN = info.token;
        }
      }
    } catch {
      /* ignore */
    }
    return;
  }

  const packagedDaemon = path.join(process.resourcesPath, "babel-daemon.mjs");
  const packagedRenderer = path.join(process.resourcesPath, "renderer");
  const repoRoot = path.resolve(__dirname, "..", "..", "..");
  const devDaemon = path.join(repoRoot, "apps", "daemon", "dist", "index.js");
  const devRenderer = path.resolve(__dirname, "..", "dist");

  const usePackaged = app.isPackaged && fs.existsSync(packagedDaemon);
  const daemonEntry = usePackaged ? packagedDaemon : devDaemon;
  const rendererDist = usePackaged ? packagedRenderer : devRenderer;
  if (!fs.existsSync(daemonEntry)) return;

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

  embeddedDaemon = spawn(runtimeBin, [daemonEntry], {
    cwd: usePackaged ? app.getPath("home") : repoRoot,
    env: childEnv,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  embeddedDaemon.stdout?.resume();
  embeddedDaemon.stderr?.resume();

  for (let i = 0; i < 40; i += 1) {
    if (await isDaemonHealthy()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function createWindow(): Promise<void> {
  await ensureDaemonRunning();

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

  const allowedNavOrigins = new Set<string>([new URL(DAEMON_URL).origin, "http://127.0.0.1:5173"]);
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

  if (DEV_RENDERER_URL) {
    await mainWindow.loadURL(DEV_RENDERER_URL);
  } else if (await isDaemonHealthy()) {
    await mainWindow.loadURL(`${DAEMON_URL}/`);
  } else {
    const rendererIndex = path.resolve(__dirname, "..", "dist", "index.html");
    if (fs.existsSync(rendererIndex)) {
      await mainWindow.loadFile(rendererIndex);
    } else {
      await mainWindow.loadURL("http://127.0.0.1:5173");
    }
  }

  mainWindow.on("closed", () => {
    browserManager?.destroy();
    browserManager = null;
    mainWindow = null;
  });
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
  void createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

app.on("before-quit", () => {
  browserManager?.destroy();
  killProcessTree(embeddedDaemon);
  embeddedDaemon = null;
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
