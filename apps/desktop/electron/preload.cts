import { contextBridge, ipcRenderer } from "electron";

const bootConfig = (ipcRenderer.sendSync("app:bootstrap-config") as {
  serverUrl?: string;
  apiToken?: string;
} | null) ?? {
  serverUrl: `http://127.0.0.1:${process.env.PORT || "8780"}`,
  apiToken: process.env.BABEL_TOKEN || ""
};

contextBridge.exposeInMainWorld("babelDesktop", {
  isElectron: true,
  platform: process.platform,
  serverUrl: bootConfig.serverUrl || `http://127.0.0.1:${process.env.PORT || "8780"}`,
  apiToken: bootConfig.apiToken || "",
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke("workspace:pick-folder"),
  setTitleBarOverlay: (color: string, symbolColor: string): Promise<boolean> =>
    ipcRenderer.invoke("window:set-titlebar-overlay", { color, symbolColor }),
  getAppInfo: (): Promise<{
    platform: string;
    appVersion: string;
    serverUrl: string;
    isElectron: boolean;
  }> => ipcRenderer.invoke("app:info"),
  browserSetVisible: (
    visible: boolean,
    bounds?: { x: number; y: number; width: number; height: number }
  ): Promise<boolean> => ipcRenderer.invoke("browser:set-visible", visible, bounds),
  browserUpdateBounds: (bounds: { x: number; y: number; width: number; height: number }): Promise<boolean> =>
    ipcRenderer.invoke("browser:update-bounds", bounds),
  browserAction: (req: Record<string, unknown>): Promise<Record<string, unknown>> =>
    ipcRenderer.invoke("browser:action", req),
  browserToggleDevTools: (): Promise<boolean> => ipcRenderer.invoke("browser:devtools"),
  onBrowserState: (cb: (state: { url: string; title: string; loading: boolean }) => void) => {
    const handler = (_ev: unknown, state: { url: string; title: string; loading: boolean }) => cb(state);
    ipcRenderer.on("browser:state", handler);
    return () => ipcRenderer.removeListener("browser:state", handler);
  }
});
