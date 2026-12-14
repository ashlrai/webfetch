/**
 * URL guard tests (CWE-918 hardening). No real DNS or network: every test
 * injects a resolver, and the pinning test talks to a local server only.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installRequestGuard } from "../packages/browser/src/request-guard.ts";
import { validateAttributionLine } from "../packages/core/src/attribution-audit.ts";
import { DownloadError, downloadImage } from "../packages/core/src/download.ts";
import { fetchWithLicense } from "../packages/core/src/fetch-with-license.ts";
import { probePage } from "../packages/core/src/probe-page.ts";
import {
  type Resolver,
  UrlBlockedError,
  checkUrlSyntax,
  createPinnedLookup,
  guardedFetch,
  isBlockedAddress,
  requestPinned,
  resolvePublicUrl,
} from "../packages/core/src/url-guard.ts";

const PUBLIC_V4 = "93.184.215.14";
const PUBLIC_V6 = "2606:2800:21f:cb07:6820:80da:af6b:8b2c";

type CountingResolver = Resolver & { calls: string[] };

function resolverFrom(map: Record<string, string[]>): CountingResolver {
  const calls: string[] = [];
  const fn = (async (host: string) => {
    calls.push(host);
    const addrs = map[host];
    if (!addrs) throw new Error("ENOTFOUND");
    return addrs.map((address) => ({
      address,
      family: (address.includes(":") ? 6 : 4) as 4 | 6,
    }));
  }) as CountingResolver;
  fn.calls = calls;
  return fn;
}

const publicResolver: Resolver = async () => [{ address: PUBLIC_V4, family: 4 }];

function htmlResponse(html: string): Response {
  return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
}

type RecordingFetcher = typeof fetch & { hits: string[] };

function recordingFetcher(): RecordingFetcher {
  const hits: string[] = [];
  const f = (async (input: RequestInfo | URL) => {
    hits.push(String(input));
    return htmlResponse("<html></html>");
  }) as unknown as RecordingFetcher;
  f.hits = hits;
  return f;
}

describe("isBlockedAddress: every non-public class", () => {
  const blocked: Array<[string, string]> = [
    ["loopback v4", "127.0.0.1"],
    ["loopback v4 high", "127.255.255.254"],
    ["loopback v6", "::1"],
    ["private 10/8", "10.1.2.3"],
    ["private 172.16/12 low", "172.16.0.1"],
    ["private 172.16/12 high", "172.31.255.255"],
    ["private 192.168/16", "192.168.1.1"],
    ["unique local fc00::/7", "fc00::1"],
    ["unique local fd", "fd12:3456::1"],
    ["link-local v4", "169.254.1.1"],
    ["cloud metadata", "169.254.169.254"],
    ["link-local v6", "fe80::1"],
    ["CGNAT 100.64/10 low", "100.64.0.1"],
    ["CGNAT 100.64/10 high", "100.127.255.255"],
    ["this-network 0/8", "0.0.0.0"],
    ["this-network 0/8 other", "0.1.2.3"],
    ["unspecified v6", "::"],
    ["multicast v4", "224.0.0.1"],
    ["multicast v6", "ff02::1"],
    ["reserved 240/4", "240.0.0.1"],
    ["broadcast", "255.255.255.255"],
    ["benchmarking 198.18/15", "198.18.0.1"],
    ["documentation v4", "192.0.2.10"],
    ["documentation v6", "2001:db8::1"],
    ["IPv4-mapped loopback", "::ffff:127.0.0.1"],
    ["IPv4-mapped metadata (hex)", "::ffff:a9fe:a9fe"],
    ["IPv4-mapped public is still refused", "::ffff:8.8.8.8"],
    ["IPv4-compatible", "::127.0.0.1"],
    ["NAT64 64:ff9b::/96", "64:ff9b::a9fe:a9fe"],
    ["NAT64 local-use", "64:ff9b:1::1"],
    ["6to4 embedding private", "2002:c0a8:0101::1"],
    ["6to4 embedding metadata", "2002:a9fe:a9fe::1"],
    ["Teredo", "2001:0:4136:e378::1"],
    ["site-local v6", "fec0::1"],
    ["garbage", "not-an-ip"],
  ];
  for (const [label, ip] of blocked) {
    test(`blocks ${label} (${ip})`, () => {
      expect(isBlockedAddress(ip)).toBe(true);
    });
  }
  const allowed = [
    PUBLIC_V4,
    "8.8.8.8",
    "1.1.1.1",
    "100.128.0.1",
    "172.32.0.1",
    PUBLIC_V6,
    "2002:0808:0808::1",
  ];
  for (const ip of allowed) {
    test(`allows public ${ip}`, () => {
      expect(isBlockedAddress(ip)).toBe(false);
    });
  }
});

/** A URL carrying userinfo, built at runtime so no credential-shaped literal sits in source. */
function credentialUrl(): string {
  const u = new URL("https://example.com/");
  u.username = "someone";
  u.password = "placeholder";
  return u.toString();
}

