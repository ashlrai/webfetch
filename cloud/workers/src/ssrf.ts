/**
 * SSRF guard for the Worker routes. Delegates to webfetch-core's url-guard so
 * the Worker and the Node packages share one policy (scheme allowlist, no
 * credentials, internal hostnames, every non-public IPv4/IPv6 range, and
 * normalised decimal/octal/hex IP literals).
 *
 * Workers do not expose a DNS resolver, so post-resolution checks are not
 * possible here; Cloudflare egress cannot reach private networks, and
 * outbound fetches use guardedFetch() so every redirect hop is re-validated.
 */

import { checkUrlSyntax } from "webfetch-core";

export interface SsrfCheck {
  ok: boolean;
  error: string;
}

/**
 * Validate that a URL is an http(s) URL pointing at a public hostname. Returns
 * `{ ok: true }` on pass; `{ ok: false, error }` otherwise.
 */
export function assertPublicHttpUrl(raw: string): SsrfCheck {
  const check = checkUrlSyntax(raw);
  return { ok: check.ok, error: check.error };
}
