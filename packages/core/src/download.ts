/**
 * Streaming download with size cap, content-type guard, and SHA-256.
 *
 * Safety guardrails:
 *   - hard byte cap (default 20 MB) — aborts mid-stream on overflow
 *   - content-type must be image/* unless explicitly overridden
 *   - host blocklist for known-problematic targets
 *   - respects abort signal
 */

import { defaultCacheDir, readCache, writeCache } from "./cache.ts";
import type { Fetcher } from "./types.ts";
import { defaultUserAgent } from "./user-agent.ts";
import {
  type Resolver,
  UrlBlockedError,
  checkUrlSyntax,
  guardedFetch,
  isRedirectStatus,
} from "./url-guard.ts";

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;

const HOST_BLOCKLIST = new Set<string>([
  // Add hosts we know deliver malware-flagged or legally-risky content.
  // Kept small; users can extend via env WEBFETCH_BLOCKLIST.
]);

export class DownloadError extends Error {
  constructor(
    message: string,
    public readonly kind:
      | "too-large"
      | "bad-type"
      | "blocked-host"
      | "network"
      | "aborted"
      | "redirect",
  ) {
    super(message);
    this.name = "DownloadError";
  }
}

export interface PublicUrlCheck {
  ok: boolean;
  error: string;
}

export interface DownloadOptions {
  maxBytes?: number;
  cacheDir?: string;
  fetcher?: Fetcher;
  signal?: AbortSignal;
  allowNonImage?: boolean;
  userAgent?: string;
  maxRedirects?: number;
  /** DNS resolver override (tests). Defaults to the system resolver. */
  resolver?: Resolver;
}

export interface DownloadResult {
  bytes: Uint8Array;
  mime: string;
  sha256: string;
  cachedPath: string;
  width?: number;
  height?: number;
}

export async function downloadImage(
  url: string,
  opts: DownloadOptions = {},
): Promise<DownloadResult> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const fetcher = opts.fetcher;
  const cacheDir = opts.cacheDir ?? defaultCacheDir();

  // SECURITY (SA-010 / CWE-918): Reject non-http(s) schemes and private /
  // link-local hosts to prevent SSRF against internal services + cloud
  // metadata endpoints (e.g. 169.254.169.254). See docs/internal/SECURITY-AUDIT-REPORT.md.
  const publicUrl = assertPublicHttpUrl(url);
  if (!publicUrl.ok) throw new DownloadError(publicUrl.error, "blocked-host");
  const currentUrl = url;
  const host = safeHost(currentUrl);
  if (!host) throw new DownloadError(`invalid url: ${url}`, "network");
  if (HOST_BLOCKLIST.has(host)) throw new DownloadError(`host blocked: ${host}`, "blocked-host");
  for (const extra of (process.env.WEBFETCH_BLOCKLIST ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    if (host === extra || host.endsWith(`.${extra}`)) {
      throw new DownloadError(`host blocked by env: ${host}`, "blocked-host");
    }
  }

  const headers: Record<string, string> = {
    "User-Agent": opts.userAgent ?? defaultUserAgent(),
    Accept: "image/*,*/*;q=0.8",
  };

  let resp: Response;
  try {
    resp = await fetchWithValidatedRedirects(currentUrl, fetcher, {
      headers,
      signal: opts.signal,
      maxRedirects: opts.maxRedirects ?? 5,
      resolver: opts.resolver,
    });
  } catch (e) {
    if ((e as any)?.name === "AbortError") throw new DownloadError("aborted", "aborted");
    if (e instanceof DownloadError) throw e;
    throw new DownloadError(`fetch failed: ${(e as Error).message}`, "network");
  }
  if (!resp.ok) throw new DownloadError(`http ${resp.status}`, "network");

  const mime = (resp.headers.get("content-type") ?? "application/octet-stream")
    .split(";")[0]!
    .trim();
  if (!opts.allowNonImage && !mime.startsWith("image/")) {
    throw new DownloadError(`not an image: ${mime}`, "bad-type");
  }
  const declared = Number.parseInt(resp.headers.get("content-length") ?? "0", 10);
  if (declared && declared > maxBytes) {
    throw new DownloadError(`declared size ${declared} > max ${maxBytes}`, "too-large");
  }

  const reader = resp.body?.getReader();
  if (!reader) throw new DownloadError("no body", "network");
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new DownloadError(`body exceeded ${maxBytes} bytes`, "too-large");
    }
    chunks.push(value);
  }
  const bytes = concat(chunks, total);

  const sha256 = await sha(bytes);
  // Cache-key by hash to coalesce same-image-different-CDN duplicates.
  const existed = await readCache(sha256, cacheDir);
  const cachedPath = existed
    ? (await import("./cache.ts")).cachePath(sha256, cacheDir)
    : await writeCache(sha256, bytes, cacheDir);

  return { bytes, mime, sha256, cachedPath };
}

async function fetchWithValidatedRedirects(
  url: string,
  fetcher: Fetcher | undefined,
  opts: {
    headers: Record<string, string>;
    signal?: AbortSignal;
    maxRedirects: number;
    resolver?: Resolver;
  },
): Promise<Response> {
  let resp: Response;
  try {
    resp = await guardedFetch(
      url,
      { headers: opts.headers, signal: opts.signal },
      {
        fetcher,
        resolver: opts.resolver,
        maxRedirects: opts.maxRedirects,
        onHop: assertNotBlockedByEnv,
      },
    );
  } catch (e) {
    if (e instanceof UrlBlockedError) {
      throw new DownloadError(e.message, e.kind === "redirect-limit" ? "redirect" : "blocked-host");
    }
    throw e;
  }
  if (isRedirectStatus(resp.status)) {
    throw new DownloadError(`redirect ${resp.status} without location`, "redirect");
  }
  return resp;
}

function assertNotBlockedByEnv(url: string): void {
  const host = safeHost(url);
  if (!host) throw new DownloadError(`invalid url: ${url}`, "network");
  if (HOST_BLOCKLIST.has(host)) throw new DownloadError(`host blocked: ${host}`, "blocked-host");
  for (const extra of (process.env.WEBFETCH_BLOCKLIST ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    if (host === extra || host.endsWith(`.${extra}`)) {
      throw new DownloadError(`host blocked by env: ${host}`, "blocked-host");
    }
  }
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

async function sha(bytes: Uint8Array): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(h))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function safeHost(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * SA-010: synchronous URL check (scheme, credentials, internal hostnames and
 * IP literals). DNS-level checks and connection pinning happen in
 * guardedFetch() (see url-guard.ts); this is the fast pre-check.
 */
export function assertPublicHttpUrl(raw: string): PublicUrlCheck {
  const check = checkUrlSyntax(raw);
  return { ok: check.ok, error: check.error };
}
