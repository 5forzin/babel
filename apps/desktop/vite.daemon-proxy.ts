import type { ClientRequest, IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { ProxyOptions } from "vite";
import { readDaemonToken, resolveBabelHome } from "./electron/daemon-auth.ts";

function singleHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Decides whether the dev proxy may add the daemon token to a forwarded request. Only requests
 * issued by the dev server's own pages qualify, so a page served from any other origin cannot
 * borrow the developer's credential through the proxy. A request that already authenticates
 * itself is forwarded unchanged.
 */
export function shouldAttachDaemonToken(headers: IncomingHttpHeaders): boolean {
  if (headers.authorization) return false;

  const fetchSite = singleHeader(headers["sec-fetch-site"]);
  if (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none") return false;

  const origin = singleHeader(headers.origin);
  if (origin === undefined) return true;
  const host = singleHeader(headers.host);
  if (!host) return false;
  try {
    return new URL(origin).host === host.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Proxy `configure` hook that authenticates dev-server traffic to the daemon at `daemonUrl`. The
 * token is read from the Babel home directory on every request (daemon.json first, then
 * daemon.token), so a daemon restarted with another token keeps working without restarting Vite.
 */
export function daemonAuthProxy(
  daemonUrl: string,
  babelHome: () => string = resolveBabelHome
): NonNullable<ProxyOptions["configure"]> {
  const authorize = (proxyReq: ClientRequest, req: IncomingMessage): void => {
    if (!shouldAttachDaemonToken(req.headers)) return;
    const token = readDaemonToken(babelHome(), daemonUrl);
    if (token) proxyReq.setHeader("authorization", `Bearer ${token}`);
  };
  return (proxy) => {
    proxy.on("proxyReq", authorize);
    proxy.on("proxyReqWs", authorize);
  };
}
