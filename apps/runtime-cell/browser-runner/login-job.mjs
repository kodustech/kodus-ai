// Learned login, runner side (docs/runtime/environment-login.md "Learned login"). The cell hands over a script whose
// placeholders it already swapped for the account's values. The steps play on a context nothing records (no video, no
// trace, no HAR); what comes out is the storage state (IndexedDB included) and, when the app's own frontend sent one
// after the last fill, the last usable Authorization header value it sent by the time the signed-in selector shows (a
// guest token sent at submit gives way to the session's), never Basic client credentials nor an empty or "null" token.
// A failure is a code, never the page's own message. The context follows a redirect to the app's own origin, through
// the guard again; one anywhere else stops the sign-in at its step.

import { installNetworkGuard, NetworkPolicyError } from './network-guard.mjs';
import { checkNetwork } from './service-routes.mjs';
import { JobError } from './job-error.mjs';
import { GOTO_TIMEOUT_MS } from './steps.mjs';

export const LOGIN_FAILURE_CODES = ['credential_unavailable', 'placeholder_refused', 'login_page', 'field_missing', 'not_a_password_field', 'step_failed', 'not_signed_in', 'timeout', 'runner_failed', 'unavailable'];
const MAX_STEPS = 12;
const KINDS = ['goto', 'click', 'fill', 'press', 'waitFor'];

export class SessionLoginError extends Error {
    constructor(code, step) {
        super(`session failed: ${code}`);
        this.code = code;
        this.step = step;
    }
}

export function checkLoginJob(raw) {
    const keys = Object.keys(raw ?? {}).sort().join(',');
    if (!['mode,network,origin,script,secretFills,timeoutMs,viewport', 'mode,origin,script,secretFills,timeoutMs,viewport'].includes(keys)) throw new JobError('invalid login job');
    const network = checkNetwork(raw.network);
    let url;
    try { url = new URL(raw.origin); } catch { throw new JobError('invalid login origin'); }
    if (url.protocol !== 'http:' || url.hostname !== 'app.kody.internal' || url.username || url.password || url.origin !== raw.origin) throw new JobError('invalid login origin');
    const { steps, signedIn } = raw.script ?? {};
    if (!Array.isArray(steps) || steps.length < 2 || steps.length > MAX_STEPS || typeof signedIn !== 'string' || !signedIn) throw new JobError('invalid login script');
    for (const s of steps) {
        const ks = Object.keys(s ?? {});
        if (ks.length !== 1 || !KINDS.includes(ks[0])) throw new JobError('invalid login step');
        if (ks[0] === 'fill' ? !(Array.isArray(s.fill) && s.fill.length === 2 && s.fill.every((x) => typeof x === 'string')) : typeof s[ks[0]] !== 'string') throw new JobError('invalid login step');
    }
    if (!('goto' in steps[0])) throw new JobError('a sign-in starts with goto');
    const fills = raw.secretFills;
    if (!Array.isArray(fills) || fills.length > MAX_STEPS) throw new JobError('invalid secret fills');
    for (const f of fills) {
        if (!Number.isInteger(f?.step) || !steps[f.step] || !('fill' in steps[f.step]) || !['email', 'password'].includes(f.field)) throw new JobError('invalid secret fill');
    }
    if (!Number.isInteger(raw.timeoutMs) || raw.timeoutMs < 1000 || raw.timeoutMs > 60000) throw new JobError('invalid login timeout');
    const v = raw.viewport;
    if (!Number.isInteger(v?.width) || !Number.isInteger(v?.height)) throw new JobError('invalid login viewport');
    return { mode: 'login', origin: raw.origin, network, script: { steps, signedIn }, secretFills: fills, viewport: v, timeoutMs: raw.timeoutMs };
}

/** The storage state's bound with IndexedDB, in UTF-8 bytes: the cell reads a session.json of at most 1 MiB (browser/login.go). */
export const MAX_STATE_WITH_INDEXEDDB = 768 * 1024;

/**
 * The context's storage state with IndexedDB (Firebase Auth keeps its signed-in user there). When an app's IndexedDB
 * would not fit what the cell reads, its largest databases (an offline cache) are left out one by one until it fits, so
 * the small database that holds the signed-in user stays beside the cookies and localStorage.
 */
export async function sessionState(context) {
    const state = await context.storageState({ indexedDB: true });
    const bytes = (v) => Buffer.byteLength(JSON.stringify(v), 'utf8');
    const databases = (state.origins ?? []).flatMap((o) => (o.indexedDB ?? []).map((db) => ({ o, db, size: bytes(db) })));
    databases.sort((a, b) => b.size - a.size);
    for (const { o, db } of databases) {
        if (bytes(state) <= MAX_STATE_WITH_INDEXEDDB) break;
        o.indexedDB = o.indexedDB.filter((d) => d !== db);
    }
    return state;
}

/** A session credential the frontend sent: a scheme and a token (or a bare token), never Basic, never an empty one. */
export function usableAuthorization(value) {
    if (typeof value !== 'string') return false;
    const m = /^\s*(\S+)(\s+([\s\S]*))?$/.exec(value);
    if (!m || /^basic$/i.test(m[1])) return false;
    // A bare scheme ("Bearer ") is no credential; a bare token is one.
    const token = m[2] === undefined ? (/^(bearer|token|jwt)$/i.test(m[1]) ? '' : m[1]) : m[3].trim();
    return !/^(null|undefined|false|\[object object\])?$/i.test(token);
}

