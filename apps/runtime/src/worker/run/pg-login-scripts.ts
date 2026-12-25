import type { Pool } from 'pg';

import { LearnedLoginSchema, SESSION_FAILURE_CODES, type LearnedLogin, type SessionFailureCode } from '@libs/runtime/contracts/login-session';

/**
 * A sign-in that began at $4 leaves a failure note written after it (by a newer attempt). Compared in milliseconds: $4 comes
 * back through a JS Date, so a note in the same millisecond as the start cannot be told apart from it and is cleared.
 */
const KEEPS_NOTE = "($4::timestamptz IS NOT NULL AND failure_code IS NOT NULL AND date_trunc('milliseconds', updated_at) > $4::timestamptz)";

/**
 * The row's last sign-in that worked is newer than an attempt that began at `since`, so that attempt's failure is over: a script
 * verified after it, or a session opened after it with the stored script (clearUnavailable and noteOpened move updated_at, and only while no
 * note is on the row is updated_at the time of a sign-in). `sameSignIn`: what a session opened with the stored script must share
 * with the attempt to say anything about it. A session in the same millisecond as `since` (see KEEPS_NOTE) does not end the
 * failure: base may open and the PR fail within one, and a failure kept by mistake costs one learning.
 */
const signedInSince = (row: string, since: string, sameSignIn = 'true') =>
    `(${since}::timestamptz IS NOT NULL AND (COALESCE(${row}.verified_at > ${since}::timestamptz, false) OR (${sameSignIn} AND ${row}.state = 'learned' AND ${row}.failure_code IS NULL AND date_trunc('milliseconds', ${row}.updated_at) > ${since}::timestamptz)))`;

/**
 * runtime.runtime_login_scripts (docs/runtime/environment-login.md "Learned login"): one learned sign-in per
 * (organization, environment, role); the latest verified one wins, and a failure under another recipe digest never replaces it. The script holds placeholders only, never a value. Written by the worker, read by the
 * product (the account row's state) with the read-only role.
 */
export interface LoginScripts {
    /** The learned script of the role for this recipe digest. Absent: missing, failed, stale or from another digest. */
    get(scope: LoginScope, recipeDigest: string): Promise<LearnedLogin | undefined>;
    /**
     * The database's clock. `since` below is read from here: `verified_at` is written with the database's `now()`, so a worker
     * whose own clock drifts must not decide which of two scripts is the newer. Absent (a store with no database): the caller
     * falls back to its own clock.
     */
    databaseTime?(): Promise<Date>;
    /**
     * `since`: when this learning began (databaseTime). A script verified by another Run after that moment is newer than this
     * one and stays (the later verified script wins, never the later writer).
     */
    saveLearned(scope: LoginScope, recipeDigest: string, script: LearnedLogin, since?: Date): Promise<void>;
    /** The cell could not read the account's credential (an account saved before its email moved to the vault): the script is fine, the account must be saved again. The screen shows it; the script stays in use. `since`: as in markFailed. */
    markUnavailable(scope: LoginScope, recipeDigest: string, since?: Date): Promise<void>;
    /**
     * A session opened with the stored script on both sides: any failure note on the learned row is over (an unreadable
     * credential, or a failure under another recipe digest), and the script counts as used (retention keeps a used script).
     */
    clearUnavailable(scope: LoginScope, since?: Date): Promise<void>;
    /**
     * The stored script signed in on base, whenever in the Run (a planner's rehearsal, the precheck, a replay after a reset): an
     * attempt that began before this no longer counts against it. A note on the row stays: only clearUnavailable, which saw
     * both sides, ends it, and until then an older failure still takes the script out (one more learning).
     */
    noteOpened(scope: LoginScope, recipeDigest: string): Promise<void>;
    /** A learning that gave up, or a replay that failed on base: the next Run learns again. */
    markFailed(scope: LoginScope, recipeDigest: string, failure: { code: SessionFailureCode; step?: number }, since?: Date): Promise<void>;
}
export interface LoginScope {
    organizationId: string;
    environmentId: string;
    role: string;
}

export class PgLoginScripts implements LoginScripts {
    constructor(private readonly pool: Pick<Pool, 'query'>) {}

    async get(scope: LoginScope, recipeDigest: string): Promise<LearnedLogin | undefined> {
        const r = await this.pool.query(
            `SELECT script FROM runtime.runtime_login_scripts
             WHERE organization_id = $1 AND environment_id = $2 AND role = $3 AND recipe_digest = $4 AND state = 'learned'`,
            [scope.organizationId, scope.environmentId, scope.role, recipeDigest],
        );
        const parsed = LearnedLoginSchema.safeParse(r.rows[0]?.script);
        return parsed.success ? parsed.data : undefined;
    }

    async databaseTime(): Promise<Date> {
        const r = await this.pool.query('SELECT clock_timestamp() AS now');
        return r.rows[0].now as Date;
    }

