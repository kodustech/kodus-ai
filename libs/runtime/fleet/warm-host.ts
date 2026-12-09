import { randomBytes } from 'crypto';

// A warm perRun host (docs/runtime/host-providers.md section 7.0.1): made ahead from an
// environment's ready template, bound to no Run, and bound to the first Run of that
// organization and environment that asks. Its key is `warm:<org>/<env>/<id>`; no Run's key
// and no setup's key equals it, so placement never offers the cell to anyone until the hub
// rebinds it to one Run's key.

const SEGMENT = '[^/\\s]{1,128}';
const WARM = new RegExp(`^warm:(${SEGMENT})/(${SEGMENT})/([a-f0-9]{12})$`);
// A Run's side key (base or PR, never `cold`: a cold confirmation must not start from a template's caches).
const BINDABLE_RUN = new RegExp(`^run:(${SEGMENT})/${SEGMENT}(?:/(?:base|pr))?$`);

// First-pass shard indices are 0..23 (recipe SUITE_LIMITS.shards). The listing, fresh and main hosts have independent reservations.
export const FIRST_PASS_SUITE_KEY_PATTERN = `^suite:(${SEGMENT})/${SEGMENT}/(?:[0-9]|1[0-9]|2[0-3])$`;
const FIRST_PASS_SUITE = new RegExp(FIRST_PASS_SUITE_KEY_PATTERN);

/** The pattern the hub accepts for a warm key (fleet registration tokens, host rebind). */
export const WARM_KEY_PATTERN = WARM.source;
/** The hub accepts only Run, split-side and first-pass suite keys as warm bind targets. */
export const WARM_BINDABLE_KEY_PATTERN = `(?:${BINDABLE_RUN.source}|${FIRST_PASS_SUITE_KEY_PATTERN})`;

export const newWarmKey = (organizationId: string, environmentId: string) => `warm:${organizationId}/${environmentId}/${randomBytes(6).toString('hex')}`;

export const isWarmKey = (key: string | null | undefined): key is string => !!key && WARM.test(key);

/** The organization and environment a warm key was made for; null when it is not a warm key. */
export function parseWarmKey(key: string): { organizationId: string; environmentId: string } | null {
    const m = WARM.exec(key);
    return m ? { organizationId: m[1], environmentId: m[2] } : null;
}

/**
 * Whether a warm host of `warmKey` may be bound to `runKey`: the same organization, and a Run's own key or its base or PR
 * side key (a pair split across hosts). First-pass suite shards also qualify. Listing, recovery, cold confirmations and setups keep their own hosts.
 */
export function mayBindWarm(warmKey: string, runKey: string): boolean {
    const w = parseWarmKey(warmKey);
    return !!w && (BINDABLE_RUN.exec(runKey) ?? FIRST_PASS_SUITE.exec(runKey))?.[1] === w.organizationId;
}

/** The host id of a warm host: its key's id, so a start retried names the same host. */
export const warmHostId = (key: string) => `host-warm-${key.slice(key.lastIndexOf('/') + 1)}`;
