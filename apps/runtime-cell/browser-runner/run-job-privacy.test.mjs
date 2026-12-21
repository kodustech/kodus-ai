// The privacy mask through the real run-job entry, in the shape the cell sends: the email and its local part, each
// as written, lower and upper case. Nothing a round returns may carry any of them.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';

import { runJob } from './run-job.mjs';

const EMAIL = 'QA.Synthetic@Example.test';
const LOCAL = 'QA.Synthetic';
const MASK = [EMAIL, EMAIL.toLowerCase(), EMAIL.toUpperCase(), LOCAL, LOCAL.toLowerCase(), LOCAL.toUpperCase()];
const ORIGIN = 'http://app.kody.internal:3000';
const leak = /qa\.synthetic/i;

function fake() {
    const inits = [];
    const page = new EventEmitter();
    page.goto = async () => { page.emit('console', { type: () => 'log', text: () => `hello ${LOCAL.toUpperCase()} and ${EMAIL.toLowerCase()}` }); };
    page.screenshot = async () => Buffer.from('png');
    page.keyboard = { press: async () => {} };
    page.locator = () => ({ first: () => ({ fill: async () => {}, click: async () => {}, waitFor: async () => {} }) });
    const context = new EventEmitter();
    context.clock = { setFixedTime: async () => {} };
    context.routeWebSocket = async () => {};
    context.addInitScript = async (_fn, arg) => { inits.push(arg); };
    context.route = async () => {};
    context.storageState = async () => ({ cookies: [], origins: [] });
    context.tracing = { start: async () => {}, stop: async ({ path }) => { await writeFile(path, 'trace'); } };
    context.newPage = async () => page;
    context.close = async (opts) => {
        if (contextOpts.recordVideo) { await mkdir(contextOpts.recordVideo.dir, { recursive: true }); await writeFile(join(contextOpts.recordVideo.dir, 'c.webm'), 'video'); }
        if (contextOpts.recordHar) await writeFile(contextOpts.recordHar.path, JSON.stringify({ log: { entries: [{ request: { url: `${ORIGIN}/me?u=${encodeURIComponent(EMAIL.toLowerCase())}&n=${LOCAL.toUpperCase()}`, headers: [], cookies: [] }, response: { headers: [], cookies: [] } }] } }));
    };
    let contextOpts;
    const browser = { newContext: async (o) => { contextOpts = o; return context; }, close: async () => {} };
    return { inits, chromium: { launch: async () => browser } };
}

test('every case variant and the local part are masked in the page, the console, the network and the HAR', async () => {
    const f = fake();
    const root = await mkdtemp(join(tmpdir(), 'runner-privacy-'));
    try {
        const job = { evidence: 'full', steps: [{ goto: '/home' }], origin: ORIGIN, viewport: { width: 800, height: 600 }, timeoutMs: 30_000, privacyMask: MASK, storageState: { cookies: [], origins: [] } };
        const { result, files } = await runJob(job, { chromium: f.chromium, workRoot: root });
        assert.deepEqual(f.inits[0].values, MASK, 'the page mask gets every value');
        assert.ok(!leak.test(JSON.stringify(result)), JSON.stringify(result.console));
        assert.match(JSON.stringify(result.console), /hello \[redacted:login\] and \[redacted:login\]/);
        const har = files.find(([name]) => name === 'har.json');
        assert.ok(har, 'the HAR is kept, scrubbed');
        assert.ok(!leak.test(har[1].toString()), har[1].toString());
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('the local part of a recipe login email is masked too', async () => {
    const f = fake();
    const root = await mkdtemp(join(tmpdir(), 'runner-privacy-'));
    try {
        const login = { path: '/login', emailSelector: '#e', passwordSelector: '#p', submitSelector: 'button', signedInSelector: '#me', email: EMAIL, password: 'synthetic-pass-0001' };
        const { result } = await runJob({ evidence: 'lean', steps: [{ goto: '/home' }], origin: ORIGIN, viewport: { width: 800, height: 600 }, timeoutMs: 30_000, login }, { chromium: f.chromium, workRoot: root });
        assert.ok(!leak.test(JSON.stringify(result)));
        assert.deepEqual(f.inits[0].values, [EMAIL, LOCAL]);
    } finally { await rm(root, { recursive: true, force: true }); }
});

test('an anonymous round on a claim with a test account records no trace it would have to drop', async () => {
    const f = fake();
    let started = 0;
    const launch = f.chromium.launch;
    f.chromium.launch = async (...a) => {
        const browser = await launch(...a);
        const newContext = browser.newContext;
        browser.newContext = async (o) => { const c = await newContext(o); const start = c.tracing.start; c.tracing.start = async (...s) => { started++; return start(...s); }; return c; };
        return browser;
    };
    const root = await mkdtemp(join(tmpdir(), 'runner-privacy-'));
    try {
        const { files } = await runJob({ evidence: 'full', steps: [{ goto: '/home' }], origin: ORIGIN, viewport: { width: 800, height: 600 }, timeoutMs: 30_000, privacyMask: MASK }, { chromium: f.chromium, workRoot: root });
        assert.equal(started, 0, 'tracing never started');
        assert.deepEqual(files.map(([name]) => name).sort(), ['har.json', 'video.webm']);
    } finally { await rm(root, { recursive: true, force: true }); }
});
