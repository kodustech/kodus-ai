import { randomUUID } from 'crypto';
import { BrowserExploreRequestSchema, type BrowserExploreRequest } from '@libs/runtime/contracts/browser-exploration';
import {
    LOGIN_PLACEHOLDER_ANYWHERE,
    LOGIN_SESSION_LIMITS,
    LoginScriptSchema,
    SessionOpenRequestSchema,
    loginPlaceholder,
    isLoginPathFailure,
    type SessionFailureCode,
} from '@libs/runtime/contracts/login-session';
import type { EnvError, EnvironmentRuntime } from '@libs/runtime/environment';

import type { LoginScope, LoginScripts } from '../run/pg-login-scripts';
import { stableStepId } from '../run/step-id';

/** The first `chars` of `text`, never ending on half a surrogate pair. */
const cutText = (text: string, chars: number) => {
    let end = Math.min(chars, text.length);
    if (end < text.length && end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    return text.slice(0, end);
};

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
    /** Applied to everything the model reads: throws when a canary shows. It cannot mask configured-login values (the worker holds none; the cell masks). */
    guard: (text: string) => string;
    log?: { info(o: Record<string, unknown>): void };
    /** The Run's stop and deadline: once aborted, no tool runs and nothing is stored. */
    signal?: AbortSignal;
}
export type LoginLearned = { status: 'learned' } | { status: 'failed'; code: SessionFailureCode; step?: number } | { status: 'skipped'; reason: string };

export function loginPrompt(role: string, loginPath: string): string {
    return [
        `Learn how to sign in to the app as the test account "${role}". The sign-in page is at ${loginPath}.`,
        `You never see the account's values. explore runs signed out and never fills the form: use it only to look at the page (goto, read the fields and buttons). In save_login, where the email goes, fill ${loginPlaceholder(role, 'email')}; where the password goes, fill ${loginPlaceholder(role, 'password')}.`,
        'A placeholder is only ever the whole value of a fill step of save_login. Never put it in an exploration, a path, a selector, a key or another field.',
        `Tools: explore (a browser exploration, no placeholders; at most ${LOGIN_LEARNER_LIMITS.exploreRounds} rounds) to look at the page, then save_login {steps, signedIn} (at most ${LOGIN_LEARNER_LIMITS.saveAttempts} tries); save_login is checked by signing in for real.`,
        'signedIn is a stable CSS selector that shows only once signed in.',
    ].join('\n');
}

/** Whether an exploration request carries a placeholder. The cell refuses one in an exploration (nothing is typed while exploring), so the worker refuses it first. */
export function explorePlaceholderProblem(_role: string, request: unknown): string | undefined {
    const walk = (node: unknown): boolean => {
        if (typeof node === 'string') return LOGIN_PLACEHOLDER_ANYWHERE.test(node);
        if (Array.isArray(node)) return node.some(walk);
        if (node && typeof node === 'object') return Object.entries(node).some(([k, v]) => walk(k) || walk(v));
        return false;
    };
    return walk(request) ? 'the exploration runs signed out: placeholders go only in save_login' : undefined;
}

