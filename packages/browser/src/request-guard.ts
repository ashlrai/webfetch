/**
 * Request guard for headless-browser pages (CWE-918 hardening).
 *
 * Every request the page makes (navigations, redirects, subresources, XHR,
 * fetch) is intercepted with page.route() and checked with webfetch-core's
 * resolvePublicUrl(): http(s) only, no credentials, no internal hostnames,
 * and no hostname whose DNS answers include a non-public address.
 * WebSockets are refused outright.
 */

import { type Resolver, resolvePublicUrl } from "webfetch-core";

interface RoutedRequest {
  url(): string;
}

interface Route {
  request(): RoutedRequest;
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
}

interface WebSocketRoute {
  close(opts?: { code?: number; reason?: string }): Promise<void> | void;
}

export interface GuardablePage {
  route?(url: string, handler: (route: Route) => Promise<void> | void): Promise<unknown>;
  routeWebSocket?(
    url: RegExp,
    handler: (ws: WebSocketRoute) => Promise<void> | void,
  ): Promise<unknown>;
}

export interface RequestGuardOptions {
  resolver?: Resolver;
}

/** Throws if the URL is not a public http(s) URL. */
export async function assertNavigable(url: string, opts: RequestGuardOptions = {}): Promise<void> {
  await resolvePublicUrl(url, { resolver: opts.resolver });
}

/**
 * Install the guard on a page. Fails closed: a page that cannot intercept
 * requests is refused rather than used unguarded.
 */
export async function installRequestGuard(
  page: GuardablePage,
  opts: RequestGuardOptions = {},
): Promise<void> {
  if (typeof page.route !== "function") {
    throw new Error("browser page does not support request interception; refusing to load it");
  }
  const verdicts = new Map<string, Promise<boolean>>();
  const allowed = (raw: string): Promise<boolean> => {
    let key: string;
    try {
      const u = new URL(raw);
      if (u.protocol !== "http:" && u.protocol !== "https:") return Promise.resolve(false);
      key = `${u.protocol}//${u.username}:${u.password}@${u.hostname}`;
    } catch {
      return Promise.resolve(false);
    }
    let v = verdicts.get(key);
    if (!v) {
      v = resolvePublicUrl(raw, { resolver: opts.resolver }).then(
        () => true,
        () => false,
      );
      verdicts.set(key, v);
    }
    return v;
  };
  await page.route("**/*", async (route) => {
    if (await allowed(route.request().url())) await route.continue();
    else await route.abort("blockedbyclient");
  });
  if (typeof page.routeWebSocket === "function") {
    await page.routeWebSocket(/.*/, async (ws) => {
      await ws.close({ code: 1008, reason: "blocked by webfetch request guard" });
    });
  }
}
