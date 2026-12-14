/**
 * Outbound URL guard (CWE-918 hardening).
 *
 * Every code path that fetches a caller-supplied URL goes through
 * guardedFetch(). It:
 *   - allows only http: and https: and rejects credentials in the URL
 *   - rejects internal hostnames (localhost, *.internal, metadata names, ...)
 *   - resolves DNS and rejects the URL if ANY answer is a non-public address
 *   - pins the TCP connection to the validated addresses (no DNS rebinding)
 *   - follows redirects manually and re-validates every hop
 *
 * IP literals are checked after WHATWG URL normalisation, so decimal, octal
 * and hex IPv4 forms (2130706433, 0177.0.0.1, 0x7f.1) are covered.
 */

import type { Fetcher } from "./types.ts";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Resolve a hostname to every A and AAAA answer. */
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export class UrlBlockedError extends Error {
  /**
   * "blocked": the destination is not allowed. "redirect-limit": every hop
   * was allowed but the chain exceeded maxRedirects.
   */
  readonly kind: "blocked" | "redirect-limit";
  constructor(message: string, kind: "blocked" | "redirect-limit" = "blocked") {
    super(message);
    this.name = "UrlBlockedError";
    this.kind = kind;
  }
}

export interface UrlSyntaxCheck {
  ok: boolean;
  error: string;
  url?: URL;
  /** Normalised hostname without brackets or trailing dot. */
  host?: string;
  /** Set when the hostname is an IP literal. */
  literal?: ResolvedAddress;
}

export const DEFAULT_MAX_REDIRECTS = 5;