describe("checkUrlSyntax", () => {
  const blockedUrls: Array<[string, string]> = [
    ["decimal literal", "http://2130706433/"],
    ["octal literal", "http://0177.0.0.1/"],
    ["hex literal", "http://0x7f000001/"],
    ["short literal", "http://127.1/"],
    ["hex metadata", "http://0xa9fea9fe/latest/meta-data/"],
    ["bracketed mapped", "http://[::ffff:127.0.0.1]/"],
    ["bracketed NAT64", "http://[64:ff9b::7f00:1]/"],
    ["zero host", "http://0/"],
    ["localhost", "http://localhost:8080/"],
    ["localhost trailing dot", "http://localhost./"],
    ["sub.localhost", "http://a.localhost/"],
    ["GCP metadata", "http://metadata.google.internal/computeMetadata/v1/"],
    ["metadata short", "http://metadata/"],
    ["*.internal", "http://db.internal/"],
    ["single label", "http://collector:8001/private.html"],
    ["credentials", credentialUrl()],
    ["username only", "https://user@example.com/"],
  ];
  for (const [label, url] of blockedUrls) {
    test(`blocks ${label}`, () => {
      expect(checkUrlSyntax(url).ok).toBe(false);
    });
  }
  const schemes = [
    "file:///etc/passwd",
    "data:text/html,hi",
    "ftp://example.com/x",
    "gopher://example.com/",
    "chrome://settings",
    "javascript:alert(1)",
  ];
  for (const url of schemes) {
    test(`blocks scheme ${url.split(":")[0]}`, () => {
      expect(checkUrlSyntax(url).ok).toBe(false);
    });
  }
  test("allows public http and https", () => {
    expect(checkUrlSyntax("https://example.com/a?b=c").ok).toBe(true);
    expect(checkUrlSyntax("http://8.8.8.8/").ok).toBe(true);
    expect(checkUrlSyntax(`http://[${PUBLIC_V6}]/`).ok).toBe(true);
  });
});

describe("resolvePublicUrl (mocked DNS)", () => {
  test("blocks a hostname that resolves to a private address", async () => {
    const resolver = resolverFrom({ "intranet.example.com": ["10.0.0.5"] });
    await expect(
      resolvePublicUrl("https://intranet.example.com/", { resolver }),
    ).rejects.toBeInstanceOf(UrlBlockedError);
  });
  test("blocks when ANY answer is private (mixed public + private)", async () => {
    const resolver = resolverFrom({ "mixed.example.com": [PUBLIC_V4, "127.0.0.1"] });
    await expect(resolvePublicUrl("https://mixed.example.com/", { resolver })).rejects.toThrow(
      "non-public",
    );
  });
  test("blocks a mixed answer with a link-local v6", async () => {
    const resolver = resolverFrom({ "mixed6.example.com": [PUBLIC_V4, "fe80::1"] });
    await expect(resolvePublicUrl("https://mixed6.example.com/", { resolver })).rejects.toThrow(
      "non-public",
    );
  });
  test("blocks a hostname resolving to an IPv4-mapped address", async () => {
    const resolver = resolverFrom({ "mapped.example.com": ["::ffff:169.254.169.254"] });
    await expect(resolvePublicUrl("https://mapped.example.com/", { resolver })).rejects.toThrow(
      "non-public",
    );
  });
  test("fails closed when DNS fails or returns nothing", async () => {
    await expect(
      resolvePublicUrl("https://nx.example.com/", { resolver: resolverFrom({}) }),
    ).rejects.toThrow("dns lookup failed");
    await expect(
      resolvePublicUrl("https://empty.example.com/", { resolver: async () => [] }),
    ).rejects.toThrow("no addresses");
  });
  test("allows a public hostname and returns the validated addresses", async () => {
    const resolver = resolverFrom({ "images.example.com": [PUBLIC_V4, PUBLIC_V6] });
    const r = await resolvePublicUrl("https://images.example.com/x", { resolver });
    expect(r.addresses.map((a) => a.address)).toEqual([PUBLIC_V4, PUBLIC_V6]);
  });
});

