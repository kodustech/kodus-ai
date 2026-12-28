/**
 * Web feature flag inventory. Mirrors the runtime keys handled by
 * libs/feature-gate. Only flags that are actively gated on the web side
 * belong here. Stale flags (token-usage-page, code-review-dry-run, etc.)
 * are removed from code along with their gates; new flags must have a
 * matching `release/features.yaml` entry.
 */
export const FEATURE_FLAGS = {
    githubEnterpriseServerPat: "github-enterprise-server-pat",
    /** "Kodus as a provider" (prepaid credits) — private alpha. Gates the
     *  discovery copy only; the API hides the provider itself. */
    kodusProvider: "kodus-provider",
    /** Deterministic evidence (CI checks + scanners) — beta. Gates the
     *  settings section; the pipeline gates the feature itself and fails
     *  closed, so without this the toggles save but nothing would run. */
    deterministicEvidence: "deterministic-evidence",
    conditionalPrApproval: "conditional-pr-approval",
    /** Kody Runtime — released by the org's release track (alpha) and
     *  licensed (Teams/Enterprise), not a flag service. On: open. Released
     *  without a license: `kodyRuntimeLocked` (nav padlock, locked preview).
     *  Otherwise hidden; the API answers 404 to both closed states. */
    kodyRuntime: "kody-runtime",
    /** Deep scan — private alpha. Gates the menu entry, the page and its
     *  routing card; the API refuses the scans themselves. */
    deepScan: "deep-scan",
    /** Ultra review — alpha, by release track. Gates its mode option, its
     *  models row and its command switch; the API refuses it outside. */
    ultraReview: "ultra-review",
} as const;

export type FeatureFlagKey = (typeof FEATURE_FLAGS)[keyof typeof FEATURE_FLAGS];

/**
 * Whether a nav entry, palette page or tab behind `flag` is shown: always
 * without a flag, else only when the org's flag (from the app layout) is on.
 * Flags not loaded, or a check that failed, hide it.
 */
export const isReleasedTo = (
    flag: keyof typeof FEATURE_FLAGS | undefined,
    flags: LayoutFeatureFlags,
): boolean => !flag || flags[flag] === true;

/**
 * The flags the app layout hands to the client: one per catalog flag, plus
 * the locked state of a paid feature that is released to the org without a
 * license (shown with a padlock instead of hidden).
 */
export type LayoutFeatureFlags = Partial<
    Record<keyof typeof FEATURE_FLAGS, boolean | undefined>
> & {
    kodyRuntimeLocked?: boolean;
};

/** The catalog flags that have a locked state, and the field that holds it. */
const LOCKED_STATE: Partial<
    Record<keyof typeof FEATURE_FLAGS, "kodyRuntimeLocked">
> = {
    kodyRuntime: "kodyRuntimeLocked",
};

/**
 * Whether an entry behind `flag` is shown with a padlock: the feature is
 * released to the org but not licensed to it. Never when it is open.
 */
export const isLockedFor = (
    flag: keyof typeof FEATURE_FLAGS | undefined,
    flags: LayoutFeatureFlags,
): boolean => {
    if (!flag || flags[flag] === true) return false;
    const locked = LOCKED_STATE[flag];
    return !!locked && flags[locked] === true;
};

/**
 * Whether a nav entry or palette page behind `flag` is listed at all: open,
 * or locked (with a padlock). Hidden otherwise.
 */
export const isListedTo = (
    flag: keyof typeof FEATURE_FLAGS | undefined,
    flags: LayoutFeatureFlags,
): boolean => isReleasedTo(flag, flags) || isLockedFor(flag, flags);
