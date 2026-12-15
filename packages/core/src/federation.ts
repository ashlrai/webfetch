/**
 * Federation orchestrator.
 *
 * Runs providers in parallel with per-provider timeouts, collects structured
 * ProviderReports (no throw propagation — a single bad provider never fails
 * the federation), dedupes by URL, ranks via pick.ts, and returns.
 *
 * Design call: we *do not* short-circuit on "good enough". Agents tend to
 * want the full ranked list so they can present options. If you need a single
 * best pick, call `pickBest()` on the returned candidates.
 */

import { dedupeByUrl, dedupeImagesByPhash } from "./dedupe.ts";
import { buildFederationPhashAuditReport } from "./phash-analytics.ts";
import type { FederationPhashAuditReport } from "./phash-analytics.ts";
import { decayProviderCandidateConfidence } from "./perceptual-hash.ts";
import {
  emitProviderEvent,
  emitProviderSequenceEvent,
  getFederationDiagnostics,
} from "./federation-telemetry.ts";
import { getFederationRepairPlan } from "./federation-repair.ts";
import { buildAttribution } from "./license.ts";
import { rankAll } from "./pick.ts";
import { healthCheckProvider } from "./provider-health-check.ts";
import {
  ALL_PROVIDERS,
  DEFAULT_PROVIDERS,
  missingAuthMessage,
  missingProviderEnv,
} from "./providers/index.ts";
import { providerRegistry } from "./provider-registry.ts";
import { clusterCandidates } from "./semantic-clustering.ts";
import { clusterCandidatesBySemantic } from "./semantic-dedupe.ts";
import { recordScorecardEvent, selectProvidersForQuery } from "./provider-scorecard.ts";
import { recordProviderTimeout, recordProviderSuccess } from "./provider-degradation.ts";
import { predictCacheHits, recordCacheHitPrediction } from "./cache-analytics.ts";
import type {
  ClusterGroup,
  EarlyExitCriteria,
  ErrorKind,
  FederationRepairPlan,
  ImageCandidate,
  License,
  PhashDedupeResult,
  Provider,
  ProviderId,
  ProviderReport,
  SearchOptions,
  SearchResultBundle,
} from "./types.ts";
import type { SemanticDedupeResult } from "./semantic-dedupe.ts";

// ---------------------------------------------------------------------------
// Session-scoped timeout history (for degradedTimeoutMs)
// Maps ProviderId → number of timeouts in this process lifetime.
// Exported only for test reset; callers should not mutate directly.
// ---------------------------------------------------------------------------

const _timeoutHistory = new Map<ProviderId, number>();

/** Reset timeout history — intended for tests only. */
export function _resetTimeoutHistory(): void {
  _timeoutHistory.clear();
}

// ---------------------------------------------------------------------------
// Provider tier classification for providerQueueing
// Tier-1: CC0 / Public-Domain sources. Tier-2: everything else.
// ---------------------------------------------------------------------------

const TIER1_PROVIDERS = new Set<ProviderId>([
  "wikimedia",
  "openverse",
  "internet-archive",
  "smithsonian",
  "nasa",
  "met-museum",
  "library-of-congress",
  "wellcome-collection",
  "rawpixel",
  "burst",
]);

// ---------------------------------------------------------------------------
// License tier helpers for raceProviders / earlyExitCriteria
// ---------------------------------------------------------------------------

const CC0_LICENSES = new Set<License>(["CC0", "PUBLIC_DOMAIN"]);
const OPEN_LICENSES = new Set<License>(["CC0", "PUBLIC_DOMAIN", "CC_BY", "CC_BY_SA"]);
const SAFE_LICENSES = new Set<License>([
  "CC0",
  "PUBLIC_DOMAIN",
  "CC_BY",
  "CC_BY_SA",
  "UNSPLASH_LICENSE",
  "PEXELS_LICENSE",
  "PIXABAY_LICENSE",
]);

function licenseMatchesTier(
  license: License,
  tier: EarlyExitCriteria["tier"],
): boolean {
  if (tier === "any") return true;
  if (tier === "cc0") return CC0_LICENSES.has(license);
  if (tier === "open") return OPEN_LICENSES.has(license);
  if (tier === "safe") return SAFE_LICENSES.has(license);
  return false;
}