/** What a field must be before a secret is typed into it. */
async function checkField(locator, field, timeout) {
    let info;
    try {
        info = await locator.evaluate((el) => ({ tag: el.tagName.toLowerCase(), type: (el.getAttribute('type') ?? '').toLowerCase() }), undefined, { timeout });
    } catch {
        return 'field_missing';
    }
    if (info.tag !== 'input') return field === 'password' ? 'not_a_password_field' : 'field_missing';
    if (field === 'password') return info.type === 'password' ? undefined : 'not_a_password_field';
    return ['email', 'text', ''].includes(info.type) ? undefined : 'field_missing';
}

/** Plays the sign-in; returns { storageState, authorization? }. Throws SessionLoginError. */
export async function runLogin(job, { chromium, now = Date.now, install = installNetworkGuard } = {}) {
    const started = now();
    const remaining = () => job.timeoutMs - (now() - started);
    const secret = new Map(job.secretFills.map((f) => [f.step, f.field]));
    let browser;
    try {
        const host = new URL(job.origin).hostname;
        browser = await chromium.launch({
            chromiumSandbox: false,
            timeout: Math.max(1, remaining()),
            args: ['--disable-dev-shm-usage', `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${host}`, '--disable-background-networking', '--disable-component-update', '--disable-default-apps', '--disable-sync', '--no-first-run', '--disable-features=Translate,OptimizationHints,MediaRouter,LocalNetworkAccessChecks'],
        });
        const context = await browser.newContext({ viewport: job.viewport, deviceScaleFactor: 1, locale: 'en-US', timezoneId: 'UTC', serviceWorkers: 'block', acceptDownloads: false });
        // A denial ends the step it happens in at once (a redirect off the claim), instead of at the step's timeout.
        let onDenied;
        const denial = new Promise((_, reject) => { onDenied = (category) => reject(new NetworkPolicyError(category)); });
        denial.catch(() => {});
        const guarded = (p) => Promise.race([p, denial]);
        const net = await install(context, { origin: job.origin, network: job.network, remaining, followRedirects: true, onDenied });
        const page = await context.newPage();
        net.bindPage(page);
        let afterLastFill = false;
        // The last usable value the frontend sent by the time the signed-in selector shows: a guest or pre-login token
        // the app sends at submit is replaced by the session's own.
        let authorization;
        let taken = false;
        page.on('request', (req) => {
            if (!afterLastFill || taken) return;
            let sameOrigin = false;
            try { sameOrigin = new URL(req.url()).origin === job.origin; } catch { /* not a URL */ }
            const value = sameOrigin ? req.headers?.()['authorization'] : undefined;
            if (usableAuthorization(value)) authorization = value;
        });
        const lastFill = job.script.steps.map((s, i) => ('fill' in s ? i : -1)).filter((i) => i >= 0).pop();
        const timeout = () => Math.max(1, Math.min(GOTO_TIMEOUT_MS, remaining()));
        for (const [i, s] of job.script.steps.entries()) {
            net.check();
            if (remaining() <= 0) throw new SessionLoginError('timeout', i);
            try {
                if ('goto' in s) {
                    await guarded(page.goto(job.origin + s.goto, { waitUntil: 'load', timeout: timeout() }));
                } else if ('click' in s) {
                    await guarded(page.locator(s.click).first().click({ timeout: timeout() }));
                } else if ('press' in s) {
                    await page.keyboard.press(s.press);
                } else if ('waitFor' in s) {
                    await guarded(page.locator(s.waitFor).first().waitFor({ state: 'visible', timeout: timeout() }));
                } else {
                    const locator = page.locator(s.fill[0]).first();
                    const field = secret.get(i);
                    if (field) {
                        const bad = await checkField(locator, field, timeout());
                        if (bad) throw new SessionLoginError(bad, i);
                    }
                    await locator.fill(s.fill[1], { timeout: timeout() });
                    if (i === lastFill) afterLastFill = true;
                }
            } catch (e) {
                if (e instanceof SessionLoginError) throw e;
                const code = 'goto' in s ? 'login_page' : 'fill' in s ? 'field_missing' : 'step_failed';
                try { net.check(); } catch (denial) {
                    // A redirect out of the claim (another host, https) stops the sign-in at this step: a code the
                    // maintainer can act on, never runner_failed.
                    if (denial instanceof NetworkPolicyError && (denial.category === 'redirect' || denial.category === 'login_redirect')) throw new SessionLoginError(code, i);
                    throw denial;
                }
                throw new SessionLoginError(code, i);
            }
        }
        try {
            await guarded(page.locator(job.script.signedIn).first().waitFor({ state: 'visible', timeout: Math.max(1, Math.min(GOTO_TIMEOUT_MS, remaining())) }));
        } catch {
            try { net.check(); } catch (denial) {
                // The last step navigated off the claim (a redirect elsewhere): the sign-in stops there.
                if (denial instanceof NetworkPolicyError && (denial.category === 'redirect' || denial.category === 'login_redirect')) throw new SessionLoginError('not_signed_in', job.script.steps.length - 1);
                throw denial;
            }
            throw new SessionLoginError('not_signed_in');
        }
        // IndexedDB too: Firebase Auth keeps its signed-in user there, and a session without it would play signed out.
        taken = true;
        const storageState = await sessionState(context);
        await net.finish();
        return { storageState, ...(authorization ? { authorization } : {}) };
    } finally {
        await browser?.close().catch(() => {});
    }
}
