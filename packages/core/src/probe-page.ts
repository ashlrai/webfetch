/**
 * Given a webpage URL, return all <img> candidates with dimensions inferred
 * from attributes and a heuristic license per image.
 */

import { assertPublicHttpUrl } from "./download.ts";
import { heuristicLicenseFromUrl } from "./license.ts";
import type { Fetcher, ImageCandidate } from "./types.ts";
import { defaultUserAgent } from "./user-agent.ts";
import { type Resolver, UrlBlockedError, guardedFetch } from "./url-guard.ts";

export interface ProbePageOptions {
  fetcher?: Fetcher;
  userAgent?: string;
  signal?: AbortSignal;
  /** Respect robots.txt — on by default. */
  respectRobots?: boolean;
  /** DNS resolver override (tests). Defaults to the system resolver. */
  resolver?: Resolver;
}

export async function probePage(
  url: string,
  opts: ProbePageOptions = {},
): Promise<{ page: string; images: ImageCandidate[]; warnings: string[] }> {
  const guard = { fetcher: opts.fetcher, resolver: opts.resolver };
  const ua = opts.userAgent ?? defaultUserAgent();
  const warnings: string[] = [];
  const publicUrl = assertPublicHttpUrl(url);
  if (!publicUrl.ok) throw new Error(publicUrl.error);

  if (opts.respectRobots !== false) {
    const robots = await robotsAllows(url, ua, guard, opts.signal);
    if (robots === "disallowed") {
      return { page: url, images: [], warnings: ["blocked by robots.txt"] };
    }
    if (robots === "unverified") {
      return {
        page: url,
        images: [],
        warnings: ["robots.txt could not be checked (too many redirects); page not fetched"],
      };
    }
  }

  const resp = await guardedFetch(
    url,
    { headers: { "User-Agent": ua, Accept: "text/html" }, signal: opts.signal },
    guard,
  );
  if (!resp.ok) throw new Error(`probe http ${resp.status}`);
  const html = await resp.text();
  return { page: url, images: extractImages(html, url), warnings };
}

export function extractImages(html: string, baseUrl: string): ImageCandidate[] {
  const out: ImageCandidate[] = [];
  const re = /<img\b[^>]*>/gi;
  for (const match of html.matchAll(re)) {
    const tag = match[0];
    const src = attr(tag, "src") ?? attr(tag, "data-src");
    if (!src) continue;
    const abs = resolveUrl(src, baseUrl);
    if (!abs) continue;
    const w = numAttr(tag, "width");
    const h = numAttr(tag, "height");
    const alt = attr(tag, "alt");
    const heur = heuristicLicenseFromUrl(abs);
    out.push({
      url: abs,
      width: w,
      height: h,
      source: "probe",
      sourcePageUrl: baseUrl,
      title: alt,
      license: heur.license,
      confidence: heur.confidence,
    });
  }
  // Also scrape OG images — often the editorial hero.
  const og = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(html);
  if (og?.[1]) {
    const abs = resolveUrl(og[1], baseUrl);
    if (abs && !out.some((c) => c.url === abs)) {
      const heur = heuristicLicenseFromUrl(abs);
      out.unshift({
        url: abs,
        source: "probe",
        sourcePageUrl: baseUrl,
        title: "og:image",
        license: heur.license,
        confidence: heur.confidence,
      });
    }
  }
  return out;
}

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name}=["']([^"']+)["']`, "i").exec(tag);
  return m ? m[1] : undefined;
}

function numAttr(tag: string, name: string): number | undefined {
  const v = attr(tag, name);
  if (!v) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : undefined;
}

function resolveUrl(src: string, base: string): string | null {
  try {
    return new URL(src, base).toString();
  } catch {
    return null;
  }
}

async function robotsAllows(
  url: string,
  ua: string,
  guard: { fetcher?: Fetcher; resolver?: Resolver },
  signal?: AbortSignal,
): Promise<"allowed" | "disallowed" | "unverified"> {
  try {
    const u = new URL(url);
    const resp = await guardedFetch(
      `${u.origin}/robots.txt`,
      { headers: { "User-Agent": ua }, signal },
      guard,
    );
    if (!resp.ok) return "allowed";
    const txt = await resp.text();
    // Very small robots parser: look for a section that disallows our path.
    const path = u.pathname || "/";
    const lines = txt.split(/\r?\n/);
    let active = false;
    for (const raw of lines) {
      const line = raw.split("#")[0]!.trim();
      if (!line) continue;
      const [k, v] = line.split(":").map((s) => s?.trim());
      if (!k || v === undefined) continue;
      if (k.toLowerCase() === "user-agent")
        active = v === "*" || ua.toLowerCase().includes(v.toLowerCase());
      if (active && k.toLowerCase() === "disallow" && v && path.startsWith(v)) return "disallowed";
    }
    return "allowed";
  } catch (e) {
    // A robots.txt chain longer than the redirect limit may still end in a
    // Disallow rule, so do not treat it as permission.
    if (e instanceof UrlBlockedError && e.kind === "redirect-limit") return "unverified";
    return "allowed"; // fail-open on robots fetch errors; we're not a crawler at scale
  }
}