const BLOCKED_EXACT_HOSTS = new Set<string>([
  "localhost",
  "metadata",
  "metadata.goog",
  "metadata.google.internal",
  "metadata.azure.com",
  "instance-data",
  "instance-data.ec2.internal",
  "kubernetes.default",
  "kubernetes.default.svc",
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".intranet",
  ".lan",
  ".home.arpa",
  ".corp",
  ".svc",
  ".cluster.local",
];

// ---------------------------------------------------------------------------
// IP parsing and classification
// ---------------------------------------------------------------------------

export function parseIPv4(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1, 5).map(Number);
  if (parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
  return parts;
}

/** Parse an IPv6 address into 8 hextets. Accepts embedded dotted-quad tails. */
export function parseIPv6(input: string): number[] | null {
  let s = input.trim().toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  if (!s.includes(":")) return null;
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(":");
  const last = s.slice(lastColon + 1);
  if (last.includes(".")) {
    const v4 = parseIPv4(last);
    if (!v4) return null;
    tail = [((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0)];
    s = s.slice(0, lastColon + 1);
    if (!s.endsWith("::")) s = s.slice(0, -1);
  }
  const double = s.split("::");
  if (double.length > 2) return null;
  const parsePart = (p: string): number[] | null => {
    if (p === "") return [];
    const out: number[] = [];
    for (const h of p.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
      out.push(Number.parseInt(h, 16));
    }
    return out;
  };
  const head = parsePart(double[0] ?? "");
  if (!head) return null;
  if (double.length === 2) {
    const rest = parsePart(double[1] ?? "");
    if (!rest) return null;
    const fill = 8 - head.length - rest.length - tail.length;
    if (fill < 1) return null;
    return [...head, ...new Array<number>(fill).fill(0), ...rest, ...tail];
  }
  const all = [...head, ...tail];
  return all.length === 8 ? all : null;
}

function v4ToInt(p: number[]): number {
  return (((p[0] ?? 0) << 24) >>> 0) + ((p[1] ?? 0) << 16) + ((p[2] ?? 0) << 8) + (p[3] ?? 0);
}

const V4_BLOCKED: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
];

const V4_BLOCKED_INT = V4_BLOCKED.map(([base, len]) => {
  const mask = len === 0 ? 0 : (0xffffffff << (32 - len)) >>> 0;
  return { net: (v4ToInt(parseIPv4(base) ?? []) & mask) >>> 0, mask };
});

export function isBlockedIPv4(parts: number[]): boolean {
  const ip = v4ToInt(parts);
  return V4_BLOCKED_INT.some(({ net, mask }) => (ip & mask) >>> 0 === net);
}

function hextetsMatch(h: number[], prefix: number[], bits: number): boolean {
  let remaining = bits;
  for (let i = 0; i < 8 && remaining > 0; i++) {
    const take = Math.min(16, remaining);
    const mask = (0xffff << (16 - take)) & 0xffff;
    if (((h[i] ?? 0) & mask) !== ((prefix[i] ?? 0) & mask)) return false;
    remaining -= take;
  }
  return true;
}

function embeddedV4(h: number[], hi: number): number[] {
  const a = h[hi] ?? 0;
  const b = h[hi + 1] ?? 0;
  return [a >> 8, a & 0xff, b >> 8, b & 0xff];
}

const V6_BLOCKED: Array<[string, number]> = [
  ["::", 96], // unspecified, loopback, IPv4-compatible
  ["::ffff:0:0", 96], // IPv4-mapped
  ["::ffff:0:0:0", 96], // SIIT IPv4-translated
  ["64:ff9b::", 96], // NAT64 well-known
  ["64:ff9b:1::", 48], // NAT64 local-use
  ["100::", 64], // discard-only
  ["2001::", 23], // IETF protocol assignments, includes Teredo 2001::/32
  ["2001:db8::", 32], // documentation
  ["3fff::", 20], // documentation
  ["5f00::", 16], // SRv6 SIDs
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // deprecated site-local
  ["ff00::", 8], // multicast
];

const V6_BLOCKED_PARSED = V6_BLOCKED.map(([p, bits]) => ({ h: parseIPv6(p) ?? [], bits }));

export function isBlockedIPv6(h: number[]): boolean {
  // Only global unicast 2000::/3 is ever allowed.
  if (((h[0] ?? 0) & 0xe000) !== 0x2000) return true;
  if (V6_BLOCKED_PARSED.some(({ h: p, bits }) => hextetsMatch(h, p, bits))) return true;
  // 6to4 2002::/16 embeds an IPv4 address in hextets 1-2.
  if (h[0] === 0x2002 && isBlockedIPv4(embeddedV4(h, 1))) return true;
  return false;
}

/** True when an IP address string is not a public unicast address. Unparseable input is blocked. */
export function isBlockedAddress(address: string): boolean {
  const v4 = parseIPv4(address);
  if (v4) return isBlockedIPv4(v4);
  const v6 = parseIPv6(address);
  if (v6) return isBlockedIPv6(v6);
  return true;
}

// ---------------------------------------------------------------------------
// URL checks
// ---------------------------------------------------------------------------

function isBlockedHostname(host: string): boolean {
  if (BLOCKED_EXACT_HOSTS.has(host)) return true;
  if (BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) return true;
  // Single-label names (e.g. "collector", "db") are resolved through search
  // domains and almost always point at internal hosts.
  if (!host.includes(".") && !host.includes(":")) return true;
  return false;
}

/** Synchronous checks that need no DNS: scheme, credentials, hostname, IP literals. */
export function checkUrlSyntax(raw: string): UrlSyntaxCheck {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, error: "invalid url" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, error: `disallowed url scheme: ${u.protocol}` };
  }
  if (u.username || u.password) {
    return { ok: false, error: "credentials in url are not allowed" };
  }
  let host = u.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  while (host.endsWith(".")) host = host.slice(0, -1);
  if (!host) return { ok: false, error: "missing host" };

  const v4 = parseIPv4(host);
  if (v4) {
    if (isBlockedIPv4(v4)) return { ok: false, error: "host blocked by policy" };
    return { ok: true, error: "", url: u, host, literal: { address: host, family: 4 } };
  }
  if (host.includes(":")) {
    const v6 = parseIPv6(host);
    if (!v6 || isBlockedIPv6(v6)) return { ok: false, error: "host blocked by policy" };
    return { ok: true, error: "", url: u, host, literal: { address: host, family: 6 } };
  }
  // A hostname made only of digits, dots and hex markers that the URL parser
  // did not normalise is an obfuscated literal; refuse it.
  if (/^[0-9.x]+$/i.test(host) && /^[0-9]/.test(host)) {
    return { ok: false, error: "host blocked by policy" };
  }
  if (isBlockedHostname(host)) return { ok: false, error: "host blocked by policy" };
  return { ok: true, error: "", url: u, host };
}

function isWorkersRuntime(): boolean {
  return (
    typeof navigator !== "undefined" &&
    (navigator as { userAgent?: string }).userAgent === "Cloudflare-Workers"
  );
}

