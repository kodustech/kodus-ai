// node --test apps/runtime-cell/browser-runner/ (no browser: fakes).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkLoginJob, runLogin, SessionLoginError } from './login-job.mjs';
import { parseRunnerJob } from './runner-job.mjs';
import { JobError } from './job-error.mjs';

const EMAIL = 'qa@example.test';
const PASSWORD = 'synthetic-pass-0001';
const ORIGIN = 'http://app.kody.internal:3000';
const base = (extra = {}) => ({
    mode: 'login', origin: ORIGIN, viewport: { width: 800, height: 600 }, timeoutMs: 30000, signedIn: undefined,
    script: { steps: [{ goto: '/login' }, { fill: ['#email', EMAIL] }, { fill: ['#password', PASSWORD] }, { click: 'button' }], signedIn: '#menu' },
    secretFills: [{ step: 1, field: 'email' }, { step: 2, field: 'password' }], ...extra,
});
const job = (extra) => { const j = base(extra); delete j.signedIn; return j; };

// A fake chromium: elements by selector, each with a tag and type; records what was typed and what the context was given.
function fakeChromium({ elements, signedIn = true, requests = [] }) {
    const calls = { typed: [], contextOptions: undefined, closed: false };
    const handlers = {};
    const page = {
        on: (ev, fn) => { handlers[ev] = fn; },
        goto: async () => {},
        keyboard: { press: async () => {} },
        locator: (sel) => ({ first: () => ({
            evaluate: async () => { if (!elements[sel]) throw new Error('none'); return elements[sel]; },
            fill: async (v) => { if (!elements[sel]) throw new Error('none'); calls.typed.push(v); },
            click: async () => { for (const r of requests) handlers.request?.(r); },
            waitFor: async () => { if (sel === '#menu' && !signedIn) throw new Error('never'); },
        }) }),
    };
    const context = { newPage: async () => page, storageState: async (opts) => { calls.storageOptions = opts; return { cookies: [{ name: 's', value: 'v', domain: 'app.kody.internal' }], origins: [] }; } };
    return { calls, chromium: { launch: async () => ({ newContext: async (o) => { calls.contextOptions = o; return context; }, close: async () => { calls.closed = true; } }) } };
}
const install = async () => ({ check() {}, bindPage() {}, async finish() {} });
const req = (url, authorization) => ({ url: () => url, headers: () => (authorization ? { authorization } : {}) });
const inputs = { '#email': { tag: 'input', type: 'email' }, '#password': { tag: 'input', type: 'password' } };

test('a script is checked closed: placeholders are already swapped, secretFills point at fills', () => {
    assert.equal(checkLoginJob(job()).mode, 'login');
    assert.equal(parseRunnerJob(job()).mode, 'login');
    for (const bad of [job({ extra: 1 }), job({ secretFills: [{ step: 0, field: 'email' }] }), job({ secretFills: [{ step: 1, field: 'token' }] }), job({ origin: 'http://evil.example' }), job({ script: { steps: [{ fill: ['#a', 'b'] }, { click: 'x' }], signedIn: '#m' } })])
        assert.throws(() => checkLoginJob(bad), JobError);
});

test('it signs in on a context nothing records and returns the storage state and the last Authorization sent by the time it is signed in', async () => {
    const { chromium, calls } = fakeChromium({ elements: inputs, requests: [req(ORIGIN + '/early'), req('http://other.example/x', 'Bearer other'), req(ORIGIN + '/api/me', 'Bearer tok-1'), req(ORIGIN + '/api/x', 'Bearer tok-2')] });
    const out = await runLogin(checkLoginJob(job()), { chromium, install });
    assert.equal(out.authorization, 'Bearer tok-2');
    assert.equal(out.storageState.cookies[0].name, 's');
    assert.deepEqual(calls.typed, [EMAIL, PASSWORD]);
    for (const recording of ['recordVideo', 'recordHar', 'trace']) assert.ok(!(recording in calls.contextOptions), recording);
    assert.ok(calls.closed);
});

test('no Authorization sent: only the state', async () => {
    const { chromium } = fakeChromium({ elements: inputs, requests: [req(ORIGIN + '/api/me')] });
    assert.equal((await runLogin(checkLoginJob(job()), { chromium, install })).authorization, undefined);
});

test('the password is refused into a field that is not a password input, and nothing is typed', async () => {
    for (const el of [{ tag: 'input', type: 'text' }, { tag: 'textarea', type: '' }]) {
        const { chromium, calls } = fakeChromium({ elements: { ...inputs, '#password': el } });
        await assert.rejects(runLogin(checkLoginJob(job()), { chromium, install }), (e) => e instanceof SessionLoginError && e.code === 'not_a_password_field' && e.step === 2);
        assert.deepEqual(calls.typed, [EMAIL]);
    }
});

test('the email is refused into a checkbox, and a missing field is field_missing', async () => {
    let f = fakeChromium({ elements: { ...inputs, '#email': { tag: 'input', type: 'checkbox' } } });
    await assert.rejects(runLogin(checkLoginJob(job()), { chromium: f.chromium, install }), (e) => e.code === 'field_missing' && e.step === 1);
    assert.deepEqual(f.calls.typed, []);
    f = fakeChromium({ elements: { '#password': inputs['#password'] } });
    await assert.rejects(runLogin(checkLoginJob(job()), { chromium: f.chromium, install }), (e) => e.code === 'field_missing' && e.step === 1);
});

