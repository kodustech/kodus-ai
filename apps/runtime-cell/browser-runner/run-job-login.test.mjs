// The test-user login inside a round: signed in before recording, nothing of it recorded or returned.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';

import { runJob } from './run-job.mjs';

const EMAIL = 'qa@example.test';
const PASSWORD = 'synthetic-pass-0001';
const ORIGIN = 'http://app.localhost:3000';
const login = { path: '/login', emailSelector: '#email', passwordSelector: '#password', submitSelector: 'button', signedInSelector: '#me', email: EMAIL, password: PASSWORD };
const job = (extra = {}) => ({ evidence: 'full', steps: [{ goto: '/home' }, { screenshot: 'home' }], origin: ORIGIN, viewport: { width: 1280, height: 720 }, timeoutMs: 30_000, login, ...extra });

function fake({ failSubmit = false } = {}) {
    const calls = [];
    const contexts = [];
    const mk = (opts) => {
        const page = new EventEmitter();
        const context = new EventEmitter();
        const rec = { opts, page, context, id: contexts.length };
        page.goto = async (url) => { calls.push([rec.id, 'goto', url]); };
        page.screenshot = async () => Buffer.from('png');
        page.keyboard = { press: async () => {} };
        page.locator = (sel) => ({ first: () => ({
            fill: async (v) => { calls.push([rec.id, 'fill', sel, v]); },
            click: async () => { calls.push([rec.id, 'click', sel]); if (failSubmit && sel === 'button') throw new Error(`boom ${PASSWORD}`); },
            waitFor: async () => { calls.push([rec.id, 'waitFor', sel]); },
        }) });
        context.clock = { setFixedTime: async () => {} };
        context.routeWebSocket = async () => {};
        context.addInitScript = async (_fn, arg) => { (context.inits ??= []).push(arg); };
        context.route = async () => {};
        context.storageState = async () => ({ cookies: [{ name: 'sid', value: 'state' }], origins: [] });
        context.tracing = { start: async () => calls.push([rec.id, 'trace.start']), stop: async ({ path }) => { calls.push([rec.id, 'trace.stop']); await writeFile(path, 'trace'); } };
        context.newPage = async () => page;
        context.close = async () => {
            calls.push([rec.id, 'close']);
            if (opts.recordVideo) { await mkdir(opts.recordVideo.dir, { recursive: true }); await writeFile(join(opts.recordVideo.dir, 'c.webm'), 'video'); }
            if (opts.recordHar) await writeFile(opts.recordHar.path, JSON.stringify({ log: { entries: [{ request: { url: ORIGIN + '/home', headers: [{ name: 'Cookie', value: 'sid=state' }], cookies: [] }, response: { headers: [], cookies: [] } }] } }));
        };
        contexts.push(rec);
        return context;
    };
    const browser = { newContext: async (o) => mk(o), close: async () => {} };
    return { calls, contexts, chromium: { launch: async () => browser } };
}

async function run(f, j = job()) {
    const root = await mkdtemp(join(tmpdir(), 'runner-login-'));
    try {
        const out = await runJob(j, { chromium: f.chromium, workRoot: root });
        assert.deepEqual(await readdir(root), []);
        return out;
    } finally { await rm(root, { recursive: true, force: true }); }
}

test('the login runs first on an unrecorded context and the recorded one starts from its state', async () => {
    const f = fake();
    const out = await run(f);
    const [loginCtx, recorded] = f.contexts;
    assert.equal(loginCtx.opts.recordVideo, undefined); assert.equal(loginCtx.opts.recordHar, undefined);
    assert.ok(recorded.opts.recordVideo && recorded.opts.recordHar);
    assert.deepEqual(recorded.opts.storageState.cookies.map((c) => c.name), ['sid']);
    assert.deepEqual(f.calls.filter(([id]) => id === 0).map(([, k]) => k), ['goto', 'fill', 'fill', 'click', 'waitFor', 'close']);
    assert.deepEqual(f.calls.filter(([id, k]) => id === 1 && k === 'goto'), [[1, 'goto', ORIGIN + '/home']]);
    assert.ok(out.result.steps.every((s) => s.ok));
});

test('nothing recorded holds the credential: no trace, a scrubbed HAR, a result without it', async () => {
    const f = fake();
    const out = await run(f);
    assert.ok(!f.calls.some(([id, k]) => id === 0 && k.startsWith('trace')));
    assert.ok(!f.calls.some(([, k]) => k === 'trace.start'), 'a logged-in round keeps no trace: it holds the session cookie in a zip');
    const names = out.files.map(([n]) => n).sort();
    assert.deepEqual(names, ['har.json', 'screenshot-0.png', 'video.webm']);
    const har = out.files.find(([n]) => n === 'har.json')[1].toString();
    assert.ok(!har.includes('sid=state'));
    const everything = JSON.stringify(out.result) + har;
    assert.ok(!everything.includes(PASSWORD) && !everything.includes(EMAIL));
});

test('a result that echoes the credential is masked', async () => {
    const f = fake();
    const original = f.chromium.launch;
    f.chromium.launch = async (o) => {
        const b = await original(o);
        const nc = b.newContext;
        b.newContext = async (opts) => {
            const c = await nc(opts);
            const np = c.newPage;
            c.newPage = async () => { const p = await np(); setTimeout(() => {}, 0); p.goto = async () => { p.emit('console', { type: () => 'log', text: () => `typed ${PASSWORD} for ${EMAIL}` }); }; return p; };
            return c;
        };
        return b;
    };
    const out = await run(f);
    assert.ok(!JSON.stringify(out.result).includes(PASSWORD));
    assert.ok(!JSON.stringify(out.result).includes(EMAIL));
});

