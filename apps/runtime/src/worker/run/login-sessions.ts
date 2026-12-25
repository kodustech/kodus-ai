import { randomUUID } from 'crypto';

import { isLoginPathFailure, sessionRequestOf } from '@libs/runtime/contracts/login-session';
import type { EnvironmentRuntime } from '@libs/runtime/environment';

import type { LoginScope, LoginScripts } from './pg-login-scripts';
import type { RunRoles } from './probe-roles';
import { stableStepId } from './step-id';

/**
 * Login roles in a Run: the opener signs a claim in as a role with the role's stored script (no model). `precheckLogins` signs
 * every used role in on BOTH claims before the replay rounds; a role that fails on either side is withheld on both (one side
 * signed in and the other not would read as a regression), and a failure on base marks the script stale so the next Run learns
 * again. After each machine.reset the cell has dropped the session; RunRoles.prepare opens it again, on that claim, through the same opener.
 */
export function attachLoginSessions(a: {
    roles: RunRoles;
    scripts: LoginScripts;
    scope: Omit<LoginScope, 'role'>;
    recipeDigest: string;
    /** The script is judged on base: only a session that opens there says it works. */
    baseClaimId: string;
    runId: string;
    attempt: number;
    log?: { info(o: Record<string, unknown>): void };
}): void {
    a.roles.attachSessions(async (env, claimId, role, stepId) => {
        // The database's time before the sign-in is tried: a script another Run verifies meanwhile is newer than this failure.
        const at = (await a.scripts.databaseTime?.()) ?? new Date();
        const failed = (code: string, step?: number) => ({ ok: false as const, code, at, ...(step !== undefined ? { step } : {}) });
        const script = await a.scripts.get({ ...a.scope, role }, a.recipeDigest);
        if (!script || !env.openSession) return failed('unavailable');
        const request = sessionRequestOf(role, script);
        if (!request.success) return failed('placeholder_refused');
        // Every sign-in is its own step: a resumed workflow signs in again (safe: no data changes), and the hub and the cell keep a
        // step id once, so a repeated id would be refused (hub) or acknowledged without running (cell) instead of signing in.
        const r = await env.openSession(claimId, request.data, stableStepId(a.runId, a.attempt, `login:${role}:${claimId}:${stepId}:${randomUUID()}`));
        if ('status' in r && r.status === 'open') {
            if (claimId === a.baseClaimId)
                await a.scripts.noteOpened({ ...a.scope, role }, a.recipeDigest).catch((e: unknown) => {
                    // The session is open whatever the store says; at worst an older failure costs one more learning.
                    a.log?.info({ msg: 'login.session.not_recorded', runId: a.runId, role, error: e instanceof Error ? e.name : 'error' });
                });
            return { ok: true };
        }
        return 'status' in r ? failed(r.code ?? 'runner_failed', r.step) : failed('unavailable');
    });
}

/** Notes a sign-in that failed on base: the sign-in's own failures send the next Run back to learning; an unreadable credential is for the screen (the account must be saved again). */
async function noteFailure(scripts: LoginScripts, scope: LoginScope, recipeDigest: string, failure: { code: string; step?: number }, since: Date): Promise<void> {
    if (failure.code === 'credential_unavailable') await scripts.markUnavailable(scope, recipeDigest, since);
    else if (isLoginPathFailure(failure.code)) await scripts.markFailed(scope, recipeDigest, { code: failure.code as never, ...(failure.step !== undefined ? { step: failure.step } : {}) }, since);
}

/**
 * The accounts whose sign-in failed on base while the Run was planned and that the plan then dropped: no precheck reads them, so
 * without this a script the app outgrew would stay the learned one.
 */
export async function noteDroppedLogins(a: { roles: RunRoles; used: readonly string[]; scripts: LoginScripts; scope: Omit<LoginScope, 'role'>; recipeDigest: string }): Promise<void> {
    for (const role of a.roles.sessionRoleNames()) {
        const failure = a.used.includes(role) ? undefined : a.roles.sessionFailureOf(role);
        if (failure?.at) await noteFailure(a.scripts, { ...a.scope, role }, a.recipeDigest, failure, failure.at);
    }
}

export async function precheckLogins(a: {
    env: Pick<EnvironmentRuntime, 'openSession'>;
    roles: RunRoles;
    used: readonly string[];
    claims: { base: string; pr: string };
    scripts: LoginScripts;
    scope: Omit<LoginScope, 'role'>;
    recipeDigest: string;
    runId: string;
    attempt: number;
    log?: { info(o: Record<string, unknown>): void };
    /** The Run was stopped or reached its deadline: no role after it is signed in (the replay that follows stops there too). */
    stopped?: () => boolean;
}): Promise<Array<{ role: string; code: string; step?: number }>> {
    const failures: Array<{ role: string; code: string; step?: number }> = [];
    const known = new Set(a.roles.sessionRoleNames());
    for (const role of new Set(a.used)) {
        if (!known.has(role)) continue;
        if (a.stopped?.()) {
            a.log?.info({ msg: 'login.precheck.stopped', runId: a.runId, role });
            break;
        }
        // The database's time before the sign-in is tried: a script another Run verifies meanwhile is newer than this failure.
        const attemptStarted = (await a.scripts.databaseTime?.()) ?? new Date();
        const base = await a.roles.ensureSession(a.env, a.claims.base, role, 'precheck');
        const pr = await a.roles.ensureSession(a.env, a.claims.pr, role, 'precheck');
        if (base.ok && pr.ok) {
            // A withhold from before the script existed (the planner's recon tried the role before learning) no longer holds.
            a.roles.liftSession(role);
            await a.scripts.clearUnavailable({ ...a.scope, role }, attemptStarted);
            continue;
        }
        const bad = !base.ok ? base : pr;
        if (!('code' in bad)) continue;
        a.roles.withholdSession(role, bad);
        failures.push({ role, code: bad.code, ...(bad.step !== undefined ? { step: bad.step } : {}) });
        // A failure on the base side: the saved script no longer signs in; the next Run learns again. Counted from the failed
        // side's own start (`at`): base may have signed in, and been recorded, just before the PR side failed.
        if (!base.ok || bad.code === 'credential_unavailable') await noteFailure(a.scripts, { ...a.scope, role }, a.recipeDigest, bad, bad.at ?? attemptStarted);
        a.log?.info({ msg: 'login.session.withheld', runId: a.runId, role, code: bad.code });
    }
    return failures;
}
