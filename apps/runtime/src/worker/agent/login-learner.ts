import { BrowserExploreRequestSchema, type BrowserExploreRequest } from '@libs/runtime/contracts/browser-exploration';
import {
    LOGIN_PLACEHOLDER_ANYWHERE,
    LOGIN_SESSION_LIMITS,
    LoginScriptSchema,
    SessionOpenRequestSchema,
    loginPlaceholder,
    placeholderOf,
    type SessionFailureCode,
} from '@libs/runtime/contracts/login-session';
import type { EnvError, EnvironmentRuntime } from '@libs/runtime/environment';

import type { LoginScope, LoginScripts } from '../run/pg-login-scripts';
import { stableStepId } from '../run/step-id';

// The login learner (docs/runtime/environment-login.md "Learned login"): a short model loop on the BASE claim that writes a
// sign-in with placeholders. The model never holds a value: the prompt names the role, the path and the two placeholders;
// the cell swaps them in the machine; what comes back is masked and canary-checked before the model reads it.

/** Own budget, apart from the planner's: a login is learned once per recipe, not once per Run. */
export const LOGIN_LEARNER_LIMITS = { exploreRounds: 4, saveAttempts: 2 } as const;

/** One tool call of the model; the loop returns what the model reads next (text, already masked). */
export type LoginToolHandler = (tool: 'explore' | 'save_login', input: unknown) => Promise<string>;
/** The model loop through the product's model-turn gateway (task 'runtime.plan'); a test double in tests. */
export type LoginModelLoop = (prompt: string, handle: LoginToolHandler) => Promise<void>;

export interface LoginLearnerArgs {
    env: Pick<EnvironmentRuntime, 'exploreBrowser' | 'openSession'>;
    loop: LoginModelLoop;
    store: LoginScripts;
    scope: LoginScope;
    recipeDigest: string;
    baseClaimId: string;
    runId: string;
    attempt: number;
    /** The login path of the account (loginUrl): a path, not a secret. */
    loginPath: string;
    /** Masks every form of every known value and throws when a canary shows: applied to everything the model reads. */
    guard: (text: string) => string;
    log?: { info(o: Record<string, unknown>): void };
}
export type LoginLearned = { status: 'learned' } | { status: 'failed'; code: SessionFailureCode; step?: number } | { status: 'skipped'; reason: string };

export function loginPrompt(role: string, loginPath: string): string {
    return [
        `Learn how to sign in to the app as the test account "${role}". The sign-in page is at ${loginPath}.`,
        `You never see the account's values. Where the email goes, fill ${loginPlaceholder(role, 'email')}; where the password goes, fill ${loginPlaceholder(role, 'password')}.`,
        'A placeholder is only ever the whole value of a fill step. Never put it in a path, a selector, a key or another field.',
        `Tools: explore (a browser exploration; at most ${LOGIN_LEARNER_LIMITS.exploreRounds} rounds) to look at the page and try the form, then save_login {steps, signedIn} (at most ${LOGIN_LEARNER_LIMITS.saveAttempts} tries).`,
        'signedIn is a stable CSS selector that shows only once signed in.',
    ].join('\n');
}

/** Whether a request puts a placeholder anywhere but as the whole value of a fill of this role. */
export function explorePlaceholderProblem(role: string, request: unknown): string | undefined {
    const walk = (node: unknown, inFill: boolean): string | undefined => {
        if (typeof node === 'string') return LOGIN_PLACEHOLDER_ANYWHERE.test(node) ? 'a placeholder outside a fill value' : undefined;
        if (Array.isArray(node)) {
            for (const n of node) {
                const p = walk(n, false);
                if (p) return p;
            }
            return undefined;
        }
        if (node && typeof node === 'object') {
            for (const [key, value] of Object.entries(node)) {
                if (key === 'fill' && Array.isArray(value) && typeof value[1] === 'string') {
                    if (LOGIN_PLACEHOLDER_ANYWHERE.test(String(value[0]))) return 'a placeholder in a selector';
                    const named = placeholderOf(value[1]);
                    if (named) {
                        if (named.role !== role) return 'a placeholder of another role';
                        continue;
                    }
                    if (LOGIN_PLACEHOLDER_ANYWHERE.test(value[1])) return 'a placeholder must be the whole value of a fill';
                    continue;
                }
                const p = walk(value, inFill);
                if (p) return p;
            }
        }
        return undefined;
    };
    return walk(request, false);
}