/** System resolver (node:dns). Returns every A and AAAA answer. */
export const systemResolver: Resolver = async (hostname) => {
  const dns = await import("node:dns");
  const answers = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return answers.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
};

export interface ResolvePublicUrlOptions {
  resolver?: Resolver;
}

export interface ResolvedPublicUrl {
  url: URL;
  host: string;
  /** Validated addresses; empty only on runtimes without a resolver (Workers). */
  addresses: ResolvedAddress[];
}

/**
 * Full check: syntax, then DNS. Throws UrlBlockedError if the URL is not
 * allowed or if ANY resolved address is non-public.
 */
export async function resolvePublicUrl(
  raw: string,
  opts: ResolvePublicUrlOptions = {},
): Promise<ResolvedPublicUrl> {
  const syntax = checkUrlSyntax(raw);
  if (!syntax.ok || !syntax.url || !syntax.host) throw new UrlBlockedError(syntax.error);
  if (syntax.literal) return { url: syntax.url, host: syntax.host, addresses: [syntax.literal] };

  const resolver = opts.resolver ?? (isWorkersRuntime() ? null : systemResolver);
  if (!resolver) return { url: syntax.url, host: syntax.host, addresses: [] };

  let answers: ResolvedAddress[];
  try {
    answers = await resolver(syntax.host);
  } catch (e) {
    throw new UrlBlockedError(`dns lookup failed for ${syntax.host}: ${(e as Error).message}`);
  }
  if (!answers.length)
    throw new UrlBlockedError(`dns lookup returned no addresses for ${syntax.host}`);
  for (const a of answers) {
    if (isBlockedAddress(a.address)) {
      throw new UrlBlockedError("host blocked by policy (resolves to a non-public address)");
    }
  }
  return { url: syntax.url, host: syntax.host, addresses: answers };
}

// ---------------------------------------------------------------------------
// Guarded fetch
// ---------------------------------------------------------------------------

export interface GuardedFetchOptions {
  /**
   * Transport override (tests, proxies). The URL and every redirect hop are
   * still validated, but the connection is not pinned: the injected fetcher
   * owns its own DNS.
   */
  fetcher?: Fetcher;
  resolver?: Resolver;
  maxRedirects?: number;
  /** "manual" validates the first hop and returns a 3xx response as-is. */
  redirect?: "follow" | "manual";
  /** Extra per-hop check (e.g. env blocklists). Throw to block. */
  onHop?: (url: string) => void;
  timeoutMs?: number;
}

export function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * fetch() replacement for caller-supplied URLs. Only GET and HEAD without a
 * request body are supported.
 */
export async function guardedFetch(
  raw: string,
  init: RequestInit = {},
  opts: GuardedFetchOptions = {},
): Promise<Response> {
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const method = (init.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    throw new UrlBlockedError(`guardedFetch supports GET and HEAD only, got ${method}`);
  }
  const signal = init.signal ?? undefined;
  let headers = new Headers(init.headers ?? {});
  let current = raw;
  let origin: string | null = null;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    throwIfAborted(signal);
    const target = await abortable(resolvePublicUrl(current, { resolver: opts.resolver }), signal);
    throwIfAborted(signal);
    opts.onHop?.(target.url.toString());
    if (origin !== null && origin !== target.url.origin) {
      // Same rule as fetch(): origin-scoped credentials never follow a
      // cross-origin redirect, and are not restored on later hops.
      headers = new Headers(headers);
      for (const h of CROSS_ORIGIN_STRIPPED_HEADERS) headers.delete(h);
    }
    origin = target.url.origin;
    const resp = await sendOnce(target, method, { ...init, headers }, opts);
    if (!isRedirectStatus(resp.status) || opts.redirect === "manual") return resp;
    const location = resp.headers.get("location");
    if (!location) return resp;
    await resp.body?.cancel().catch(() => undefined);
    current = new URL(location, target.url).toString();
  }
  throw new UrlBlockedError(`too many redirects (>${maxRedirects})`, "redirect-limit");
}

const CROSS_ORIGIN_STRIPPED_HEADERS = ["authorization", "cookie", "proxy-authorization"];

function abortError(signal: AbortSignal): Error {
  const reason = (signal as { reason?: unknown }).reason;
  if (reason instanceof Error) return reason;
  const e = new Error("The operation was aborted");
  e.name = "AbortError";
  return e;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal);
}

/** Stop waiting on a promise (e.g. a DNS lookup) once the signal aborts. */
function abortable<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