export async function searchImages(
  query: string,
  opts: SearchOptions = {},
): Promise<SearchResultBundle> {
  if (!query || query.trim().length === 0) {
    return { candidates: [], providerReports: [], warnings: ["empty query"] };
  }

  const piiWarning = looksLikePII(query) ? ["query looks like PII; review before use"] : [];

  const requested = opts.providers ?? DEFAULT_PROVIDERS;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  // -------------------------------------------------------------------------
  // Optional pre-flight health check — skips providers whose endpoints are down
  // -------------------------------------------------------------------------
  let activeProviders = requested;
  const skippedByHealth: ProviderReport[] = [];
  if (opts.healthCheck) {
    const checks = await Promise.all(
      requested.map((id) =>
        healthCheckProvider(id, { fetcher: opts.fetcher, timeoutMs: Math.min(timeoutMs, 8_000) }).catch(
          () => null,
        ),
      ),
    );
    const filtered: ProviderId[] = [];
    for (let i = 0; i < requested.length; i++) {
      const check = checks[i];
      if (check && check.status === "down") {
        skippedByHealth.push({
          provider: requested[i]!,
          ok: false,
          count: 0,
          timeMs: check.metrics.httpLatencyMs,
          skipped: "disabled",
          errorKind: "network",
          errorContext: {
            healthCheckStatus: check.status,
            reason: check.reason ?? "endpoint reported down",
          },
        });
      } else {
        filtered.push(requested[i]!);
      }
    }
    activeProviders = filtered;
  }

  if (opts.dryRun) {
    return {
      candidates: [],
      providerReports: [
        ...skippedByHealth,
        ...activeProviders.map((p) => ({
          provider: p,
          ok: true,
          count: 0,
          timeMs: 0,
        })),
      ],
      warnings: ["dryRun: no network calls made", ...piiWarning],
      ...(opts.clusterSimilar ? { candidateClusters: [] } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // providerChain override: when a pre-computed degradation chain is supplied,
  // use its primary list as the ordered provider set and append its fallback
  // list to opts.fallbackChain so they are attempted sequentially afterwards.
  // -------------------------------------------------------------------------
  if (opts.providerChain) {
    const chain = opts.providerChain;
    // Intersect with activeProviders (health-check may have removed some)
    const activeSet = new Set(activeProviders);
    const chainPrimary = chain.primary.filter((id) => activeSet.has(id));
    const chainFallback = chain.fallback.filter((id) => activeSet.has(id));
    // Re-assign activeProviders to the primary set; merge fallback into
    // opts.fallbackChain (chain fallback always appended after explicit chain)
    activeProviders = chainPrimary;
    // Merge: explicit fallbackChain first, then degradation fallback
    const existingFallback = opts.fallbackChain ?? [];
    opts = {
      ...opts,
      fallbackChain: [
        ...existingFallback.filter((id) => !chainFallback.includes(id)),
        ...chainFallback,
      ],
    };
  }

  // -------------------------------------------------------------------------
  // Secondary scorecard-based ordering (applied before providerPreference
  // so providerPreference can further re-sort the scorecard-ordered list).
  // Only active when no explicit providers list was given by the caller.
  // -------------------------------------------------------------------------
  let scorecardOrdered = activeProviders;
  if (!opts.providers && opts.scorecardSelection) {
    // When preferCachedProviders is requested, compute Bayesian cache-hit
    // predictions and pass them to selectProvidersForQuery for blended ranking.
    let cacheHitPredictions: Array<{ provider: ProviderId; rankScore: number }> | undefined;
    if (opts.preferCachedProviders) {
      cacheHitPredictions = predictCacheHits(query, activeProviders);
    }
    scorecardOrdered = selectProvidersForQuery(
      activeProviders,
      opts.licensePolicy ?? "safe-only",
      undefined,
      opts.scorecardSelection,
      cacheHitPredictions,
      opts.preferCachedProviders ?? false,
    );
  } else if (opts.preferCachedProviders) {
    // preferCachedProviders without scorecardSelection: still reorder using
    // predictions alone (no scorecard blend — pure cache-hit ordering).
    const predictions = predictCacheHits(query, activeProviders);
    if (predictions.length > 0) {
      const rankMap = new Map(predictions.map((p) => [p.provider, p.rankScore]));
      scorecardOrdered = [...activeProviders].sort((a, b) => {
        const sa = rankMap.get(a) ?? 0.5;
        const sb = rankMap.get(b) ?? 0.5;
        const diff = sb - sa;
        if (Math.abs(diff) > 1e-9) return diff;
        return activeProviders.indexOf(a) - activeProviders.indexOf(b);
      });
    }
  }

  // -------------------------------------------------------------------------
  // Priority ordering based on providerPreference
  // -------------------------------------------------------------------------
  const preference = opts.providerPreference ?? "default";
  const ordered = orderProviders(scorecardOrdered, preference, timeoutMs);

  // Emit a sequence event so telemetry can track dispatch order
  emitProviderSequenceEvent({
    query,
    dispatchOrder: ordered,
    preference,
    startedAt: Date.now(),
  });

  // -------------------------------------------------------------------------
  // Fallback chain: run chain providers sequentially with adaptive timeouts,
  // falling back on error/timeout. Non-chain providers run in parallel.
  // -------------------------------------------------------------------------
  const fallbackChain = opts.fallbackChain ?? [];
  const chainSet = new Set(fallbackChain);
  const parallelProviders = ordered.filter((id) => !chainSet.has(id));

  const reports: ProviderReport[] = [];
  const allResults: ImageCandidate[] = [];

  // -------------------------------------------------------------------------
  // Feature: providerQueueing — split >8 providers into two independent waves.
  // -------------------------------------------------------------------------
  if (opts.providerQueueing && parallelProviders.length > 8) {
    const wave1 = parallelProviders.filter((id) => TIER1_PROVIDERS.has(id));
    const wave2 = parallelProviders.filter((id) => !TIER1_PROVIDERS.has(id));
    const WAVE_BUDGET = 15_000;

    const wave1Results = await runWave(wave1, query, opts, WAVE_BUDGET, reports);
    allResults.push(...wave1Results);

    const wave2Results = await runWave(wave2, query, opts, WAVE_BUDGET, reports);
    allResults.push(...wave2Results);
  } else if (opts.raceProviders && opts.earlyExitCriteria) {
    // -----------------------------------------------------------------------
    // Feature: raceProviders — parallel with early-exit on N high-quality results.
    // -----------------------------------------------------------------------
    const raceResults = await raceProviders(parallelProviders, query, opts, timeoutMs, reports);
    allResults.push(...raceResults);
  } else {
    // Default: run parallel providers concurrently (original behaviour).
    const parallelResults = await Promise.all(
      parallelProviders.map((id) =>
        runProvider(id, query, opts, resolveTimeout(id, timeoutMs, opts), reports),
      ),
    );
    allResults.push(...parallelResults.flat());
  }

  // Run fallback chain sequentially — stop as soon as one succeeds
  for (const id of fallbackChain) {
    const chainTimeout = resolveTimeout(id, timeoutMs, opts);
    const out = await runProvider(id, query, opts, chainTimeout, reports);
    if (out.length > 0) {
      allResults.push(...out);
      break; // Got results — skip remaining fallbacks
    }
    // If the provider failed/timed-out, continue to the next in chain
  }

  // Apply phashResult confidence decay for providers that timed out during this
  // federation call. Each timed-out provider's candidates get a 15% confidence
  // reduction so downstream dedupe/pick ranks them behind non-degraded candidates.
  let flat = allResults;
  if (opts.degradedTimeoutMs) {
    for (const [providerId, timeoutCount] of _timeoutHistory) {
      if (timeoutCount > 0) {
        flat = decayProviderCandidateConfidence(flat, providerId);
      }
    }
  }
  const deduped = dedupeByUrl(flat);
  const ranked = rankAll(deduped, {
    licensePolicy: opts.licensePolicy ?? "safe-only",
    minWidth: opts.minWidth,
    minHeight: opts.minHeight,
  });

  // Attach pre-built attribution lines so model output can surface them.
  const enriched = ranked.map((c) => ({
    ...c,
    attributionLine:
      c.attributionLine ??
      buildAttribution({
        license: c.license,
        author: c.author,
        sourceName: prettySource(c.source),
        sourceUrl: c.sourcePageUrl,
        title: c.title,
      }),
  }));

  const warnings: string[] = [...piiWarning];
  if (enriched.some((c) => c.viaBrowserFallback)) {
    warnings.push("Results include browser-sourced fallback items. Verify ToS/license before use.");
  }
  // Providers the caller asked for by name but that can't run without a key:
  // say exactly which env var to set instead of silently returning nothing.
  if (opts.providers?.length) {
    const asked = new Set(opts.providers);
    for (const r of reports) {
      if (r.skipped === "missing-auth" && asked.has(r.provider) && r.error) warnings.push(r.error);
    }
  }
  if ((opts.licensePolicy ?? "safe-only") === "any") {
    warnings.push(
      "licensePolicy=any — UNKNOWN-licensed results included. Do not ship without clearing rights.",
    );
  }

  // -------------------------------------------------------------------------
  // Optional multi-provider pHash similarity deduplication (default ON).
  // Runs after license filtering + ranking so dedup happens on the best-ordered
  // candidate list. Controlled by opts.phashDedup (default true) and the
  // WEBFETCH_PHASH_DEDUP=0 environment variable.
  // -------------------------------------------------------------------------
  const phashDedupEnabled =
    opts.phashDedup !== false &&
    process.env.WEBFETCH_PHASH_DEDUP !== "0";

  let phashDedupeResult: PhashDedupeResult | undefined;
  let phashDedupedCandidates = enriched;
  if (phashDedupEnabled && enriched.length > 1) {
    phashDedupeResult = await dedupeImagesByPhash(enriched, opts.phashDedupOptions ?? {});
    phashDedupedCandidates = phashDedupeResult.dedupedCandidates as typeof enriched;
  }

  // -------------------------------------------------------------------------
  // Optional federation-wide pHash audit (opt-in via opts.phashFederationAudit)
  // Runs on the phash-deduped candidates so the audit sees the final set.
  // -------------------------------------------------------------------------
  let phashFederationAuditResult: FederationPhashAuditReport | undefined;
  if (opts.phashFederationAudit) {
    phashFederationAuditResult = buildFederationPhashAuditReport(
      query,
      phashDedupedCandidates,
      opts.phashFederationAuditOptions ?? {},
    );
  }

  // -------------------------------------------------------------------------
  // Optional post-ranking semantic clustering
  // -------------------------------------------------------------------------
  let candidateClusters: ClusterGroup[] | undefined;
  if (opts.clusterSimilar) {
    candidateClusters = clusterCandidates(phashDedupedCandidates, opts.clusteringOptions ?? {});
  }

  // -------------------------------------------------------------------------
  // Optional semantic deduplication (opt-in via opts.semanticDedupe)
  // When active, candidates is replaced with one representative per unique visual.
  // -------------------------------------------------------------------------
  let semanticDedupeResult: SemanticDedupeResult | undefined;
  let finalCandidates = phashDedupedCandidates;
  if (opts.semanticDedupe) {
    semanticDedupeResult = clusterCandidatesBySemantic(phashDedupedCandidates);
    // SemanticDedupeCandidate extends ImageCandidate; cast to the enriched shape.
    finalCandidates = semanticDedupeResult.allRepresentatives as typeof enriched;
  }

  // -------------------------------------------------------------------------
  // Optional federation repair plan (opt-in via opts.repairPlan)
  // -------------------------------------------------------------------------
  const allReports = [...skippedByHealth, ...reports];
  let repairPlan: FederationRepairPlan | undefined;
  if (opts.repairPlan) {
    repairPlan = getFederationRepairPlan({
      reports: allReports,
      candidates: finalCandidates,
      licensePolicy: opts.licensePolicy ?? "safe-only",
      timeoutMs: opts.timeoutMs ?? 15_000,
      requestedProviders: requested as ProviderId[],
    });
  }

  // -------------------------------------------------------------------------
  // Train the Bayesian cache-hit prediction model with actual outcomes.
  // We record the actual cache-hit fraction per provider so future calls to
  // predictCacheHits() improve over time — even when preferCachedProviders
  // was not requested (passive learning from every successful federation run).
  // -------------------------------------------------------------------------
  for (const report of allReports) {
    if (report.ok && report.count > 0) {
      // Determine whether the provider had any cache hits in this run.
      // We use the scorecard cacheHitFraction from the most recent event —
      // for now we approximate: if a provider returned results on its first
      // call, treat as potential cache hit (1 = hit, 0 = live-only).
      // A more precise signal is injected by providers that set cacheHitFraction.
      const actualHit = report.count > 0; // provider delivered results
      // We don't have per-candidate cacheHit data here; use result-presence as
      // a conservative proxy. The real per-candidate signal flows via
      // recordCacheHitPrediction calls from callers that know the full picture.
      recordCacheHitPrediction(query, report.provider, true, actualHit);
    }
  }

  return {
    candidates: finalCandidates,
    providerReports: allReports,
    warnings,
    ...(candidateClusters !== undefined ? { candidateClusters } : {}),
    ...(semanticDedupeResult !== undefined ? { semanticDedupeResult } : {}),
    ...(phashDedupeResult !== undefined ? { phashDedupeResult } : {}),
    ...(repairPlan !== undefined ? { repairPlan } : {}),
    ...(phashFederationAuditResult !== undefined ? { phashFederationAudit: phashFederationAuditResult } : {}),
  };
}

// ---------------------------------------------------------------------------
// Priority queue helpers
// ---------------------------------------------------------------------------

/**
 * Re-order providers according to the requested preference mode.
 * Uses the 5-min diagnostics window to compute health scores / latencies.
 */
function orderProviders(
  ids: ProviderId[],
  preference: "fastest" | "healthiest" | "default",
  _timeoutMs: number,
): ProviderId[] {
  if (preference === "default" || ids.length <= 1) return ids;

  const diag = getFederationDiagnostics();
  const statsMap = new Map(diag.providerStats.map((s) => [s.id, s]));

  if (preference === "healthiest") {
    return [...ids].sort((a, b) => {
      const sa = statsMap.get(a);
      const sb = statsMap.get(b);
      const scoreA = sa ? Math.max(0, 1 - sa.errorRate - (sa.saturated ? 0.5 : 0)) : 1;
      const scoreB = sb ? Math.max(0, 1 - sb.errorRate - (sb.saturated ? 0.5 : 0)) : 1;
      const diff = scoreB - scoreA;
      if (Math.abs(diff) > 1e-9) return diff;
      // Tie-break by latency
      return (sa?.avgLatencyMs ?? 0) - (sb?.avgLatencyMs ?? 0);
    });
  }

  // fastest: lowest latency first, no-data providers go after those with data
  return [...ids].sort((a, b) => {
    const sa = statsMap.get(a);
    const sb = statsMap.get(b);
    if (!sa && !sb) return 0;
    if (!sa) return 1;
    if (!sb) return -1;
    const latDiff = sa.avgLatencyMs - sb.avgLatencyMs;
    if (Math.abs(latDiff) > 0) return latDiff;
    // Tie-break by health score
    const scoreA = Math.max(0, 1 - sa.errorRate - (sa.saturated ? 0.5 : 0));
    const scoreB = Math.max(0, 1 - sb.errorRate - (sb.saturated ? 0.5 : 0));
    return scoreB - scoreA;
  });
}

/**
 * Compute the effective timeout for a provider when adaptiveTimeoutMs is enabled.
 *
 * Adaptive timeout = clamp(avgLatency * 2.5, minAdaptiveMs, timeoutMs).
 * Falls back to the global timeoutMs when no latency data is available.
 *
 * When `degradedTimeoutMs` is true, applies session-scoped penalties:
 *   - 1 recorded timeout  → 50% of the resolved budget.
 *   - 2+ recorded timeouts → returns -1 (signals: skip this provider).
 */
function resolveTimeout(
  id: ProviderId,
  globalTimeoutMs: number,
  opts: SearchOptions,
): number {
  // --- adaptive base ---
  let base = globalTimeoutMs;
  if (opts.adaptiveTimeoutMs) {
    const MIN_ADAPTIVE_MS = 2_000;
    const diag = getFederationDiagnostics();
    const stat = diag.providerStats.find((s) => s.id === id);
    if (stat && stat.avgLatencyMs > 0) {
      const adaptive = Math.round(stat.avgLatencyMs * 2.5);
      base = Math.min(globalTimeoutMs, Math.max(MIN_ADAPTIVE_MS, adaptive));
    }
  }

  // --- degraded timeout penalties ---
  if (opts.degradedTimeoutMs) {
    const timeouts = _timeoutHistory.get(id) ?? 0;
    if (timeouts >= 2) return -1; // skip entirely
    if (timeouts === 1) base = Math.round(base * 0.5);
  }

  return base;
}

// ---------------------------------------------------------------------------
// Feature: raceProviders — parallel dispatch with early-exit on N results.
// ---------------------------------------------------------------------------

/**
 * Run all `ids` in parallel. Return as soon as `earlyExitCriteria` is
 * satisfied (or all providers complete). Remaining in-flight requests are
 * aborted via a shared AbortController when the threshold is reached.
 */
async function raceProviders(
  ids: ProviderId[],
  query: string,
  opts: SearchOptions,
  timeoutMs: number,
  reports: ProviderReport[],
): Promise<ImageCandidate[]> {
  if (ids.length === 0) return [];

  const criteria = opts.earlyExitCriteria!;
  const sharedAbort = new AbortController();
  // Compose outer signal so callers can still cancel the whole federation.
  const outerSignal = opts.signal;
  const onOuterAbort = () => sharedAbort.abort();
  outerSignal?.addEventListener("abort", onOuterAbort);

  // Shared mutable accumulator guarded by simple counter checks (single-threaded JS).
  const collected: ImageCandidate[] = [];
  let qualifyingCount = 0;
  let settled = false;

  const raceOpts: SearchOptions = { ...opts, signal: sharedAbort.signal };

  const providerPromises = ids.map(async (id) => {
    const effectiveTimeout = resolveTimeout(id, timeoutMs, opts);
    if (effectiveTimeout === -1) {
      // Provider is degraded-skipped; report it.
      reports.push({
        provider: id,
        ok: false,
        count: 0,
        timeMs: 0,
        skipped: "disabled",
        errorKind: "timeout",
        errorContext: { degradedSkip: true, reason: "2+ session timeouts" },
      });
      return;
    }
    const results = await runProvider(id, query, raceOpts, effectiveTimeout, reports);
    collected.push(...results);
    // Count qualifying results and abort remaining if threshold met.
    if (!settled) {
      for (const c of results) {
        if (licenseMatchesTier(c.license, criteria.tier)) {
          qualifyingCount++;
        }
      }
      if (qualifyingCount >= criteria.count) {
        settled = true;
        sharedAbort.abort();
      }
    }
  });

  // Wait for all to settle (aborted providers resolve quickly via AbortError).
  await Promise.allSettled(providerPromises);
  outerSignal?.removeEventListener("abort", onOuterAbort);
  return collected;
}

// ---------------------------------------------------------------------------
// Feature: providerQueueing — two independent waves with separate budgets.
// ---------------------------------------------------------------------------

/**
 * Run a set of providers with an independent time budget.
 * If a provider's resolveTimeout returns -1 (degraded-skip), it is omitted.
 */
async function runWave(
  ids: ProviderId[],
  query: string,
  opts: SearchOptions,
  waveBudgetMs: number,
  reports: ProviderReport[],
): Promise<ImageCandidate[]> {
  if (ids.length === 0) return [];

  const waveAbort = new AbortController();
  const waveTimer = setTimeout(() => waveAbort.abort(), waveBudgetMs);
  const outerSignal = opts.signal;
  const onOuterAbort = () => waveAbort.abort();
  outerSignal?.addEventListener("abort", onOuterAbort);

  // Per-provider timeout is the caller-supplied timeoutMs (or the wave budget,
  // whichever is smaller). This ensures a slow provider in a wave cannot
  // exceed the global timeout budget even if the wave budget is larger.
  const perProviderTimeout = Math.min(opts.timeoutMs ?? waveBudgetMs, waveBudgetMs);
  const waveOpts: SearchOptions = { ...opts, signal: waveAbort.signal };

  try {
    const results = await Promise.all(
      ids.map((id) => {
        const effectiveTimeout = resolveTimeout(id, perProviderTimeout, opts);
        if (effectiveTimeout === -1) {
          reports.push({
            provider: id,
            ok: false,
            count: 0,
            timeMs: 0,
            skipped: "disabled",
            errorKind: "timeout",
            errorContext: { degradedSkip: true, reason: "2+ session timeouts" },
          });
          return Promise.resolve([] as ImageCandidate[]);
        }
        return runProvider(id, query, waveOpts, effectiveTimeout, reports);
      }),
    );
    return results.flat();
  } finally {
    clearTimeout(waveTimer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

async function runProvider(
  id: ProviderId,
  query: string,
  opts: SearchOptions,
  timeoutMs: number,
  reports: ProviderReport[],
): Promise<ImageCandidate[]> {
  // degradedTimeoutMs: skip providers with 2+ recorded timeouts (resolveTimeout
  // returns -1 for those, but runProvider may also be called directly from the
  // fallback chain — guard here too).
  if (timeoutMs === -1) {
    reports.push({
      provider: id,
      ok: false,
      count: 0,
      timeMs: 0,
      skipped: "disabled",
      errorKind: "timeout",
      errorContext: { degradedSkip: true, reason: "2+ session timeouts" },
    });
    return [];
  }
  // Prefer registry lookup (supports dynamically registered providers); fall
  // back to the static ALL_PROVIDERS map for callers that bypass the registry.
  const provider: Provider | undefined =
    providerRegistry.has(id) ? providerRegistry.get(id) : ALL_PROVIDERS[id];
  if (!provider) {
    reports.push({ provider: id, ok: false, count: 0, timeMs: 0, error: "unknown provider", errorKind: "network" });
    return [];
  }
  // Opt-in providers that weren't requested explicitly are never run (already
  // filtered out in DEFAULT_PROVIDERS, but guard anyway).
  if (provider.optIn && !(opts.providers ?? []).includes(id)) {
    reports.push({ provider: id, ok: false, count: 0, timeMs: 0, skipped: "not-enabled", errorKind: "network" });
    return [];
  }
  if (!providerCanRun(provider, opts)) {
    const missing = missingProviderEnv(id, opts.auth);
    const missingEnv = missing.length ? missing : (provider.auth?.env ?? []);
    reports.push({
      provider: id,
      ok: false,
      count: 0,
      timeMs: 0,
      skipped: "missing-auth",
      errorKind: "network",
      error: missingAuthMessage(id, missingEnv),
      errorContext: { missingEnv, ...(provider.auth?.signupUrl ? { signupUrl: provider.auth.signupUrl } : {}) },
    });
    return [];
  }

  const started = Date.now();
  // Per-provider timeout wired onto a dedicated AbortController so the global
  // signal (if any) composes with it.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const outerAbort = opts.signal;
  const onAbort = () => ctl.abort();
  outerAbort?.addEventListener("abort", onAbort);
  const providerOpts: SearchOptions = { ...opts, signal: ctl.signal };

  // Enforce the deadline here as well: a provider whose fetcher ignores
  // AbortSignal, or that is stuck in a rate-limit wait or a token request,
  // must not hold the whole federated search past timeoutMs.
  const deadline = new Promise<never>((_, reject) => {
    const fire = () => reject(new Error(`${id} timed out after ${timeoutMs}ms`));
    if (ctl.signal.aborted) fire();
    else ctl.signal.addEventListener("abort", fire, { once: true });
  });

  try {
    const out = await Promise.race([provider.search(query, providerOpts), deadline]);
    const elapsed = Date.now() - started;
    reports.push({ provider: id, ok: true, count: out.length, timeMs: elapsed, errorKind: "ok" });
    emitProviderEvent({
      providerId: id,
      startedAt: started,
      endedAt: started + elapsed,
      durationMs: elapsed,
      resultCount: out.length,
      ok: true,
      errorKind: "ok",
      payloadBytes: JSON.stringify(out).length,
    });
    // Record scorecard observation for this successful call.
    recordScorecardEvent(id, true, elapsed, out);
    // Update session-scoped degradation recovery counter.
    recordProviderSuccess(id);
    return out;
  } catch (e) {
    const elapsed = Date.now() - started;
    const msg = (e as Error).message ?? "unknown";
    const kind = classifyError(e, ctl.signal.aborted);
    const ctx = kind === "http-4xx" || kind === "http-5xx" ? extractHttpContext(e) : undefined;

    // Track timeouts for degradedTimeoutMs feature.
    if (kind === "timeout" && opts.degradedTimeoutMs) {
      _timeoutHistory.set(id, (_timeoutHistory.get(id) ?? 0) + 1);
    }
    // Always record session-scoped timeout for degradation routing.
    if (kind === "timeout") {
      recordProviderTimeout(id);
    }

    reports.push({
      provider: id,
      ok: false,
      count: 0,
      timeMs: elapsed,
      error: msg,
      errorKind: kind,
      ...(ctx ? { errorContext: ctx } : {}),
    });
    emitProviderEvent({
      providerId: id,
      startedAt: started,
      endedAt: started + elapsed,
      durationMs: elapsed,
      resultCount: 0,
      ok: false,
      errorKind: kind,
      errorMessage: msg,
      ...(ctx ? { errorContext: ctx } : {}),
      payloadBytes: 0,
    });
    // Record scorecard observation for this failed call.
    recordScorecardEvent(id, false, elapsed, []);
    return [];
  } finally {
    clearTimeout(timer);
    outerAbort?.removeEventListener("abort", onAbort);
  }
}

/** Map a caught error to a structured ErrorKind. */
function classifyError(e: unknown, timedOut: boolean): ErrorKind {
  if (timedOut) return "timeout";
  const msg = (e as Error)?.message ?? "";
  // HTTP errors surfaced by providers as Error with status embedded in message.
  // Convention: providers throw `new Error("HTTP 429 …")` etc.
  const statusMatch = msg.match(/\bHTTP\s+(\d{3})\b/i) ?? msg.match(/\bstatus[:\s]+(\d{3})\b/i);
  if (statusMatch) {
    const status = Number(statusMatch[1]);
    if (status === 429) return "rate-limited";
    if (status >= 400 && status < 500) return "http-4xx";
    if (status >= 500) return "http-5xx";
  }
  // Providers may also attach a .status property directly.
  const status = (e as any)?.status ?? (e as any)?.statusCode;
  if (typeof status === "number") {
    if (status === 429) return "rate-limited";
    if (status >= 400 && status < 500) return "http-4xx";
    if (status >= 500) return "http-5xx";
  }
  // JSON / schema parse failures.
  if (msg.includes("JSON") || msg.includes("parse") || msg.includes("unexpected token")) {
    return "decode";
  }
  return "network";
}

/** Pull HTTP status into errorContext when available. */
function extractHttpContext(e: unknown): Record<string, unknown> | undefined {
  const msg = (e as Error)?.message ?? "";
  const statusFromMsg = msg.match(/\bHTTP\s+(\d{3})\b/i)?.[1] ?? msg.match(/\bstatus[:\s]+(\d{3})\b/i)?.[1];
  const status = (e as any)?.status ?? (e as any)?.statusCode ?? (statusFromMsg ? Number(statusFromMsg) : undefined);
  return status !== undefined ? { httpStatus: status } : undefined;
}

function providerCanRun(provider: Provider, opts: SearchOptions): boolean {
  if (!provider.requiresAuth) return true;
  const req = provider.auth;
  if (!req || req.keys.length === 0) return true;
  return req.keys.every((key, index) => {
    const val = opts.auth?.[key];
    if (typeof val === "string" && val.length > 0) return true;
    const envName = req.env[index];
    return envName ? !!process.env[envName] : false;
  });
}

function prettySource(source: string): string {
  switch (source) {
    case "wikimedia":
      return "Wikimedia Commons";
    case "musicbrainz-caa":
      return "MusicBrainz Cover Art Archive";
    case "openverse":
      return "Openverse";
    case "unsplash":
      return "Unsplash";
    case "pexels":
      return "Pexels";
    case "pixabay":
      return "Pixabay";
    case "itunes":
      return "iTunes";
    case "spotify":
      return "Spotify";
    case "youtube-thumb":
      return "YouTube";
    case "brave":
      return "Brave Search";
    case "bing":
      return "Bing Image Search";
    case "serpapi":
      return "Google Images (via SerpAPI)";
    case "browser":
      return "Headless Browser (ToS-grey)";
    case "flickr":
      return "Flickr (CC)";
    case "internet-archive":
      return "Internet Archive";
    case "smithsonian":
      return "Smithsonian Open Access";
    case "nasa":
      return "NASA";
    case "met-museum":
      return "The Met";
    case "europeana":
      return "Europeana";
    case "library-of-congress":
      return "Library of Congress";
    case "wellcome-collection":
      return "Wellcome Collection";
    case "rawpixel":
      return "Rawpixel";
    case "burst":
      return "Burst (Shopify)";
    case "europeana-archival":
      return "Europeana Archival";
    default:
      return source;
  }
}

/**
 * Very light heuristic for PII detection in queries. Intentionally narrow —
 * we don't want to block the common case of "person name + photo".
 */
function looksLikePII(q: string): boolean {
  return /\b\d{3}-\d{2}-\d{4}\b|\b\d{16}\b|@[\w.-]+\.\w{2,}/.test(q);
}