test('a failed login ends the round with its code, plays no step and leaks nothing', async () => {
    const f = fake({ failSubmit: true });
    const out = await run(f);
    assert.match(out.result.failure, /login failed: submit/);
    assert.ok(!JSON.stringify(out.result).includes(PASSWORD));
    assert.deepEqual(out.result.steps.map((s) => s.ok), [false, false]);
    assert.ok(!f.calls.some(([id, k]) => id === 1 && k === 'goto'));
});

test('a job without login is not touched: one context, the trace on', async () => {
    const f = fake();
    const { login: _l, ...plain } = job();
    await run(f, plain);
    assert.equal(f.contexts.length, 1);
    assert.equal(f.contexts[0].opts.storageState, undefined);
    assert.ok(f.calls.some(([, k]) => k === 'trace.start'));
});

test('a job from an open session starts from its storage state, records no trace, and may not also carry a login', async () => {
    const { checkJob, JobError } = await import('./steps.mjs');
    const base = { steps: [{ goto: '/' }], viewport: { width: 800, height: 600 }, origin: 'http://app.localhost:3000', timeoutMs: 30_000 };
    const state = { cookies: [{ name: 's', value: 'v', domain: 'app.localhost' }], origins: [] };
    assert.deepEqual(checkJob({ ...base, storageState: state }).storageState, state);
    assert.throws(() => checkJob({ ...base, storageState: { cookies: 'x' } }), JobError);
    assert.throws(() => checkJob({ ...base, storageState: state, login: { path: '/login', emailSelector: '#e', passwordSelector: '#p', submitSelector: 'b', signedInSelector: '#m', email: 'qa@example.test', password: 'synthetic-pass-0001' } }), JobError);
});

test('the recorded context hides the account email and its local part, from the login or the cell\'s mask list', async () => {
    const f = fake();
    await run(f);
    const recorded = f.contexts[f.contexts.length - 1];
    assert.deepEqual(recorded.context.inits[0].values, [EMAIL]);
    const g = fake();
    await run(g, job({ login: undefined, storageState: { cookies: [], origins: [] }, privacyMask: ['owner@example.test'] }));
    assert.deepEqual(g.contexts[0].context.inits[0].values, ['owner@example.test']);
});

test('a signed-in round reports the storage its context ended with, for the cell to mask', async () => {
    const f = fake();
    const state = { cookies: [{ name: 'sid', value: 'start', domain: 'app.localhost' }], origins: [] };
    const out = await run(f, job({ login: undefined, storageState: state }));
    assert.deepEqual(out.result.sessionEnd.cookies.map((c) => c.value), ['state']);
    const signedIn = await run(fake());
    assert.deepEqual(signedIn.result.sessionEnd.cookies.map((c) => c.value), ['state']);
    const plain = await run(fake(), job({ login: undefined }));
    assert.equal(plain.result.sessionEnd, undefined);
});

test('a cookie the app set and replaced during the round is reported to the cell before the HAR is blanked, and is not in the kept HAR', async () => {
    const f = fake();
    const har = { log: { entries: [{ request: { url: ORIGIN + '/home', headers: [], cookies: [] }, response: { headers: [{ name: 'Set-Cookie', value: 'sid=replaced-cookie-0001; Path=/; HttpOnly' }], cookies: [{ name: 'sid', value: 'replaced-cookie-0001' }] } }] } };
    const original = f.chromium.launch;
    f.chromium.launch = async () => {
        const browser = await original();
        const make = browser.newContext;
        browser.newContext = async (o) => {
            const context = await make(o);
            const close = context.close;
            context.close = async () => { await close(); if (o.recordHar) await writeFile(o.recordHar.path, JSON.stringify(har)); };
            return context;
        };
        return browser;
    };
    const state = { cookies: [{ name: 'sid', value: 'start', domain: 'app.localhost' }], origins: [] };
    const out = await run(f, job({ login: undefined, storageState: state }));
    assert.deepEqual(out.result.rotatedCookies, ['replaced-cookie-0001']);
    const kept = out.files.find(([name]) => name === 'har.json');
    assert.ok(kept && !kept[1].toString().includes('replaced-cookie-0001'));
    assert.equal((await run(fake())).result.rotatedCookies, undefined);
});

// The sign-in on an app just reset took 14 to 23 s of a 60 s round, and the page's own first load the rest.
test('the steps get the whole time of the probe after the sign-in, inside the bound of the round', async () => {
    const f = fake(); let time = 0; const timers = [];
    const root = await mkdtemp(join(tmpdir(), 'runner-login-'));
    try {
        // The sign-in's last wait takes 20 s of the clock: what follows it still has the probe's 30 s.
        const signedIn = f.calls.push.bind(f.calls);
        f.calls.push = (call) => { if (call[1] === 'waitFor' && call[2] === '#me') time = 20_000; return signedIn(call); };
        const out = await runJob(job({ evidence: 'lean' }), { chromium: f.chromium, workRoot: root, now: () => time, setTimer: (_fn, ms) => { timers.push(ms); return timers.length; }, clearTimer: () => {}, sleep: async (ms) => { time += ms; } });
        assert.ok(out.result.steps.every((s) => s.ok));
        assert.deepEqual(timers.slice(0, 2), [60_000, 30_000]);
    } finally { await rm(root, { recursive: true, force: true }); }
});
