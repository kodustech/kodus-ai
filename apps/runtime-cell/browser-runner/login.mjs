// The environment's test-user login (docs/runtime/environment-login.md). The
// runner signs in once, in a throwaway context nothing records (no trace, no
// HAR, no video), and hands the signed-in storage state to the context that
// does record. Base and PR are therefore compared from the same signed-in
// state, and the typed credential never reaches a recorded artifact.
//
// The credential values arrive in the job (the worker read them from the
// environment's own variables); they are masked in everything the runner
// returns and in the recorded HAR, and a failure is named by a code, never
// by Playwright's message.

import { installNetworkGuard } from './network-guard.mjs';
import { tokenForms } from './privacy-mask.mjs';
import { checkLogin, LOGIN_KEYS, LOGIN_VALUE_MIN } from './login-check.mjs';

export { checkLogin, LOGIN_KEYS, LOGIN_VALUE_MIN };

export class LoginError extends Error {
    constructor(code) {
        super(`login failed: ${code}`);
        this.code = code;
    }
}

const forms = (v) => {
    const b64 = Buffer.from(v).toString('base64');
    return [v, encodeURIComponent(v), b64, b64.replace(/=+$/, ''), Buffer.from(v).toString('base64url')];
};

/** A masker for the login's values in every form a page or a header may carry them; the identity when there is no login. */
export function maskerOf(login, extra = [], tokens = []) {
    const values = [...(login ? [login.email, login.password] : []), ...extra];
    if (!values.length && !tokens.length) return (x) => x;
    const needles = values.flatMap(forms).filter(Boolean).sort((a, b) => b.length - a.length);
    // An email's local part ("admin"): masked as a whole token only, in any letter case, never inside a longer word or
    // next to a "/" (a URL path is not text a person reads). The same rule as the cell's redactor (Known.Token).
    const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tokenSource = [...new Set(tokens.filter(Boolean).flatMap(tokenForms))].sort((a, b) => b.length - a.length).map(escape).join('|');
    const tokenRe = tokenSource ? new RegExp('(?<![\\p{L}\\p{N}_/])(?:' + tokenSource + ')(?![\\p{L}\\p{N}_/])', 'giu') : undefined;
    const text = (s) => {
        let out = s;
        for (const n of needles) if (out.includes(n)) out = out.split(n).join('[redacted:login]');
        return tokenRe ? out.replace(tokenRe, '[redacted:login]') : out;
    };
    const deep = (v) => {
        if (typeof v === 'string') return text(v);
        if (Array.isArray(v)) return v.map(deep);
        if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), deep(x)]));
        return v;
    };
    return deep;
}

const SECRET_HEADERS = new Set(['cookie', 'set-cookie', 'authorization', 'proxy-authorization']);

/**
 * The cookie values the HAR's responses set, read before scrubHar blanks them: a cookie the app replaces or deletes before the
 * context ends is in no storage state, so the cell is told of it here, for its redactor only (never kept in the evidence).
 */
export function setCookieValuesOf(data) {
    let har;
    try {
        har = JSON.parse(Buffer.from(data).toString('utf8'));
    } catch {
        return [];
    }
    const out = new Set();
    for (const e of Array.isArray(har?.log?.entries) ? har.log.entries : []) {
        for (const c of Array.isArray(e?.response?.cookies) ? e.response.cookies : []) if (typeof c?.value === 'string' && c.value) out.add(c.value);
        for (const h of Array.isArray(e?.response?.headers) ? e.response.headers : []) {
            if (String(h?.name).toLowerCase() !== 'set-cookie' || typeof h.value !== 'string') continue;
            for (const line of h.value.split('\n')) {
                const [pair] = line.split(';');
                const at = pair.indexOf('=');
                const v = at < 0 ? '' : pair.slice(at + 1).trim().replace(/^"|"$/g, '');
                if (v) out.add(v);
            }
        }
    }
    return [...out].slice(0, 64);
}

/**
 * The HAR as it may be kept after a login: the session's cookies and authorization headers blanked, the login's values
 * masked wherever they appear (a form body, a URL). null when it is not a HAR this can read: the caller drops it.
 */
export function scrubHar(data, login, extra = [], tokens = []) {
    let har;
    try {
        har = JSON.parse(Buffer.from(data).toString('utf8'));
    } catch {
        return null;
    }
    const entries = har?.log?.entries;
    if (!Array.isArray(entries)) return null;
    const blank = (list) => (Array.isArray(list) ? list.map((h) => (SECRET_HEADERS.has(String(h?.name).toLowerCase()) ? { ...h, value: '[redacted]' } : h)) : list);
    for (const e of entries) {
        if (e?.request) {
            e.request.headers = blank(e.request.headers);
            e.request.cookies = [];
        }
        if (e?.response) {
            e.response.headers = blank(e.response.headers);
            e.response.cookies = [];
        }
    }
    return Buffer.from(JSON.stringify(maskerOf(login, extra, tokens)(har)));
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

/**
 * Signs in on a throwaway context of `browser` and returns its storage state, IndexedDB included. `options` are the context options the
 * recorded context uses minus the recording ones; `guard` is installNetworkGuard's settings, so the login page is held
 * to the same network policy, and the app's own redirect after the form is followed, as in a learned login (login-job.mjs).
 * A failure is a LoginError with a code, never the page's own message.
 */
export async function signIn({ browser, login, origin, options, guard, timeout, signedInTimeout = () => timeout, install = installNetworkGuard }) {
    const context = await browser.newContext(options);
    try {
        const net = await install(context, { origin, ...guard, followRedirects: true });
        const page = await context.newPage();
        net.bindPage(page);
        const step = async (code, fn) => {
            net.check();
            try {
                await fn();
            } catch {
                net.check();
                throw new LoginError(code);
            }
        };
        await step('login_page', () => page.goto(origin + login.path, { waitUntil: 'load', timeout }));
        await step('email_field', () => page.locator(login.emailSelector).first().fill(login.email, { timeout }));
        await step('password_field', () => page.locator(login.passwordSelector).first().fill(login.password, { timeout }));
        await step('submit', () => page.locator(login.submitSelector).first().click({ timeout }));
        await step('not_signed_in', () => page.locator(login.signedInSelector).first().waitFor({ state: 'visible', timeout: signedInTimeout() }));
        const state = await sessionState(context);
        net.retire();
        return state;
    } finally {
        await context.close().catch(() => {});
    }
}