describe("probe_page path (probePage)", () => {
  test("hostname resolving to a private address never reaches the fetcher", async () => {
    const fetcher = recordingFetcher();
    const resolver = resolverFrom({ "collector.example.com": ["172.18.0.3"] });
    await expect(
      probePage("http://collector.example.com:8001/private.html", {
        fetcher,
        resolver,
        respectRobots: false,
      }),
    ).rejects.toBeInstanceOf(UrlBlockedError);
    expect(fetcher.hits).toEqual([]);
  });
  test("robots.txt fetch is guarded too", async () => {
    const fetcher = recordingFetcher();
    const resolver = resolverFrom({ "rebind.example.com": ["127.0.0.1"] });
    await expect(
      probePage("http://rebind.example.com/", { fetcher, resolver }),
    ).rejects.toBeInstanceOf(UrlBlockedError);
    expect(fetcher.hits).toEqual([]);
  });
  test("redirect to a private literal is blocked", async () => {
    const hits: string[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      hits.push(String(input));
      return new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      });
    }) as unknown as typeof fetch;
    await expect(
      probePage("https://images.example.com/page", {
        fetcher,
        resolver: publicResolver,
        respectRobots: false,
      }),
    ).rejects.toThrow("host blocked by policy");
    expect(hits).toEqual(["https://images.example.com/page"]);
  });
  test("redirect to a hostname that resolves private is blocked", async () => {
    const resolver = resolverFrom({
      "images.example.com": [PUBLIC_V4],
      "internal.example.com": ["192.168.0.10"],
    });
    const hits: string[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      hits.push(String(input));
      return new Response(null, {
        status: 301,
        headers: { location: "http://internal.example.com/admin" },
      });
    }) as unknown as typeof fetch;
    await expect(
      probePage("https://images.example.com/page", { fetcher, resolver, respectRobots: false }),
    ).rejects.toThrow("non-public");
    expect(hits).toEqual(["https://images.example.com/page"]);
  });
  test("the fetcher is always called with redirect: manual", async () => {
    const seen: Array<string | undefined> = [];
    const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(init?.redirect);
      return htmlResponse("<html></html>");
    }) as unknown as typeof fetch;
    await probePage("https://images.example.com/page", { fetcher, resolver: publicResolver });
    expect(seen.length).toBe(2); // robots.txt + page
    expect(seen.every((r) => r === "manual")).toBe(true);
  });
  test("allowed public URL with mocked DNS returns images", async () => {
    const resolver = resolverFrom({ "images.example.com": [PUBLIC_V4] });
    const fetcher = (async () =>
      htmlResponse('<img src="/a.jpg" width="640" height="480">')) as unknown as typeof fetch;
    const out = await probePage("https://images.example.com/gallery", {
      fetcher,
      resolver,
      respectRobots: false,
    });
    expect(out.images.map((i) => i.url)).toEqual(["https://images.example.com/a.jpg"]);
    expect(resolver.calls).toEqual(["images.example.com"]);
  });
});

