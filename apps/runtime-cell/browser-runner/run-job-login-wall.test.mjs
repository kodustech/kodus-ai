// A round whose steps failed on a page that ended on a login wall tested nothing: it is refused as login_redirect
// (or, after the test user's login, a login failure), never a result the gate could call pre_existing.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';

import { runJob } from './run-job.mjs';
import { NetworkPolicyError, networkDenialExit } from './network-guard.mjs';

const ORIGIN = 'http://app.kody.internal:3000';
const base = { evidence: 'lean', steps: [{ goto: '/profile' }, { waitFor: '#section' }], origin: ORIGIN, viewport: { width: 1280, height: 720 }, timeoutMs: 30_000 };

function fake({ finalPath = '/profile', passwordVisible = false, sectionPresent = false } = {}) {
    const page = new EventEmitter();
    const context = new EventEmitter();
    page.goto = async () => {};
    page.url = () => ORIGIN + finalPath + '?next=%2Fsecret-token';
    page.screenshot = async () => Buffer.from('png');
    page.keyboard = { press: async () => {} };
    page.locator = (sel) => ({ first: () => ({
        waitFor: async () => { if (sel !== '#me' && !sectionPresent) throw new Error('timeout'); },
        isVisible: async () => sel.includes('password') && passwordVisible,
        click: async () => {}, fill: async () => {},
    }) });
    context.clock = { setFixedTime: async () => {} };
    context.routeWebSocket = async () => {};
        context.addInitScript = async (_fn, arg) => { (context.inits ??= []).push(arg); };
    context.route = async () => {};
    context.storageState = async () => ({ cookies: [], origins: [] });
    context.tracing = { start: async () => {}, stop: async () => {} };
    context.newPage = async () => page;
    context.close = async () => {};
    const browser = { newContext: async () => context, close: async () => {} };
    return { launch: async () => browser };
}
async function run(chromiumFake, job = base) {
    const root = await mkdtemp(join(tmpdir(), 'runner-wall-'));
    try { return await runJob(job, { chromium: chromiumFake, workRoot: root, sleep: async () => {} }); } finally { await rm(root, { recursive: true, force: true }); }
}

test('failed steps on a page that ended on a login route are refused as login_redirect', async () => {
    await assert.rejects(run(fake({ finalPath: '/sign-in' })), (e) => e instanceof NetworkPolicyError && e.category === 'login_redirect' && networkDenialExit(e) === 29 && !/secret-token|sign-in/.test(e.message));
});

test('failed steps with a visible password input are refused as login_redirect', async () => {
    await assert.rejects(run(fake({ passwordVisible: true })), (e) => e.category === 'login_redirect');
});

test('failed steps on an ordinary page stay a result', async () => {
    const out = await run(fake());
    assert.deepEqual(out.result.steps.map((s) => s.ok), [true, false]);
});

test('a round whose steps passed is a result even if the page ended on a login route', async () => {
    const out = await run(fake({ finalPath: '/login', sectionPresent: true }));
    assert.ok(out.result.steps.every((s) => s.ok));
});

test('after the test user login, a wall ends the round as a login failure', async () => {
    const login = { path: '/login', emailSelector: '#e', passwordSelector: '#p', submitSelector: 'button', signedInSelector: '#me', email: 'a@example.test', password: 'pw-synthetic' };
    const out = await run(fake({ finalPath: '/login', passwordVisible: true }), { ...base, login });
    assert.match(out.result.failure, /login failed: still_on_login/);
    assert.ok(!JSON.stringify(out.result).includes('pw-synthetic'));
});