export async function learnLogin(a: LoginLearnerArgs): Promise<LoginLearned> {
    const { env, scope } = a;
    if (!env.exploreBrowser || !env.openSession) {
        a.log?.info({ msg: 'login.learn.skipped', runId: a.runId, role: scope.role, reason: 'no_browser_or_session' });
        return { status: 'skipped', reason: 'no_browser_or_session' };
    }
    const startedAt = (await a.store.databaseTime?.()) ?? new Date();
    // This learning's own step ids: a resumed workflow learns again, and a step id the hub or the cell already saw is not run again.
    const learning = randomUUID();
    let explores = 0;
    let saves = 0;
    // No save at all (the model gave up, or answered with no tool call) is no failure of the sign-in: nothing is marked.
    let last: LoginLearned = { status: 'skipped', reason: 'no_script' };
    let done = false;
    // Why the loop was stopped from inside a tool: a canary, the Run's stop or any error. The model loop (AI SDK) turns a throw
    // in a tool into a tool result the model reads, so a tool never throws: it records the cause, settles the login and
    // answers a fixed text (never the error's), and the learner reads the cause once the loop returns.
    let stopped: unknown;
    const STOPPED = 'Stopped: the login cannot go on.';
    const act: LoginToolHandler = async (tool, input) => {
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
            const r = await env.exploreBrowser!(a.baseClaimId, request, stableStepId(a.runId, a.attempt, `login:${scope.role}:${learning}:explore:${explores}`));
            if ('code' in r && !('status' in r)) return `The exploration could not run (${(r as EnvError).code}).`;
            return cutText(a.guard(JSON.stringify(r)), 12_000);
        }
        if (saves >= LOGIN_LEARNER_LIMITS.saveAttempts) return 'No save attempts left.';
        saves += 1;
        const script = LoginScriptSchema.safeParse(input);
        if (!script.success) return 'Refused: steps and signedIn do not form a valid sign-in.';
        const request = SessionOpenRequestSchema.safeParse({ role: scope.role, script: script.data, viewport: { width: 1280, height: 800 }, timeoutMs: LOGIN_SESSION_LIMITS.timeoutMs });
        if (!request.success) return `Refused: ${request.error.issues[0]?.message ?? 'not a valid sign-in'}.`;
        const opened = await env.openSession!(a.baseClaimId, request.data, stableStepId(a.runId, a.attempt, `login:${scope.role}:${learning}:save:${saves}`));
        if ('status' in opened && opened.status === 'open') {
            // The Run may have stopped while the session opened: nothing it learned after that is saved.
            a.signal?.throwIfAborted();
            await a.store.saveLearned(scope, a.recipeDigest, script.data, startedAt);
            last = { status: 'learned' };
            done = true;
            return 'Signed in. Done.';
        }
        const failure = 'status' in opened ? { code: opened.code ?? 'runner_failed', step: opened.step } : { code: 'unavailable' as SessionFailureCode, step: undefined };
        last = { status: 'failed', code: failure.code, ...(failure.step !== undefined ? { step: failure.step } : {}) };
        // The cell could not read the account's credential: no script would change that, so the model is not asked again.
        if (failure.code === 'credential_unavailable') {
            done = true;
            return 'The account\'s credential could not be read. Stop.';
        }
        return `The sign-in did not open: ${failure.code}${failure.step !== undefined ? ` at step ${failure.step}` : ''}. ${saves < LOGIN_LEARNER_LIMITS.saveAttempts ? 'Fix it and save again.' : 'No attempts left.'}`;
    };
    const handle: LoginToolHandler = async (tool, input) => {
        if (stopped === undefined && a.signal?.aborted) stopped = a.signal.reason ?? new Error('aborted');
        if (stopped !== undefined) {
            done = true;
            return STOPPED;
        }
        if (done) return 'The login is already settled.';
        try {
            return await act(tool, input);
        } catch (e) {
            stopped = e;
            done = true;
            return STOPPED;
        }
    };
    try {
        await a.loop(loginPrompt(scope.role, a.loginPath), handle);
    } catch (e) {
        stopped ??= e;
    }
    if (stopped !== undefined) {
        // A canary, the Run's stop or any failure of the loop: nothing more is stored; the Run goes on without this login.
        a.log?.info({ msg: 'login.learn.aborted', runId: a.runId, role: scope.role, error: stopped instanceof Error ? stopped.name : 'error' });
        // `last` is set inside the tools (a closure): read it as the union, not as its initial value.
        if ((last as LoginLearned).status !== 'learned') last = { status: 'failed', code: 'runner_failed' };
    }
    if (last.status === 'failed') {
        // Only a failure of the sign-in itself says the script is wrong; an unreadable credential is the account's to fix, and a timeout or an unavailable runner says nothing.
        if (last.code === 'credential_unavailable') await a.store.markUnavailable(scope, a.recipeDigest);
        else if (isLoginPathFailure(last.code)) await a.store.markFailed(scope, a.recipeDigest, { code: last.code, ...(last.step !== undefined ? { step: last.step } : {}) }, startedAt);
    }
    a.log?.info({ msg: 'login.learn.done', runId: a.runId, role: scope.role, status: last.status, ...(last.status === 'failed' ? { code: last.code } : {}) });
    return last;
}
