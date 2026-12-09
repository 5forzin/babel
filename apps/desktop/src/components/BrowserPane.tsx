import { ArrowLeft, ArrowRight, Code2, ExternalLink, Globe, Monitor, RefreshCw, Smartphone, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { getWsBase } from "../lib/api";
import { useBabelStore } from "../store/useBabelStore";
import { RightSidebarBackButton } from "./RightSidebar";

/**
 * Embedded Agentic Browser split pane.
 * - Inside Electron: mounts Electron's native `WebContentsView` (`persist:babel-browser`)
 *   synced to this container's bounding box and wired to the daemon's `/ws/desktop-bridge`
 *   so the AI agent can navigate, inspect DOM snapshots, read console errors, click, and screenshot.
 * - Inside web dev preview: renders a clean live preview iframe with URL bar & quick presets.
 */
export function BrowserPane({ embedded = false, onBackToMenu }: { embedded?: boolean; onBackToMenu?: () => void } = {}) {
  const browserPaneOpen = useBabelStore((s) => s.browserPaneOpen);
  const browserUrl = useBabelStore((s) => s.browserUrl);
  const setBrowserUrl = useBabelStore((s) => s.setBrowserUrl);
  const closeRightSidebar = useBabelStore((s) => s.closeRightSidebar);

  const [urlInput, setUrlInput] = useState(browserUrl);
  const [pageTitle, setPageTitle] = useState("Embedded Browser");
  const [mobileMode, setMobileMode] = useState(false);
  const [iframeKey, setIframeKey] = useState(0);
  const viewportRef = useRef<HTMLDivElement>(null);
  const isElectron = Boolean(window.babelDesktop?.isElectron);

  useEffect(() => {
    setUrlInput(browserUrl);
  }, [browserUrl]);

  // Connect Electron BrowserManager <-> Core Daemon /ws/desktop-bridge
  useEffect(() => {
    if (!isElectron || !window.babelDesktop) return;
    const token = window.babelDesktop.apiToken;
    const ws = new WebSocket(`${getWsBase()}/ws/desktop-bridge${token ? `?token=${encodeURIComponent(token)}` : ""}`);

    ws.onmessage = async (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as { type?: string; requestId?: string; payload?: Record<string, unknown> };
        if (msg.type === "browser.action" && msg.requestId && msg.payload) {
          const result = await window.babelDesktop!.browserAction(msg.payload);
          ws.send(JSON.stringify({ type: "browser.result", requestId: msg.requestId, result }));
        }
      } catch {
        /* ignore */
      }
    };

    const unsub = window.babelDesktop.onBrowserState((st) => {
      if (st.url && st.url !== "about:blank") setUrlInput(st.url);
      if (st.title) setPageTitle(st.title);
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: "browser.state", url: st.url, title: st.title }));
    });

    return () => {
      unsub();
      ws.close();
    };
  }, [isElectron]);

  // Sync WebContentsView bounds inside Electron
  useEffect(() => {
    if (!isElectron || !window.babelDesktop) return;
    if (!browserPaneOpen) {
      void window.babelDesktop.browserSetVisible(false);
      return;
    }

    const syncBounds = () => {
      const el = viewportRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      void window.babelDesktop!.browserSetVisible(true, {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height
      });
    };

    syncBounds();
    void window.babelDesktop.browserAction({ action: "navigate", url: browserUrl });

    const ro = new ResizeObserver(syncBounds);
    if (viewportRef.current) ro.observe(viewportRef.current);
    window.addEventListener("resize", syncBounds);

    return () => {
      ro.disconnect();
      window.removeEventListener("resize", syncBounds);
      void window.babelDesktop?.browserSetVisible(false);
    };
  }, [isElectron, browserPaneOpen, mobileMode]);

  if (!embedded && !browserPaneOpen) return null;

  const navigateTo = (raw: string) => {
    const clean = /^https?:\/\//i.test(raw.trim()) ? raw.trim() : `http://${raw.trim()}`;
    setBrowserUrl(clean);
    setUrlInput(clean);
    if (isElectron && window.babelDesktop) {
      void window.babelDesktop.browserAction({ action: "navigate", url: clean });
    } else {
      setIframeKey((k) => k + 1);
    }
  };

  return (
    <aside className={`sheet flex shrink-0 flex-col ${embedded ? "h-full w-full" : "anim-drawer-in w-[clamp(380px,46%,720px)]"}`}>
      <div className="flex h-10 shrink-0 items-center justify-between gap-1 border-b border-hairline px-2">
        <div className="flex items-center gap-0.5">
          {onBackToMenu && <RightSidebarBackButton onClick={onBackToMenu} />}
          <button
            type="button"
            aria-label="Back"
            onClick={() => isElectron && void window.babelDesktop?.browserAction({ action: "back" })}
            className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            aria-label="Forward"
            onClick={() => isElectron && void window.babelDesktop?.browserAction({ action: "forward" })}
            className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
          >
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            aria-label="Reload"
            onClick={() =>
              isElectron
                ? void window.babelDesktop?.browserAction({ action: "reload" })
                : setIframeKey((k) => k + 1)
            }
            className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            navigateTo(urlInput);
          }}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-ctl border border-hairline bg-canvas px-2.5 h-7"
        >
          <Globe className="h-3.5 w-3.5 shrink-0 text-ink-3" />
          <input
            type="text"
            aria-label="Browser URL"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            className="min-w-0 flex-1 bg-transparent text-[12px] text-ink-1 focus:outline-none"
          />
        </form>

        <div className="flex items-center gap-0.5">
          <button
            type="button"
            title={mobileMode ? "Switch to Desktop width" : "Switch to Mobile width"}
            onClick={() => setMobileMode((v) => !v)}
            className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
          >
            {mobileMode ? <Monitor className="h-3.5 w-3.5" /> : <Smartphone className="h-3.5 w-3.5" />}
          </button>
          {isElectron && (
            <button
              type="button"
              title="Toggle Browser DevTools"
              onClick={() => void window.babelDesktop?.browserToggleDevTools()}
              className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
            >
              <Code2 className="h-3.5 w-3.5" />
            </button>
          )}
          <a
            href={browserUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="Open externally"
            className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
          <button
            type="button"
            aria-label="Close Browser pane"
            onClick={() => closeRightSidebar()}
            className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Agent Bridge Status Strip */}
      <div className="flex h-7 shrink-0 items-center justify-between border-b border-hairline bg-surface-2/60 px-3 text-[11px] text-ink-3">
        <span className="truncate">{pageTitle}</span>
        <span className="flex items-center gap-1.5 shrink-0">
          <span className={`h-1.5 w-1.5 rounded-full ${isElectron ? "bg-success" : "bg-accent"}`} />
          <span>{isElectron ? "Agent CDP Bridge Active" : "Web Preview Mode"}</span>
        </span>
      </div>

      {/* Viewport */}
      <div className="flex min-h-0 flex-1 items-stretch justify-center bg-canvas p-0">
        <div ref={viewportRef} className={`relative h-full bg-white ${mobileMode ? "w-[390px] border-x border-hairline" : "w-full"}`}>
          {!isElectron && (
            <iframe
              key={iframeKey}
              src={browserUrl}
              title="Babel Embedded Browser"
              className="h-full w-full border-0"
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
            />
          )}
        </div>
      </div>
    </aside>
  );
}
