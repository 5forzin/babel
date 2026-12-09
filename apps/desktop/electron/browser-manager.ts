import type { BrowserActionRequest, BrowserActionResult } from "@babel-harness/contracts";
import { type BrowserWindow, WebContentsView } from "electron";

interface ConsoleEntry {
  level: string;
  text: string;
  timestamp: string;
}

/**
 * Manages Babel's Embedded Agentic Browser inside the Electron BrowserWindow using
 * Electron's modern WebContentsView API with an isolated persistent partition (`persist:babel-browser`).
 */
export class EmbeddedBrowserManager {
  private view: WebContentsView | null = null;
  private visible = false;
  private bounds = { x: 0, y: 0, width: 0, height: 0 };
  private consoleLogs: ConsoleEntry[] = [];
  private onStateChange?: (state: { url: string; title: string; loading: boolean }) => void;

  constructor(
    private readonly win: BrowserWindow,
    onStateChange?: (state: { url: string; title: string; loading: boolean }) => void
  ) {
    this.onStateChange = onStateChange;
  }

  private ensureView(): WebContentsView {
    if (this.view) return this.view;

    this.view = new WebContentsView({
      webPreferences: {
        partition: "persist:babel-browser",
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });

    const wc = this.view.webContents;
    const emitState = (loading = wc.isLoading()) => {
      this.onStateChange?.({
        url: wc.getURL() || "about:blank",
        title: wc.getTitle() || "",
        loading
      });
    };

    wc.on("did-start-loading", () => emitState(true));
    wc.on("did-stop-loading", () => emitState(false));
    wc.on("did-navigate", () => emitState());
    wc.on("did-navigate-in-page", () => emitState());
    wc.on("page-title-updated", () => emitState());
    wc.on("console-message", (ev) => {
      const levelMap: Record<string, string> = {
        debug: "verbose",
        info: "info",
        warning: "warning",
        error: "error"
      };
      this.consoleLogs.push({
        level: levelMap[ev.level] ?? String(ev.level || "info"),
        text: String(ev.message || "").slice(0, 600),
        timestamp: new Date().toISOString()
      });
      if (this.consoleLogs.length > 100) {
        this.consoleLogs = this.consoleLogs.slice(-100);
      }
    });

    return this.view;
  }

  setVisible(visible: boolean, bounds?: { x: number; y: number; width: number; height: number }): void {
    const view = this.ensureView();
    if (bounds) this.bounds = bounds;

    if (visible && !this.visible) {
      this.win.contentView.addChildView(view);
      this.visible = true;
    } else if (!visible && this.visible) {
      this.win.contentView.removeChildView(view);
      this.visible = false;
    }

    if (this.visible && this.bounds.width > 10 && this.bounds.height > 10) {
      view.setBounds({
        x: Math.round(this.bounds.x),
        y: Math.round(this.bounds.y),
        width: Math.round(this.bounds.width),
        height: Math.round(this.bounds.height)
      });
    }
  }

  updateBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.bounds = bounds;
    if (this.visible && this.view && bounds.width > 10 && bounds.height > 10) {
      this.view.setBounds({
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height)
      });
    }
  }

  toggleDevTools(): void {
    const view = this.ensureView();
    if (view.webContents.isDevToolsOpened()) {
      view.webContents.closeDevTools();
    } else {
      view.webContents.openDevTools({ mode: "detach" });
    }
  }

  async execute(req: BrowserActionRequest): Promise<BrowserActionResult> {
    const view = this.ensureView();
    const wc = view.webContents;

    try {
      switch (req.action) {
        case "navigate": {
          const raw = (req.url || "").trim();
          if (!raw) return { ok: false, error: "URL is required." };
          const target = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
          await wc.loadURL(target);
          return { ok: true, url: wc.getURL(), title: wc.getTitle() };
        }
        case "back":
          if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
          return { ok: true, url: wc.getURL(), title: wc.getTitle() };
        case "forward":
          if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
          return { ok: true, url: wc.getURL(), title: wc.getTitle() };
        case "reload":
          wc.reload();
          return { ok: true, url: wc.getURL(), title: wc.getTitle() };
        case "console":
          return { ok: true, url: wc.getURL(), title: wc.getTitle(), consoleLogs: [...this.consoleLogs] };
        case "screenshot": {
          const img = await wc.capturePage();
          return { ok: true, url: wc.getURL(), title: wc.getTitle(), screenshotBase64: img.toPNG().toString("base64") };
        }
        case "click": {
          const sel = JSON.stringify(req.selector || "");
          const clicked = await wc.executeJavaScript(`(() => {
            const el = document.querySelector(${sel});
            if (!el) return false;
            el.scrollIntoView({ block: 'center' });
            el.click();
            return true;
          })()`);
          return clicked ? { ok: true, url: wc.getURL(), title: wc.getTitle() } : { ok: false, error: `Selector not found: ${req.selector}` };
        }
        case "type": {
          const sel = JSON.stringify(req.selector || "");
          const val = JSON.stringify(req.text || "");
          const typed = await wc.executeJavaScript(`(() => {
            const el = document.querySelector(${sel});
            if (!el) return false;
            el.focus();
            if ('value' in el) {
              el.value = ${val};
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            } else {
              el.textContent = ${val};
            }
            return true;
          })()`);
          return typed ? { ok: true, url: wc.getURL(), title: wc.getTitle() } : { ok: false, error: `Input not found: ${req.selector}` };
        }
        case "scroll": {
          const dy = Number(req.deltaY ?? 480);
          await wc.executeJavaScript(`window.scrollBy(0, ${dy}); true;`);
          return { ok: true, url: wc.getURL(), title: wc.getTitle() };
        }
        case "snapshot": {
          const snapshot = await wc.executeJavaScript(`(() => {
            const title = document.title || '';
            const url = location.href;
            const interactive = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"]'))
              .slice(0, 40)
              .map((el, idx) => {
                const tag = el.tagName.toLowerCase();
                const id = el.id ? '#' + el.id : '';
                const text = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 60);
                return '[' + idx + '] <' + tag + id + '> ' + text;
              })
              .join('\\n');
            const bodyText = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 2500);
            return 'URL: ' + url + '\\nTitle: ' + title + '\\n\\nInteractive elements:\\n' + interactive + '\\n\\nVisible text:\\n' + bodyText;
          })()`);
          return { ok: true, url: wc.getURL(), title: wc.getTitle(), snapshot: String(snapshot) };
        }
        default:
          return { ok: false, error: `Unsupported action: ${String(req.action)}` };
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  destroy(): void {
    if (this.view && this.visible) {
      try {
        this.win.contentView.removeChildView(this.view);
      } catch {
        /* ignore */
      }
    }
    this.view = null;
    this.visible = false;
  }
}