test('a signed-in selector that never shows is not_signed_in, and the error carries no page text or value', async () => {
    const { chromium } = fakeChromium({ elements: inputs, signedIn: false });
    await assert.rejects(runLogin(checkLoginJob(job()), { chromium, install }), (e) => {
        assert.equal(e.code, 'not_signed_in');
        assert.ok(!JSON.stringify([e.message, e.code]).includes(PASSWORD));
        return true;
    });
});

test('an exploration job may carry an open session, and only a well-formed one', () => {
    const request = { steps: [{ goto: '/' }], viewport: { width: 800, height: 600 }, timeoutMs: 20000 };
    const state = { cookies: [], origins: [] };
    assert.deepEqual(parseRunnerJob({ mode: 'explore', origin: ORIGIN, request, storageState: state }).storageState, state);
    assert.throws(() => parseRunnerJob({ mode: 'explore', origin: ORIGIN, request, storageState: { cookies: 1 } }), JobError);
    assert.equal(parseRunnerJob({ mode: 'explore', origin: ORIGIN, request }).storageState, undefined);
});

// The sign-in request goes out before any session exists: an interceptor sends "Bearer null", an OAuth password grant
// sends the client's Basic credentials. Neither is the session; the first usable value after them is.
test('the Authorization kept is the session\'s: never a guest token sent before it, Bearer null, an empty token or Basic client credentials', async () => {
    const { chromium, calls } = fakeChromium({ elements: inputs, requests: [req(ORIGIN + '/api/guest', 'Bearer guest-token-0001'), req(ORIGIN + '/api/me', 'Bearer real-token-0001'), req(ORIGIN + '/api/login', 'Bearer null'), req(ORIGIN + '/oauth/token', 'Basic Y2xpZW50OnNlY3JldA=='), req(ORIGIN + '/api/x', 'Bearer undefined'), req(ORIGIN + '/api/y', 'Bearer ')] });
    const out = await runLogin(checkLoginJob(job()), { chromium, install });
    assert.equal(out.authorization, 'Bearer real-token-0001');
    assert.deepEqual(calls.storageOptions, { indexedDB: true }, 'the state keeps IndexedDB (Firebase Auth)');
});

test('an IndexedDB too large for the cell loses its largest database, and the signed-in user stays', async () => {
    const { sessionState, MAX_STATE_WITH_INDEXEDDB } = await import('./login-job.mjs');
    const auth = { name: 'firebaseLocalStorageDb', stores: [{ name: 'firebaseLocalStorage', records: [{ value: { uid: 'synthetic-uid-0001' } }] }] };
    const big = { cookies: [{ name: 's', value: 'v' }], origins: [{ origin: ORIGIN, localStorage: [], indexedDB: [auth, { name: 'cache', stores: [{ name: 'x', records: [{ value: 'x'.repeat(MAX_STATE_WITH_INDEXEDDB) }] }] }] }] };
    const asked = [];
    const out = await sessionState({ storageState: async (o) => { asked.push(o); return structuredClone(big); } });
    assert.deepEqual(out, { cookies: [{ name: 's', value: 'v' }], origins: [{ origin: ORIGIN, localStorage: [], indexedDB: [auth] }] });
    assert.deepEqual(asked, [{ indexedDB: true }]);
    const fits = { cookies: [], origins: [{ origin: ORIGIN, localStorage: [], indexedDB: [auth] }] };
    assert.deepEqual(await sessionState({ storageState: async () => structuredClone(fits) }), fits);
});

// The cell reads session.json up to a size in bytes: a state under the bound in characters but over it in UTF-8 bytes
// (non-ASCII IndexedDB content) is trimmed too.
test('the IndexedDB bound counts UTF-8 bytes, not characters', async () => {
    const { sessionState, MAX_STATE_WITH_INDEXEDDB } = await import('./login-job.mjs');
    const value = '\u4f1a\u8a71'.repeat(190000);
    const big = { cookies: [{ name: 's', value: 'v' }], origins: [{ origin: ORIGIN, localStorage: [], indexedDB: [{ name: 'cache', stores: [{ name: 'x', records: [{ value }] }] }] }] };
    assert.ok(JSON.stringify(big).length <= MAX_STATE_WITH_INDEXEDDB && Buffer.byteLength(JSON.stringify(big)) > MAX_STATE_WITH_INDEXEDDB);
    const out = await sessionState({ storageState: async () => structuredClone(big) });
    assert.deepEqual(out, { cookies: [{ name: 's', value: 'v' }], origins: [{ origin: ORIGIN, localStorage: [], indexedDB: [] }] });
});

test('the sign-in context follows redirects to the claim, and a redirect elsewhere is a sign-in code at its step', async () => {
    const { NetworkPolicyError } = await import('./network-guard.mjs');
    let given;
    let denied = false;
    const guard = async (_ctx, opts) => { given = opts; return { check() { if (denied) throw new NetworkPolicyError('redirect'); }, bindPage() {}, async finish() {} }; };
    const { chromium } = fakeChromium({ elements: inputs });
    await runLogin(checkLoginJob(job()), { chromium, install: guard });
    assert.equal(given.followRedirects, true);
    const f = fakeChromium({ elements: inputs });
    const failing = { launch: async () => { const b = await f.chromium.launch(); const ctx = await b.newContext({}); const page = await ctx.newPage(); const goto = page.goto; page.goto = async () => { denied = true; throw new Error('net::ERR_BLOCKED_BY_CLIENT'); }; void goto; return { newContext: async () => ctx, close: async () => {} }; } };
    await assert.rejects(runLogin(checkLoginJob(job()), { chromium: failing, install: guard }), (e) => e instanceof SessionLoginError && e.code === 'login_page' && e.step === 0);
});