describe("guardedFetch redirects", () => {
  test("follows public redirects and re-resolves every hop", async () => {
    const resolver = resolverFrom({ "a.example.com": [PUBLIC_V4], "b.example.com": [PUBLIC_V4] });
    const fetcher = (async (input: RequestInfo | URL) => {
      if (String(input).startsWith("https://a.example.com")) {
        return new Response(null, {
          status: 307,
          headers: { location: "https://b.example.com/final" },
        });
      }
      return htmlResponse("ok");
    }) as unknown as typeof fetch;
    const resp = await guardedFetch("https://a.example.com/start", {}, { fetcher, resolver });
    expect(await resp.text()).toBe("ok");
    expect(resolver.calls).toEqual(["a.example.com", "b.example.com"]);
  });
  test("enforces the max hop count", async () => {
    const fetcher = (async (input: RequestInfo | URL) =>
      new Response(null, {
        status: 302,
        headers: { location: `${String(input)}x` },
      })) as unknown as typeof fetch;
    await expect(
      guardedFetch(
        "https://a.example.com/",
        {},
        { fetcher, resolver: publicResolver, maxRedirects: 3 },
      ),
    ).rejects.toThrow("too many redirects (>3)");
  });
  test("redirect to a non-http scheme is blocked", async () => {
    const fetcher = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "file:///etc/passwd" },
      })) as unknown as typeof fetch;
    await expect(
      guardedFetch("https://a.example.com/", {}, { fetcher, resolver: publicResolver }),
    ).rejects.toThrow("disallowed url scheme");
  });
  test("only GET and HEAD are allowed", async () => {
    await expect(
      guardedFetch("https://a.example.com/", { method: "POST" }, { resolver: publicResolver }),
    ).rejects.toBeInstanceOf(UrlBlockedError);
  });
});

describe("download_image and fetch_with_license paths", () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "wf-guard-"));
  test("downloadImage blocks a hostname resolving to metadata", async () => {
    const fetcher = recordingFetcher();
    const resolver = resolverFrom({ "img.example.com": ["169.254.169.254"] });
    await expect(
      downloadImage("https://img.example.com/a.png", { fetcher, resolver, cacheDir }),
    ).rejects.toBeInstanceOf(DownloadError);
    expect(fetcher.hits).toEqual([]);
  });
  test("fetchWithLicense blocks a hostname resolving to loopback", async () => {
    const fetcher = recordingFetcher();
    const resolver = resolverFrom({ "page.example.com": ["127.0.0.1"] });
    await expect(
      fetchWithLicense("https://page.example.com/", { fetcher, resolver }),
    ).rejects.toBeInstanceOf(UrlBlockedError);
    expect(fetcher.hits).toEqual([]);
  });
});