export async function learnLogin(a: LoginLearnerArgs): Promise<LoginLearned> {
    const { env, scope } = a;
    if (!env.exploreBrowser || !env.openSession) {
        a.log?.info({ msg: 'login.learn.skipped', runId: a.runId, role: scope.role, reason: 'no_browser_or_session' });
        return { status: 'skipped', reason: 'no_browser_or_session' };
    }
    let explores = 0;
    let saves = 0;
    let last: LoginLearned = { status: 'failed', code: 'not_signed_in' };
    let done = false;
    const handle: LoginToolHandler = async (tool, input) => {
        if (done) return 'The login is already settled.';
        if (tool === 'explore') {
            if (explores >= LOGIN_LEARNER_LIMITS.exploreRounds) return 'No exploration rounds left: save_login now.';
            explores += 1;
            const problem = explorePlaceholderProblem(scope.role, input);
            if (problem) return `Refused: ${problem}.`;
            const parsed = BrowserExploreRequestSchema.safeParse(input);
            if (!parsed.success) return 'Refused: the exploration request is not valid.';
            // The learner explores signed out: a role here would start from a session that is not open yet.
            const { role: _role, ...rest } = parsed.data;
            const request: BrowserExploreRequest = rest;
            const r = await env.exploreBrowser!(a.baseClaimId, request, stableStepId(a.runId, a.attempt, `login:${scope.role}:explore:${explores}`));
            if ('code' in r && !('status' in r)) return `The exploration could not run (${(r as EnvError).code}).`;
            return a.guard(JSON.stringify(r)).slice(0, 12_000);
        }
        if (saves >= LOGIN_LEARNER_LIMITS.saveAttempts) return 'No save attempts left.';
        saves += 1;
        const script = LoginScriptSchema.safeParse(input);
        if (!script.success) return 'Refused: steps and signedIn do not form a valid sign-in.';
        const request = SessionOpenRequestSchema.safeParse({ role: scope.role, script: script.data, viewport: { width: 1280, height: 800 }, timeoutMs: LOGIN_SESSION_LIMITS.timeoutMs });
        if (!request.success) return `Refused: ${request.error.issues[0]?.message ?? 'not a valid sign-in'}.`;
        const opened = await env.openSession!(a.baseClaimId, request.data, stableStepId(a.runId, a.attempt, `login:${scope.role}:save:${saves}`));
        if ('status' in opened && opened.status === 'open') {
            await a.store.saveLearned(scope, a.recipeDigest, script.data);
            last = { status: 'learned' };
            done = true;
            return 'Signed in. Done.';
        }
        const failure = 'status' in opened ? { code: opened.code ?? 'runner_failed', step: opened.step } : { code: 'unavailable' as SessionFailureCode, step: undefined };
        last = { status: 'failed', code: failure.code, ...(failure.step !== undefined ? { step: failure.step } : {}) };
        return `The sign-in did not open: ${failure.code}${failure.step !== undefined ? ` at step ${failure.step}` : ''}. ${saves < LOGIN_LEARNER_LIMITS.saveAttempts ? 'Fix it and save again.' : 'No attempts left.'}`;
    };
    try {
        await a.loop(loginPrompt(scope.role, a.loginPath), handle);
    } catch (e) {
        // A canary or any failure of the loop: nothing is stored as learned; the Run goes on without this login.
        a.log?.info({ msg: 'login.learn.aborted', runId: a.runId, role: scope.role, error: e instanceof Error ? e.name : 'error' });
        last = { status: 'failed', code: 'runner_failed' };
    }
    if (last.status === 'failed') await a.store.markFailed(scope, a.recipeDigest, { code: last.code, ...(last.step !== undefined ? { step: last.step } : {}) });
    a.log?.info({ msg: 'login.learn.done', runId: a.runId, role: scope.role, status: last.status, ...(last.status === 'failed' ? { code: last.code } : {}) });
    return last;
}
