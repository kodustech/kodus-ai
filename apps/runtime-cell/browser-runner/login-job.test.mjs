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
    const context = { newPage: async () => page, storageState: async () => ({ cookies: [{ name: 's', value: 'v', domain: 'app.kody.internal' }], origins: [] }) };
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

test('it signs in on a context nothing records and returns the storage state and the first Authorization after the last fill', async () => {
    const { chromium, calls } = fakeChromium({ elements: inputs, requests: [req(ORIGIN + '/early'), req('http://other.example/x', 'Bearer other'), req(ORIGIN + '/api/me', 'Bearer tok-1'), req(ORIGIN + '/api/x', 'Bearer tok-2')] });
    const out = await runLogin(checkLoginJob(job()), { chromium, install });
    assert.equal(out.authorization, 'Bearer tok-1');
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
