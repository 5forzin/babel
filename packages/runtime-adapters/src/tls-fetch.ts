import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import tls from "node:tls";

export interface TlsFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  caCertPath?: string | null;
  allowInsecureTls?: boolean;
  idleTimeoutMs?: number;
}

/**
 * Fetch wrapper that seamlessly uses Node's native `https.request` with custom CA PEM
 * bundles (`caCertPath`) or `rejectUnauthorized: false` (`allowInsecureTls`) for internal
 * gateways like SpeedIO CCR / enterprise proxies, while returning a standard Web `Response`
 * with a live ReadableStream body for SSE streaming.
 */
export async function fetchWithTls(url: string, options: TlsFetchOptions = {}): Promise<Response> {
  const needsCustomTls =
    url.startsWith("https://") &&
    (Boolean(options.allowInsecureTls) || Boolean(options.caCertPath && fs.existsSync(options.caCertPath)));

  if (!needsCustomTls) {
    return fetch(url, {
      method: options.method ?? "GET",
      headers: options.headers,
      body: options.body,
      signal: options.signal
    });
  }

  const parsed = new URL(url);
  const customCa = options.caCertPath && fs.existsSync(options.caCertPath)
    ? [...tls.rootCertificates, fs.readFileSync(options.caCertPath, "utf8")]
    : undefined;

  return new Promise<Response>((resolve, reject) => {
    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? "GET",
        headers: options.headers,
        ca: customCa,
        rejectUnauthorized: options.allowInsecureTls ? false : true
      },
      (incoming: http.IncomingMessage) => {
        const status = incoming.statusCode ?? 502;
        const headers = new Headers();
        for (const [k, v] of Object.entries(incoming.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) headers.append(k, item);
          } else if (typeof v === "string") {
            headers.set(k, v);
          }
        }
        const webStream = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
        resolve(new Response(webStream, { status, statusText: incoming.statusMessage, headers }));
      }
    );

    if (options.signal) {
      if (options.signal.aborted) {
        req.destroy(new Error("Request aborted."));
        reject(new Error("Request aborted."));
        return;
      }
      const onAbort = () => {
        req.destroy(new Error("Request aborted."));
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => options.signal?.removeEventListener("abort", onAbort));
    }

    const idleMs = options.idleTimeoutMs ?? 300_000;
    if (idleMs > 0) {
      req.setTimeout(idleMs, () => {
        req.destroy(new Error(`Upstream socket timed out after ${Math.round(idleMs / 1000)}s of inactivity.`));
      });
    }

    req.on("error", (err) => reject(err));
    if (options.body) req.write(options.body);
    req.end();
  });
}