    async saveLearned(scope: LoginScope, recipeDigest: string, script: LearnedLogin, since?: Date): Promise<void> {
        await this.pool.query(
            `INSERT INTO runtime.runtime_login_scripts (organization_id, environment_id, role, recipe_digest, script, state, verified_at, updated_at)
             VALUES ($1, $2, $3, $4, $5::jsonb, 'learned', now(), now())
             ON CONFLICT (organization_id, environment_id, role) DO UPDATE
             SET recipe_digest = EXCLUDED.recipe_digest, script = EXCLUDED.script, state = 'learned', failure_code = NULL, failure_step = NULL, verified_at = now(), updated_at = now()
             WHERE $6::timestamptz IS NULL OR runtime.runtime_login_scripts.verified_at IS NULL OR runtime.runtime_login_scripts.verified_at <= $6::timestamptz`,
            [scope.organizationId, scope.environmentId, scope.role, recipeDigest, JSON.stringify(script), since ?? null],
        );
    }

    async markUnavailable(scope: LoginScope, recipeDigest: string, since?: Date): Promise<void> {
        // A learned row keeps its state and script: only the note is added. With no row, a failed one records it. A sign-in
        // that worked after `since` read the credential, so the older attempt's note is over.
        await this.pool.query(
            `INSERT INTO runtime.runtime_login_scripts (organization_id, environment_id, role, recipe_digest, state, failure_code, updated_at)
             VALUES ($1, $2, $3, $4, 'failed', 'credential_unavailable', now())
             ON CONFLICT (organization_id, environment_id, role) DO UPDATE
             SET failure_code = 'credential_unavailable', failure_step = NULL, updated_at = now()
             WHERE (runtime.runtime_login_scripts.state = 'learned' OR runtime.runtime_login_scripts.failure_code = 'credential_unavailable')
               AND NOT ${signedInSince('runtime.runtime_login_scripts', '$5')}`,
            [scope.organizationId, scope.environmentId, scope.role, recipeDigest, since ?? null],
        );
    }

    async clearUnavailable(scope: LoginScope, since?: Date): Promise<void> {
        // updated_at moves on every session that opened: retention counts a year from the last use, and the screen compares an
        // account's last save with it (a session that opened after the save is evidence for the account as it is now).
        // `since` (databaseTime, taken before the sign-in began): a failure noted after it comes from a newer attempt, and stays.
        // A kept note keeps its updated_at too, so updated_at stays the note's own time while a note is on the row (every
        // write that sets a note sets updated_at): a later sign-in that began after the note still clears it.
        await this.pool.query(
            `UPDATE runtime.runtime_login_scripts
             SET failure_code = CASE WHEN ${KEEPS_NOTE} THEN failure_code ELSE NULL END,
                 failure_step = CASE WHEN ${KEEPS_NOTE} THEN failure_step ELSE NULL END,
                 updated_at = CASE WHEN ${KEEPS_NOTE} THEN updated_at ELSE now() END
             WHERE organization_id = $1 AND environment_id = $2 AND role = $3 AND state = 'learned'`,
            [scope.organizationId, scope.environmentId, scope.role, since ?? null],
        );
    }

    async noteOpened(scope: LoginScope, recipeDigest: string): Promise<void> {
        await this.pool.query(
            `UPDATE runtime.runtime_login_scripts SET updated_at = now()
             WHERE organization_id = $1 AND environment_id = $2 AND role = $3 AND recipe_digest = $4 AND state = 'learned' AND failure_code IS NULL`,
            [scope.organizationId, scope.environmentId, scope.role, recipeDigest],
        );
    }

    async markFailed(scope: LoginScope, recipeDigest: string, failure: { code: SessionFailureCode; step?: number }, since?: Date): Promise<void> {
        if (!SESSION_FAILURE_CODES.includes(failure.code)) throw new Error('unknown login failure code');
        // The failed script stays out of get(): its state is 'failed'. The last good verified_at is kept. A failure under another
        // digest than the learned row's keeps that row's script, digest and state (the last verified script wins until a newer
        // one is verified), so two recipe digests alternating on one role never erase each other's working script; the failure
        // is still noted on the row, so the screen says the sign-in failed instead of "Signed in" while no Run of the current
        // recipe can sign in. A session that opens later clears the note (clearUnavailable). `since` (databaseTime, taken before
        // the attempt began): a sign-in that worked after it is newer than the attempt that failed, and the row stays as it is. A session under another
        // digest is no such sign-in: it says nothing of the recipe that failed.
        await this.pool.query(
            `INSERT INTO runtime.runtime_login_scripts AS s (organization_id, environment_id, role, recipe_digest, state, failure_code, failure_step, updated_at)
             VALUES ($1, $2, $3, $4, 'failed', $5, $6, now())
             ON CONFLICT (organization_id, environment_id, role) DO UPDATE
             SET recipe_digest = CASE WHEN s.state = 'learned' AND s.recipe_digest <> EXCLUDED.recipe_digest THEN s.recipe_digest ELSE EXCLUDED.recipe_digest END,
                 state = CASE WHEN s.state = 'learned' AND s.recipe_digest <> EXCLUDED.recipe_digest THEN 'learned' ELSE 'failed' END,
                 failure_code = EXCLUDED.failure_code, failure_step = EXCLUDED.failure_step, updated_at = now()
             WHERE NOT ${signedInSince('s', '$7', 's.recipe_digest = EXCLUDED.recipe_digest')}`,
            [scope.organizationId, scope.environmentId, scope.role, recipeDigest, failure.code, failure.step ?? null, since ?? null],
        );
    }
}
