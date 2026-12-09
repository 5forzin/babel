/// <reference types="vite/client" />

interface BabelDesktopBridge {
  isElectron: boolean;
  platform: string;
  serverUrl: string;
  apiToken: string;
  pickFolder: () => Promise<string | null>;
  setTitleBarOverlay?: (color: string, symbolColor: string) => Promise<boolean>;
  getAppInfo: () => Promise<{
    platform: string;
    appVersion: string;
    serverUrl: string;
    isElectron: boolean;
  }>;
  browserSetVisible: (
    visible: boolean,
    bounds?: { x: number; y: number; width: number; height: number }
  ) => Promise<boolean>;
  browserUpdateBounds: (bounds: { x: number; y: number; width: number; height: number }) => Promise<boolean>;
  browserAction: (req: Record<string, unknown>) => Promise<Record<string, unknown>>;
  browserToggleDevTools: () => Promise<boolean>;
  onBrowserState: (cb: (state: { url: string; title: string; loading: boolean }) => void) => () => void;
}

declare global {
  interface Window {
    babelDesktop?: BabelDesktopBridge;
  }
}

export {};