async function sendOnce(
  target: ResolvedPublicUrl,
  method: string,
  init: RequestInit,
  opts: GuardedFetchOptions,
): Promise<Response> {
  const href = target.url.toString();
  if (opts.fetcher) {
    return opts.fetcher(href, { ...init, method, redirect: "manual" });
  }
  if (isWorkersRuntime()) {
    // Workers expose no resolver and no node:http client; Cloudflare egress
    // cannot reach private networks. Never let the platform follow redirects.
    return fetch(href, { ...init, method, redirect: "manual" });
  }
  return requestPinned(target, method, init, opts.timeoutMs ?? 30_000);
}

type LookupCallback = (err: Error | null, address: unknown, family?: number) => void;

/**
 * A net/http lookup function that ignores the hostname and answers only with
 * the already-validated addresses, so the socket cannot be steered elsewhere
 * by a second DNS answer (DNS rebinding). The hostname is still used for SNI,
 * certificate verification and the Host header.
 */
export function createPinnedLookup(
  pinned: ResolvedAddress[],
): (host: string, options: unknown, cb: LookupCallback) => void {
  if (!pinned.length) throw new UrlBlockedError("no validated addresses to pin");
  return (_host, options, cb) => {
    const all =
      typeof options === "object" && options !== null && (options as { all?: boolean }).all;
    const first = pinned[0] as ResolvedAddress;
    if (all)
      cb(
        null,
        pinned.map((a) => ({ address: a.address, family: a.family })),
      );
    else cb(null, first.address, first.family);
  };
}

/**
 * Low-level transport: one request whose socket is pinned to target.addresses.
 * Performs NO validation; call only with the output of resolvePublicUrl().
 * Exported for tests.
 */
export async function requestPinned(
  target: ResolvedPublicUrl,
  method: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const isHttps = target.url.protocol === "https:";
  const mod = isHttps ? await import("node:https") : await import("node:http");
  const zlib = await import("node:zlib");
  const { Readable, pipeline } = await import("node:stream");
  const pinned = target.addresses;

  const headers: Record<string, string> = {};
  new Headers(init.headers ?? {}).forEach((v, k) => {
    headers[k] = v;
  });
  if (!headers["accept-encoding"]) headers["accept-encoding"] = "gzip, deflate, br";

  const lookup = createPinnedLookup(pinned);

  return await new Promise<Response>((resolve, reject) => {
    const req = mod.request(
      {
        protocol: target.url.protocol,
        hostname: target.host,
        port: target.url.port || (isHttps ? 443 : 80),
        path: `${target.url.pathname}${target.url.search}`,
        method,
        headers,
        lookup: lookup as never,
        // No keep-alive pooling: a pooled socket could still be connected to
        // an address from an earlier DNS answer.
        agent: false,
        signal: init.signal ?? undefined,
        timeout: timeoutMs,
      },
      (res) => {
        try {
          const status = res.statusCode ?? 0;
          const outHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            if (Array.isArray(v)) for (const item of v) outHeaders.append(k, item);
            else outHeaders.set(k, String(v));
          }
          const init = { status, statusText: res.statusMessage, headers: outHeaders };
          const noBody = method === "HEAD" || status === 204 || status === 205 || status === 304;
          if (noBody) {
            res.resume();
            resolve(new Response(null, init));
            return;
          }
          const enc = (outHeaders.get("content-encoding") ?? "").trim().toLowerCase();
          const decoder =
            enc === "gzip" || enc === "x-gzip"
              ? zlib.createGunzip()
              : enc === "deflate"
                ? zlib.createInflate()
                : enc === "br"
                  ? zlib.createBrotliDecompress()
                  : null;
          let stream: InstanceType<typeof Readable> = res;
          if (decoder) {
            // pipeline() propagates upstream errors and tears both sides down.
            stream = pipeline(res, decoder, () => undefined) as unknown as InstanceType<
              typeof Readable
            >;
            outHeaders.delete("content-encoding");
            outHeaders.delete("content-length");
          }
          const body = Readable.toWeb(stream) as unknown as ReadableStream;
          resolve(new Response(body, init));
        } catch (e) {
          res.destroy();
          reject(e);
        }
      },
    );
    req.on("timeout", () => req.destroy(new Error(`request timed out after ${timeoutMs}ms`)));
    req.on("error", reject);
    req.end();
  });
}