describe("connection pinning (DNS rebinding)", () => {
  let server: Server;
  let port = 0;
  beforeAll(async () => {
    server = createServer((req, res) => {
      res.setHeader("content-type", "text/plain");
      res.end(`host=${req.headers.host}`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.close();
  });

  test("createPinnedLookup answers only with the validated addresses", () => {
    const lookup = createPinnedLookup([{ address: PUBLIC_V4, family: 4 }]);
    let single: unknown;
    lookup("evil.example.com", {}, (_e, address) => {
      single = address;
    });
    let all: unknown;
    lookup("evil.example.com", { all: true }, (_e, address) => {
      all = address;
    });
    expect(single).toBe(PUBLIC_V4);
    expect(all).toEqual([{ address: PUBLIC_V4, family: 4 }]);
    expect(() => createPinnedLookup([])).toThrow();
  });

  test("the socket goes to the pinned address, not a fresh DNS answer", async () => {
    // "pinned.example.invalid" has no DNS at all; the request can only
    // succeed by connecting to the pinned address.
    const target = {
      url: new URL(`http://pinned.example.invalid:${port}/x`),
      host: "pinned.example.invalid",
      addresses: [{ address: "127.0.0.1", family: 4 as const }],
    };
    const resp = await requestPinned(target, "GET", {}, 5_000);
    expect(resp.status).toBe(200);
    expect(await resp.text()).toBe(`host=pinned.example.invalid:${port}`);
  });

  test("guardedFetch resolves once per hop (no second lookup to rebind)", async () => {
    let n = 0;
    const flipping: Resolver = async () => {
      n++;
      return [{ address: n === 1 ? PUBLIC_V4 : "127.0.0.1", family: 4 }];
    };
    const fetcher = (async () => htmlResponse("ok")) as unknown as typeof fetch;
    await guardedFetch("https://flip.example.com/", {}, { fetcher, resolver: flipping });
    expect(n).toBe(1);
  });
});

describe("headless browser request guard", () => {
  interface Fulfilled {
    status: number;
    headers: Record<string, string>;
    body?: Uint8Array;
  }
  interface FakeRoute {
    request(): { url(): string; method(): string; headers(): Record<string, string> };
    abort(code?: string): Promise<void>;
    fulfill(r: Fulfilled): Promise<void>;
  }
  type Handler = (route: FakeRoute) => Promise<void> | void;
  type WsHandler = (ws: { close(o?: unknown): void }) => unknown;

  function fakeRoutable(opts: { ws?: boolean; initScript?: boolean } = {}) {
    let handler: Handler | undefined;
    let wsHandler: WsHandler | undefined;
    const initScripts: string[] = [];
    const target = {
      async route(_pattern: string, h: Handler) {
        handler = h;
      },
      ...(opts.ws === false
        ? {}
        : {
            async routeWebSocket(_p: RegExp, h: WsHandler) {
              wsHandler = h;
            },
          }),
      ...(opts.initScript === false
        ? {}
        : {
            async addInitScript(script: string) {
              initScripts.push(script);
            },
          }),
    };
    return {
      target,
      initScripts,
      get installed() {
        return handler !== undefined;
      },
      async request(url: string, method = "GET"): Promise<"abort" | Fulfilled> {
        let verdict: "abort" | Fulfilled = "abort";
        await handler?.({
          request: () => ({
            url: () => url,
            method: () => method,
            headers: () => ({ accept: "*/*" }),
          }),
          abort: async () => {
            verdict = "abort";
          },
          fulfill: async (r) => {
            verdict = r;
          },
        });
        return verdict;
      },
      async ws(): Promise<boolean> {
        let closed = false;
        await wsHandler?.({
          close: () => {
            closed = true;
          },
        });
        return closed;
      },
    };
  }

  const resolver = resolverFrom({
    "cdn.example.com": [PUBLIC_V4],
    "rebind.example.com": [PUBLIC_V4, "10.0.0.1"],
    "hop.example.com": [PUBLIC_V4],
  });
  const browserFetcher = (async (input: RequestInfo | URL) => {
    const u = String(input);
    if (u.startsWith("https://hop.example.com")) {
      return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8080/" } });
    }
    return new Response("img-bytes", {
      status: 200,
      headers: { "content-type": "image/png", "content-encoding": "gzip" },
    });
  }) as unknown as typeof fetch;

  test("fulfills public requests itself and refuses everything else", async () => {
    const ctx = fakeRoutable();
    await installRequestGuard({ context: () => ctx.target }, { resolver, fetcher: browserFetcher });
    const ok = await ctx.request("https://cdn.example.com/a.png");
    expect(ok).not.toBe("abort");
    if (ok !== "abort") {
      expect(ok.status).toBe(200);
      expect(new TextDecoder().decode(ok.body)).toBe("img-bytes");
      expect(ok.headers["content-encoding"]).toBeUndefined();
    }
    expect(await ctx.request("https://rebind.example.com/")).toBe("abort");
    expect(await ctx.request("http://169.254.169.254/latest/meta-data/")).toBe("abort");
    expect(await ctx.request("http://2130706433/")).toBe("abort");
    expect(await ctx.request("http://localhost:3000/")).toBe("abort");
    for (const url of [
      "file:///etc/passwd",
      "data:text/html,x",
      "chrome://settings",
      "ftp://example.com/",
    ]) {
      expect(await ctx.request(url)).toBe("abort");
    }
    expect(await ctx.request("https://cdn.example.com/form", "POST")).toBe("abort");
    expect(await ctx.ws()).toBe(true);
    expect(ctx.initScripts.length).toBe(1);
  });

  test("a redirect to a private address inside the browser is refused", async () => {
    const ctx = fakeRoutable();
    await installRequestGuard({ context: () => ctx.target }, { resolver, fetcher: browserFetcher });
    expect(await ctx.request("https://hop.example.com/start")).toBe("abort");
  });

  test("prefers the context so popups are covered, and installs once per context", async () => {
    const ctx = fakeRoutable();
    const page = fakeRoutable();
    const guarded = { ...page.target, context: () => ctx.target };
    await installRequestGuard(guarded, { resolver, fetcher: browserFetcher });
    await installRequestGuard(guarded, { resolver, fetcher: browserFetcher });
    expect(ctx.installed).toBe(true);
    expect(page.installed).toBe(false);
    expect(ctx.initScripts.length).toBe(1);
  });

  test("page-only interception closes popups", async () => {
    const page = fakeRoutable();
    let popupListener: ((p: { close(): Promise<void> }) => void) | undefined;
    await installRequestGuard(
      {
        ...page.target,
        on: (_event: "popup", l: (p: { close(): Promise<void> }) => void) => {
          popupListener = l;
        },
      },
      { resolver, fetcher: browserFetcher },
    );
    let closed = false;
    popupListener?.({
      close: async () => {
        closed = true;
      },
    });
    expect(page.installed).toBe(true);
    expect(closed).toBe(true);
  });

  test("falls back to an init script when routeWebSocket is missing", async () => {
    const ctx = fakeRoutable({ ws: false });
    await installRequestGuard({ context: () => ctx.target }, { resolver });
    expect(ctx.initScripts[0]).toContain("WebSocket");
  });

  test("refuses a page that cannot intercept requests or block WebSockets", async () => {
    await expect(installRequestGuard({}, { resolver: publicResolver })).rejects.toThrow(
      "request interception",
    );
    const bare = fakeRoutable({ ws: false, initScript: false });
    await expect(
      installRequestGuard({ context: () => bare.target }, { resolver: publicResolver }),
    ).rejects.toThrow("WebSockets");
  });
});

describe("review hardening", () => {
  test("Authorization and Cookie are dropped on a cross-origin redirect", async () => {
    const seen: Array<{ url: string; auth: string | null; cookie: string | null }> = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seen.push({ url: String(input), auth: h.get("authorization"), cookie: h.get("cookie") });
      if (String(input).includes("a.example.com/1")) {
        return new Response(null, { status: 302, headers: { location: "/2" } });
      }
      if (String(input).includes("a.example.com/2")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://b.example.com/3" },
        });
      }
      if (String(input).includes("b.example.com/3")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://a.example.com/4" },
        });
      }
      return htmlResponse("ok");
    }) as unknown as typeof fetch;
    await guardedFetch(
      "https://a.example.com/1",
      { headers: { authorization: "Bearer placeholder", cookie: "a=b" } },
      { fetcher, resolver: publicResolver },
    );
    expect(seen.map((s) => s.auth !== null)).toEqual([true, true, false, false]);
    expect(seen.map((s) => s.cookie !== null)).toEqual([true, true, false, false]);
  });

  test("an aborted signal stops a pending DNS lookup", async () => {
    const hanging: Resolver = () => new Promise(() => undefined);
    const ac = new AbortController();
    const p = guardedFetch(
      "https://slow.example.com/",
      { signal: ac.signal },
      { resolver: hanging },
    );
    ac.abort();
    await expect(p).rejects.toThrow();
  });

  test("redirect exhaustion is reported as kind redirect-limit", async () => {
    const fetcher = (async (input: RequestInfo | URL) =>
      new Response(null, {
        status: 302,
        headers: { location: `${String(input)}x` },
      })) as unknown as typeof fetch;
    const err = await guardedFetch(
      "https://a.example.com/",
      {},
      { fetcher, resolver: publicResolver, maxRedirects: 1 },
    ).catch((e) => e);
    expect(err).toBeInstanceOf(UrlBlockedError);
    expect((err as UrlBlockedError).kind).toBe("redirect-limit");
  });

  test("probePage does not fetch the page when robots.txt exceeds the redirect limit", async () => {
    const hits: string[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      const u = String(input);
      hits.push(u);
      if (u.includes("robots")) {
        return new Response(null, { status: 302, headers: { location: `${u}x` } });
      }
      return htmlResponse('<img src="/a.jpg">');
    }) as unknown as typeof fetch;
    const out = await probePage("https://images.example.com/gallery", {
      fetcher,
      resolver: publicResolver,
    });
    expect(out.images).toEqual([]);
    expect(out.warnings[0]).toContain("robots.txt could not be checked");
    expect(hits.some((h) => h.endsWith("/gallery"))).toBe(false);
  });

  test("downloadImage keeps kind redirect for a 3xx without Location", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "wf-guard-"));
    const fetcher = (async () => new Response(null, { status: 302 })) as unknown as typeof fetch;
    const err = await downloadImage("https://img.example.com/a.png", {
      fetcher,
      resolver: publicResolver,
      cacheDir,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(DownloadError);
    expect((err as DownloadError).kind).toBe("redirect");
  });

  test("fetchWithLicense falls back to GET when only HEAD exhausts redirects", async () => {
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "HEAD") {
        return new Response(null, { status: 302, headers: { location: `${String(input)}x` } });
      }
      return htmlResponse(
        '<link rel="license" href="https://creativecommons.org/licenses/by/4.0/">',
      );
    }) as unknown as typeof fetch;
    const out = await fetchWithLicense("https://page.example.com/", {
      fetcher,
      resolver: publicResolver,
    });
    expect(out.license).toBe("CC_BY");
  });

  test("attribution check rejects a redirect with no Location", async () => {
    let calls = 0;
    const fetcher = (async () => {
      calls++;
      return calls === 1
        ? new Response(null, { status: 302 })
        : new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    const r = await validateAttributionLine("Photo by Jane Doe, https://lic.example.com/l", {
      fetcher,
      resolver: publicResolver,
    });
    expect(r.issues.some((i) => i.includes("without a Location"))).toBe(true);
  });

  test("attribution check requires HTTPS on every later redirect hop", async () => {
    const fetcher = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith("/l"))
        return new Response(null, { status: 301, headers: { location: "/next" } });
      if (u.endsWith("/next")) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://lic.example.com/plain" },
        });
      }
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    const r = await validateAttributionLine("Photo by Jane Doe, https://lic.example.com/l", {
      fetcher,
      resolver: publicResolver,
    });
    expect(r.valid).toBe(false);
    expect(r.issues.some((i) => i.includes("plain HTTP"))).toBe(true);
  });

  test("requestPinned returns a null body for 205 instead of crashing", async () => {
    const server = createServer((_req, res) => {
      res.statusCode = 205;
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    try {
      const resp = await requestPinned(
        {
          url: new URL(`http://reset.example.invalid:${port}/`),
          host: "reset.example.invalid",
          addresses: [{ address: "127.0.0.1", family: 4 }],
        },
        "GET",
        {},
        5_000,
      );
      expect(resp.status).toBe(205);
      expect(resp.body).toBeNull();
    } finally {
      server.close();
    }
  });

  test("requestPinned decodes gzip bodies", async () => {
    const { gzipSync } = await import("node:zlib");
    const server = createServer((_req, res) => {
      res.setHeader("content-encoding", "gzip");
      res.end(gzipSync(Buffer.from("hello gzip")));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    try {
      const resp = await requestPinned(
        {
          url: new URL(`http://gz.example.invalid:${port}/`),
          host: "gz.example.invalid",
          addresses: [{ address: "127.0.0.1", family: 4 }],
        },
        "GET",
        {},
        5_000,
      );
      expect(await resp.text()).toBe("hello gzip");
    } finally {
      server.close();
    }
  });
});
