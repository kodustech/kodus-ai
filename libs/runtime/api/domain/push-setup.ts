import type { EnvironmentSetupRecord } from '@libs/runtime/run/environment-setup';

// A push to an environment's default branch sets the environment up again (docs/runtime/fork-from-checkpoint.md R6):
// the template is rebuilt and a main baseline suite run is requested for that commit. These are its rules; the use
// case is application/default-branch-push-setup.service.ts.

export const RUNTIME_PUSH_SETUP_LEDGER = Symbol.for('RuntimeApi.PushSetupLedger');
export const RUNTIME_PUSH_SETUP_CONFIG = Symbol.for('RuntimeApi.PushSetupConfig');

/**
 * Setups a default-branch push may start per environment per UTC day, when API_RUNTIME_PUSH_SETUP_DAILY_LIMIT does not
 * say: no limit (a number no day reaches). An environment sets up once at a time and takes the newest commit next, so
 * pushes in a row still share a setup.
 */
export const DEFAULT_PUSH_SETUP_DAILY_LIMIT = 1_000_000;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The least time between two setups a push starts: the day's allowance spread over the day (12 a day: one every 2 hours; with no limit, none).
 * A repository that pushes to main all day spent the allowance by mid-morning, and its template then fell behind main
 * until the next UTC day; spaced, it is at most this far behind. Null when the push trigger is off.
 */
export function pushSetupSpacingMs(dailyLimit: number): number | null {
    return dailyLimit > 0 ? Math.floor(DAY_MS / dailyLimit) : null;
}

/**
 * An environment nothing used for this long is set up again by pushes at most once per this long; one in use follows every push.
 * A repository that merges every few minutes had its environment built for each merge with nobody testing on it, and one left
 * further behind than this makes the first pull request after a quiet time build what main changed.
 */
export const PUSH_SETUP_IDLE_MS = 3 * 60 * 60 * 1000;

/** When the environment's latest setup was asked for, whichever asked it (a push, or "Set up again"), in ms; undefined when never. */
export function latestSetupAskedAt(productSetupRequestedAt: string | undefined, record: Pick<EnvironmentSetupRecord, 'requestedAt'> | null): number | undefined {
    const at = [productSetupRequestedAt, record?.requestedAt].map((iso) => (iso ? Date.parse(iso) : NaN)).filter(Number.isFinite);
    return at.length ? Math.max(...at) : undefined;
}

/** A setup no worker has touched for this long no longer holds a push back (a lost command must not block pushes for good). */
export const PUSH_SETUP_STALE_MS = 2 * 60 * 60 * 1000;

export interface PushSetupConfig {
    /** Setups per environment per UTC day, at most one per pushSetupSpacingMs; 0 turns the push trigger off. A manual "Set up again" never counts. */
    dailyLimit: number;
}

export interface PushSetupKey {
    organizationId: string;
    environmentId: string;
}

export type PushSetupClaim =
    | { status: 'none' }
    /** The pending commit is now this setup's, and today's count went up by one. */
    | { status: 'claimed'; sha: string; spentToday: number }
    /** Today's allowance was already used: the pending commit is dropped, nothing is counted. */
    | { status: 'budget_spent'; sha: string; spentToday: number };

/**
 * `runtime_push_setups` (product Postgres): per environment, the newest commit pushed that no setup has taken yet
 * (coalescing: a later push replaces an earlier one) and how many setups the pushes started today.
 */
export interface PushSetupLedger {
    /** The newest pushed commit of the environment; replaces an older pending one. */
    markPending(key: PushSetupKey, sha: string, at: Date): Promise<void>;
    /** Takes the pending commit for a setup and spends one of today's, in one atomic step. */
    claim(key: PushSetupKey, at: Date, dailyLimit: number): Promise<PushSetupClaim>;
    /** Gives the commit back (the setup request failed); a newer pending commit is never overwritten. */
    restorePending(key: PushSetupKey, sha: string, at: Date): Promise<void>;
    /** Drops the pending commit, only if it is still `sha`. */
    clearPending(key: PushSetupKey, sha: string): Promise<void>;
    /** Environments with a pending commit, the oldest first, without the ones in `seen` (environment ids). */
    listPending(limit: number, seen?: readonly string[]): Promise<Array<PushSetupKey & { sha: string }>>;
}

/** What the product knows of the environment's setup: its own state, and the worker's latest record. */
export interface SetupInFlightFacts {
    productState: 'setup_requested' | 'active';
    setupRequestedAt?: string;
    record: Pick<EnvironmentSetupRecord, 'state' | 'requestedAt' | 'updatedAt' | 'sha' | 'workspace'> | null;
}

/**
 * Whether a setup of the environment is queued or running. Queued: the product asked after the worker's latest
 * record began, and the worker has not written one since. Running: the record says `setting_up`. Either goes stale
 * after PUSH_SETUP_STALE_MS without a sign of life. A request is answered by any setup that ended after it was
 * made, whichever request that setup carried: two setups of one environment that raced left the older request's
 * record last, and the product kept reading its newer request as still waiting for up to PUSH_SETUP_STALE_MS.
 */
export function isSetupInFlight(f: SetupInFlightFacts, now: Date): boolean {
    const fresh = (iso: string | undefined) => !!iso && now.getTime() - Date.parse(iso) < PUSH_SETUP_STALE_MS;
    if (f.record?.state === 'setting_up' && fresh(f.record.updatedAt)) return true;
    if (f.productState !== 'setup_requested' || !f.setupRequestedAt) return false;
    const answered = f.record && (Date.parse(f.record.requestedAt) >= Date.parse(f.setupRequestedAt) || (f.record.state !== 'setting_up' && Date.parse(f.record.updatedAt) >= Date.parse(f.setupRequestedAt)));
    return !answered && fresh(f.setupRequestedAt);
}

/** The commit the setup record booted this repository at: the primary's `sha`, a member's from the workspace. */
export function setupShaOf(record: SetupInFlightFacts['record'], repositoryId: string, isPrimary: boolean): string | undefined {
    if (!record) return undefined;
    if (isPrimary) return record.sha;
    return record.workspace?.find((w) => w.repositoryId === repositoryId)?.sha;
}
