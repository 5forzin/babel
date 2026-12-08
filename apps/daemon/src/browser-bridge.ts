import crypto from "node:crypto";
import type { BrowserActionRequest, BrowserActionResult } from "@babel-harness/contracts";
import type { WebSocket } from "ws";

interface PendingBrowserCall {
  resolve: (result: BrowserActionResult) => void;
  timer: NodeJS.Timeout;
}

/**
 * RPC bridge between Babel's Core Daemon agent tools (`babel_browser_*`) and the connected
 * Electron Desktop shell's embedded WebContentsView browser pane.
 */
export class BrowserBridge {
  private desktopSocket: WebSocket | null = null;
  private readonly pending = new Map<string, PendingBrowserCall>();
  private lastState: { url: string; title: string } = { url: "about:blank", title: "" };

  attachDesktop(ws: WebSocket): void {
    this.desktopSocket = ws;
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as {
          type?: string;
          requestId?: string;
          result?: BrowserActionResult;
          url?: string;
          title?: string;
        };
        if (msg.type === "browser.state") {
          this.lastState = {
            url: msg.url ?? this.lastState.url,
            title: msg.title ?? this.lastState.title
          };
          return;
        }
        if (msg.type === "browser.result" && msg.requestId) {
          const entry = this.pending.get(msg.requestId);
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(msg.requestId);
            entry.resolve(msg.result ?? { ok: false, error: "Empty browser response" });
          }
        }
      } catch {
        // ignore malformed bridge message
      }
    });

    ws.on("close", () => {
      if (this.desktopSocket === ws) {
        this.desktopSocket = null;
      }
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.resolve({ ok: false, error: "Desktop browser bridge disconnected." });
        this.pending.delete(id);
      }
    });
  }

  isConnected(): boolean {
    return this.desktopSocket !== null && this.desktopSocket.readyState === 1;
  }

  getState(): { connected: boolean; url: string; title: string } {
    return { connected: this.isConnected(), ...this.lastState };
  }

  async execute(req: BrowserActionRequest, timeoutMs = 12_000): Promise<BrowserActionResult> {
    if (!this.isConnected() || !this.desktopSocket) {
      return {
        ok: false,
        error: "Embedded Browser pane is not connected (open Babel Desktop and toggle the Browser panel)."
      };
    }

    const requestId = `br_${crypto.randomBytes(6).toString("hex")}`;
    return new Promise<BrowserActionResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve({ ok: false, error: `Browser action '${req.action}' timed out after ${timeoutMs}ms.` });
      }, timeoutMs);

      this.pending.set(requestId, { resolve, timer });
      this.desktopSocket!.send(JSON.stringify({ type: "browser.action", requestId, payload: req }));
    });
  }
}
