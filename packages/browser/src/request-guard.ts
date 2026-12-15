/**
 * Request guard for headless-browser pages (CWE-918 hardening).
 *
 * The browser never makes its own HTTP(S) connections for a guarded page.
 * Every request (navigations, popups, subresources, XHR, fetch) is caught
 * with route() and fetched in Node through webfetch-core's guardedFetch(),
 * which validates DNS, pins the socket to the validated address and
 * re-validates every redirect hop. The result is handed back with
 * route.fulfill(). Non-GET/HEAD requests, non-http(s) schemes and WebSockets
 * are refused.
 */

import { type Fetcher, type Resolver, guardedFetch, resolvePublicUrl } from "webfetch-core";

interface RoutedRequest {
  url(): string;
  method?(): string;
  headers?(): Record<string, string>;
}

interface Route {
  request(): RoutedRequest;
  abort(errorCode?: string): Promise<void>;
  fulfill(response: {
    status: number;
    headers: Record<string, string>;
    body?: Uint8Array;
  }): Promise<void>;
}

interface WebSocketRoute {
  close(opts?: { code?: number; reason?: string }): Promise<void> | void;
}

type RouteHandler = (route: Route) => Promise<void> | void;

interface Routable {
  route?(url: string, handler: RouteHandler): Promise<unknown>;
  routeWebSocket?(
    url: RegExp,
    handler: (ws: WebSocketRoute) => Promise<void> | void,
  ): Promise<unknown>;
  addInitScript?(script: string): Promise<unknown>;
}

export interface GuardablePage extends Routable {
  context?(): Routable;
  on?(event: "popup", listener: (popup: { close(): Promise<void> }) => void): unknown;
}

export interface RequestGuardOptions {
  resolver?: Resolver;
  /** Transport override for tests. Validation still runs on every hop. */
  fetcher?: Fetcher;
  /** Cap on a single fulfilled response body. Default 20 MB. */
  maxBodyBytes?: number;
}

const DEFAULT_MAX_BODY = 20 * 1024 * 1024;

// Request headers the browser sets that must not be forwarded verbatim.
const DROP_REQUEST_HEADERS = new Set(["host", "connection", "content-length", "accept-encoding"]);
// Response headers that no longer describe the decoded body we hand back.
const DROP_RESPONSE_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding"]);

// Removes the browser APIs that open connections route() cannot intercept.
const INIT_SCRIPT = [
  "(() => {",
  "  for (const k of ['WebSocket', 'WebTransport', 'RTCPeerConnection', 'webkitRTCPeerConnection']) {",
  "    try { Object.defineProperty(globalThis, k, { value: undefined, configurable: false }); } catch {}",
  "  }",
  "  try { Object.defineProperty(navigator, 'serviceWorker', { get: () => undefined }); } catch {}",
  "})();",
].join("\n");

/** Throws if the URL is not a public http(s) URL. */
export async function assertNavigable(url: string, opts: RequestGuardOptions = {}): Promise<void> {
  await resolvePublicUrl(url, { resolver: opts.resolver });
}

async function readCapped(resp: Response, max: number): Promise<Uint8Array> {
  const reader = resp.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error("response body too large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

export function createGuardedRouteHandler(opts: RequestGuardOptions = {}): RouteHandler {
  const maxBody = opts.maxBodyBytes ?? DEFAULT_MAX_BODY;
  return async (route) => {
    const req = route.request();
    const method = (req.method?.() ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      await route.abort("blockedbyclient");
      return;
    }
    let status: number;
    let headers: Record<string, string>;
    let body: Uint8Array | undefined;
    try {
      const fwd: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers?.() ?? {})) {
        if (!DROP_REQUEST_HEADERS.has(k.toLowerCase())) fwd[k] = v;
      }
      const resp = await guardedFetch(
        req.url(),
        { method, headers: fwd },
        { resolver: opts.resolver, fetcher: opts.fetcher },
      );
      status = resp.status;
      headers = {};
      resp.headers.forEach((v, k) => {
        if (!DROP_RESPONSE_HEADERS.has(k)) headers[k] = v;
      });
      body = method === "HEAD" ? undefined : await readCapped(resp, maxBody);
    } catch {
      await route.abort("blockedbyclient");
      return;
    }
    await route.fulfill({ status, headers, body });
  };
}

const guardedContexts = new WeakSet<object>();

/**
 * Install the guard. Prefers the browser context, so popups and every page
 * in the context are covered from their first request. Fails closed: a page
 * that cannot intercept requests or block WebSockets is refused.
 */
export async function installRequestGuard(
  page: GuardablePage,
  opts: RequestGuardOptions = {},
): Promise<void> {
  const ctx = typeof page.context === "function" ? page.context() : undefined;
  const target: Routable | undefined =
    ctx && typeof ctx.route === "function"
      ? ctx
      : typeof page.route === "function"
        ? page
        : undefined;
  if (!target?.route) {
    throw new Error("browser page does not support request interception; refusing to load it");
  }
  if (target === page) {
    // Page-level routes do not see a popup's first request: close popups.
    page.on?.("popup", (popup) => {
      popup.close().catch(() => undefined);
    });
  } else if (guardedContexts.has(target)) {
    return;
  }

  if (typeof target.addInitScript === "function") {
    await target.addInitScript(INIT_SCRIPT);
  }
  if (typeof target.routeWebSocket === "function") {
    await target.routeWebSocket(/.*/, async (ws) => {
      await ws.close({ code: 1008, reason: "blocked by webfetch request guard" });
    });
  } else if (typeof target.addInitScript !== "function") {
    throw new Error("browser page cannot block WebSockets; refusing to load it");
  }
  await target.route("**/*", createGuardedRouteHandler(opts));
  if (target !== page) guardedContexts.add(target);
}
