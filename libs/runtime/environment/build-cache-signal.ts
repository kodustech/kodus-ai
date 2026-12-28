import type { BuildSteps } from '@libs/runtime/protocol';

// What a boot's build cache did (claim.ready timing.buildSteps.buildCache, docs/runtime/build-cache.md "Signals"). Pure reading of
// the cell's report, shared by the hub's log, the setup record and the Run's alarm, so each says the same thing.

/** One entry per service built: `timing.buildSteps.buildCache`. */
export type BuildCacheReport = NonNullable<BuildSteps['buildCache']>;
type BuildCache = BuildCacheReport[number];

/** The entries of a report. A report from a cell is untrusted: anything that is not an array of objects reads as none. */
export function buildCacheEntries(report: BuildCacheReport | undefined): BuildCache[] {
    if (!Array.isArray(report)) return [];
    return report.filter((e) => !!e && typeof e === 'object');
}

/** A build ran for this entry (`input` none: nothing was built, so nothing was imported or exported). */
const built = (e: BuildCache) => e.input !== 'none';

/** The values an entry set holds of one field, in first-seen order, joined with `+` (never a service name: it is repository text). */
function valuesOf<K extends 'input' | 'imported' | 'exported'>(entries: BuildCache[], field: K): string | undefined {
    const seen = [...new Set(entries.map((e) => e[field]))];
    return seen.length ? seen.join('+') : undefined;
}

/** The report as log fields: each field's distinct values over the services. Empty when the cell sent none. */
export function buildCacheLogFields(report: BuildCacheReport | undefined): { buildCacheInput?: string; buildCacheImported?: string; buildCacheExported?: string; buildManifests?: string } {
    const entries = buildCacheEntries(report);
    if (!entries.length) return {};
    // The manifests digests (feature buildManifests) are a hash, never repository text; absent when no entry carries one.
    const manifests = [...new Set(entries.flatMap((e) => (e.manifests ? [e.manifests] : [])))];
    return {
        buildCacheInput: valuesOf(entries, 'input'),
        buildCacheImported: valuesOf(entries, 'imported'),
        buildCacheExported: valuesOf(entries, 'exported'),
        ...(manifests.length ? { buildManifests: manifests.join('+') } : {}),
    };
}

/**
 * A build that was asked to seed the cache (a default-branch setup or a template) whose export did not land, 'off'
 * included: the cache the next PR build needs was not saved. False when the cell said nothing or built nothing.
 */
export function cacheNotSaved(report: BuildCacheReport | undefined): boolean {
    return buildCacheEntries(report).some((e) => built(e) && e.exported !== 'landed');
}

/** A build that ran and imported nothing: the cache it was granted did not reach it (not_found, or never asked: off). */
export function cacheNotReaching(report: BuildCacheReport | undefined): boolean {
    return buildCacheEntries(report).some((e) => built(e) && (e.imported === 'not_found' || e.imported === 'off'));
}

/**
 * A claim the hub granted the build cache whose every build attached neither an import nor an export: the cell did not use
 * the image store. It skips a store the host cannot reach (apps/runtime-cell store_reach.go: a 3 s connect, said once per
 * 5 minutes), instead of waiting minutes on the builder's export retries.
 */
export function cacheStoreSkipped(report: BuildCacheReport | undefined): boolean {
    const builds = buildCacheEntries(report).filter(built);
    return builds.length > 0 && builds.every((e) => e.imported === 'off' && e.exported === 'off');
}

/** Why, when the claim was granted the cache and the cell used no image store (cacheStoreSkipped): Kodus's side, nothing for the user. */
export const CACHE_STORE_SKIPPED_DETAIL = "Kodus's image store could not be reached from the machine, so the build ran without it (nothing to change on your side)";

/** The words a setup step and a template log carry when the cache was not saved. */
export const CACHE_NOT_SAVED_DETAIL = 'the build cache was not saved';

/** Why, when the hub granted the claim no build cache (claim cacheGranted absent): the pool has no image store, or its grant failed. */
export const CACHE_NOT_GRANTED_DETAIL = 'the claim was granted no build cache (no image store on its pool, or the grant failed)';
