import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';

const { runJob } = await import('./run-job.mjs').catch(() => ({ runJob: undefined }));
// The guard's bound on one upstream request; 3 s before it was exported.
const { DRAIN_TIMEOUT_MS } = await import('./network-guard.mjs');
const input = (evidence) => ({ evidence, steps: [{ goto: '/' }, { screenshot: 'home' }], origin: 'http://app.localhost:3000', viewport: { width: 1280, height: 720 }, timeoutMs: 30_000 });
function fakePlaywright({ failAt, requests = [], screenshotFails = false, closeFails = false } = {}) {
    const calls = [];
    const observed = [];
    const page = new EventEmitter();
    const context = new EventEmitter();
    let options;
    let time = 0;
    const network = async (spec) => {
        const req = { method: () => spec.method ?? 'GET', url: () => spec.url ?? 'http://app.localhost:3000/asset.js', response: async () => ({ status: () => spec.status ?? 200 }), ...(spec.type ? { resourceType: () => spec.type } : {}) };
        observed.push(req); context.emit('request', req); time += 5;
        if (spec.routed) {
            // The guard's route for a subresource whose upstream fails: aborted, then the browser reports it failed.
            Object.assign(req, { frame: () => ({ page: () => page, parentFrame: () => null }), isNavigationRequest: () => false, resourceType: () => spec.routed, postDataBuffer: () => null });
            let streamed = false;
            await context.routeHandler({ request: () => req, fetch: async () => { throw new Error('ECONNRESET'); }, abort: async () => {}, fulfill: async () => {}, continue: async () => { streamed = true; calls.push(['continue', req.url()]); } });
            if (!streamed) context.emit('requestfailed', req); return;
        }
        if (typeof spec.failed === 'string') req.failure = () => ({ errorText: spec.failed });
        if (spec.failed) context.emit('requestfailed', req);
        else if (!spec.pending) { context.emit('response', { request: () => req, status: () => spec.status ?? 200 }); context.emit('requestfinished', req); }
    };
    page.goto = async (url) => { calls.push(['goto', url]); for (const req of requests) await network(req); if (failAt === 'goto') throw new Error('net::ERR_FAILED'); };
    page.screenshot = async () => { calls.push(['screenshot']); if (screenshotFails) throw new Error('screenshot failed'); return Buffer.from('png'); };
    page.keyboard = { press: async () => {} };
    page.locator = () => ({ first: () => ({ click: async () => { throw new Error('click failed'); } }) });
    context.clock = { setFixedTime: async () => { calls.push(['clock']); if (failAt === 'clock') throw new Error('clock failed'); } };
    context.routeWebSocket = async()=>{calls.push(['websocket.guard']);};
    context.route = async (_, handler) => { calls.push(['route']); context.routeHandler = handler; if (failAt === 'route') throw new Error('route failed'); };
    context.tracing = {
        start: async () => { calls.push(['trace.start']); if (failAt === 'trace.start') throw new Error('trace failed'); },
        stop: async ({ path }) => { calls.push(['trace.stop']); await writeFile(path, 'trace'); },
    };
    context.newPage = async () => { calls.push(['page']); if (failAt === 'page') throw new Error('page failed'); return page; };
    context.close = async () => {
        calls.push(['context.close']);
        if (closeFails) throw new Error('context close failed');
        if (options.recordVideo) { await mkdir(options.recordVideo.dir); await writeFile(join(options.recordVideo.dir, 'capture.webm'), 'video'); }
        if (options.recordHar) await writeFile(options.recordHar.path, 'har');
    };
    const browser = {
        newContext: async (opts) => { calls.push(['context', opts]); options = opts; if (failAt === 'context') throw new Error('context failed'); return context; },
        close: async () => { calls.push(['browser.close']); },
    };
    const chromium = { launch: async (opts) => { calls.push(['launch', opts]); return browser; } };
    return { chromium, calls, observed, context, page, browser, now: () => time, advance: (n) => { time = n; } };
}
async function execute(f, job = input('lean'), opts = {}) {
    const root = await mkdtemp(join(tmpdir(), 'runner-test-'));
    try {
        assert.equal(typeof runJob, 'function', 'runner must expose orchestration without importing host Playwright');
        const out = await runJob(job, { chromium: f.chromium, now: f.now, workRoot: root, sleep: async (ms) => f.advance(f.now() + ms), ...opts });
        assert.deepEqual(await readdir(root), [], 'temporary artifact directories are removed');
        return out;
    } finally { await rm(root, { recursive: true, force: true }); }
}

test('lean plays the same page with explicit screenshots and no full recording options or files', async () => {
    const lean = fakePlaywright({ requests: [{ status: 201 }] });
    const full = fakePlaywright({ requests: [{ status: 201 }] });
    const a = await execute(lean); const b = await execute(full, input('full'));
    assert.deepEqual(a.result.steps, b.result.steps);
    assert.deepEqual(a.result.network, b.result.network);
    assert.deepEqual(a.files.map(([name]) => name), ['screenshot-0.png']);
    assert.deepEqual(b.files.map(([name]) => name).sort(), ['har.json', 'screenshot-0.png', 'trace.zip', 'video.webm']);
    const leanOptions = lean.calls.find(([name]) => name === 'context')[1];
    const fullOptions = full.calls.find(([name]) => name === 'context')[1];
    assert.equal(leanOptions.recordHar, undefined); assert.equal(leanOptions.recordVideo, undefined);
    assert.ok(fullOptions.recordHar); assert.ok(fullOptions.recordVideo);
    assert.ok(!lean.calls.some(([name]) => name.startsWith('trace.')));
    assert.equal(leanOptions.serviceWorkers, 'block'); assert.equal(leanOptions.acceptDownloads, false);
    assert.equal(a.result.networkComplete, true); assert.equal(a.result.networkTruncated, false);
    assert.deepEqual(a.result.network, [{ method: 'GET', url: 'http://app.localhost:3000/asset.js', at: 0, complete: true, status: 201, ms: 5 }]);
});

test('omitting evidence keeps full and lean retains failure screenshots and closes resources', async () => {
    const full = await execute(fakePlaywright(), input(undefined)); assert.ok(full.files.some(([name]) => name === 'har.json'));
    const f = fakePlaywright({ failAt: 'goto' }); const out = await execute(f);
    assert.equal(out.result.steps[0].ok, false); assert.equal(out.result.steps[0].screenshot, 0);
    assert.deepEqual(out.files.map(([name]) => name), ['screenshot-0.png']);
    assert.deepEqual(f.calls.slice(-2).map(([name]) => name), ['context.close', 'browser.close']);
});

test('network failures and pending requests never get fabricated complete measurements', async () => {
    const out = await execute(fakePlaywright({ requests: [{ failed: true }, { pending: true }, { status: 503 }] }));
    assert.equal(out.result.networkComplete, false); assert.equal(out.result.network.length, 3);
    for (const row of out.result.network.slice(0, 2)) { assert.equal(row.complete, false); assert.equal(row.status, undefined); assert.equal(row.ms, undefined); }
    assert.equal(out.result.network[2].status, 503); assert.equal(out.result.network[2].complete, true);
});

test('network observation is bounded and overflow makes completeness unknown', async () => {
    const out = await execute(fakePlaywright({ requests: Array.from({ length: 205 }, () => ({})) }));
    assert.equal(out.result.network.length, 200); assert.equal(out.result.networkTruncated, true); assert.equal(out.result.networkComplete, false);
});

test('same-origin ordinary assets use zero-redirect fetch in both recording modes', async () => {
    for (const evidence of ['lean','full']) {
        const f=fakePlaywright(),results=[];
        f.page.goto=async()=>f.context.routeHandler({
            request:()=>({url:()=> 'http://app.localhost:3000/app.js',frame:()=>({page:()=>f.page})}),
            fetch:async options=>{assert.equal(options.maxRedirects,0);return {status:()=>200,headers:()=>({}),body:async()=>Buffer.from('asset'),dispose:async()=>results.push('dispose')};},
            fulfill:async()=>results.push('fulfill'),abort:async()=>results.push('abort'),
        });
        await execute(f,input(evidence));assert.deepEqual(results,['fulfill','dispose']);
    }
});

for (const failAt of ['context', 'route', 'trace.start', 'page', 'clock']) test(`cleans acquired resources when ${failAt} throws`, async () => {
    const f = fakePlaywright({ failAt });
    await assert.rejects(execute(f, { ...input('full'), clock: '2026-11-08T00:00:00Z' }), /failed/);
    assert.equal(f.calls.filter(([name]) => name === 'browser.close').length, 1);
    assert.equal(f.calls.filter(([name]) => name === 'context.close').length, failAt === 'context' ? 0 : 1);
});

test('a failing context cleanup still closes the browser', async () => {
    const f = fakePlaywright({ closeFails: true }); await assert.rejects(execute(f), /context close failed/);
    assert.equal(f.calls.filter(([name]) => name === 'browser.close').length, 1);
});

test('the deadline closes acquired browser/context when page creation hangs', async () => {
    assert.equal(typeof runJob, 'function');
    let expire;
    const f = fakePlaywright();
    f.context.newPage = () => new Promise(() => {});
    const pending = execute(f, input('lean'), { setTimer: (fn) => { expire = fn; return 1; }, clearTimer: () => {} });
    while (!f.calls.some(([name]) => name === 'route')) await new Promise((resolve) => setImmediate(resolve));
    f.advance(30_001); expire();
    await assert.rejects(pending, /deadline/);
    assert.equal(f.calls.filter(([name]) => name === 'context.close').length, 1);
    assert.equal(f.calls.filter(([name]) => name === 'browser.close').length, 1);
});


test('bounded quiescence observes a response finishing after the final page action', async () => {
    const f = fakePlaywright({ requests: [{ pending: true }] }); let waits = 0;
    const out = await execute(f, input('lean'), { sleep: async (ms) => {
        f.advance(f.now() + ms); waits++;
        if (waits === 1) {
            const req = f.observed[0]; f.context.emit('response', { request: () => req, status: () => 204 }); f.context.emit('requestfinished', req);
        }
    } });
    assert.equal(out.result.networkComplete, true); assert.equal(out.result.network[0].status, 204);
    assert.ok(waits > 0); assert.ok(f.now() <= 300);
});

// The orders page after "Place order": the last step reads the status line while the
// list's GET /orders is still in flight, and it answers 600 ms later, inside the drain's
// bound. The round's network is complete: the cell drops a round whose
// network is not, with its steps, screenshots and video.
test('a request still in flight after the last step is waited for up to the bound of the drain', async () => {
    const f = fakePlaywright({ requests: [{ pending: true }] });
    const answerAt = 600;
    const out = await execute(f, input('lean'), { sleep: async (ms) => {
        const before = f.now(); f.advance(before + ms);
        if (before < answerAt && f.now() >= answerAt) {
            const req = f.observed[0]; f.context.emit('response', { request: () => req, status: () => 200 }); f.context.emit('requestfinished', req);
        }
    } });
    assert.equal(out.result.networkComplete, true); assert.equal(out.result.network[0].status, 200);
});

test('a request that never answers ends the wait near the bound of the drain, incomplete', async () => {
    const f = fakePlaywright({ requests: [{ pending: true }] });
    const out = await execute(f);
    assert.equal(out.result.networkComplete, false);
    assert.ok(f.now() <= DRAIN_TIMEOUT_MS + 300, `waited ${f.now()} ms`);
});

// A signed-in dashboard keeps calling its API: one such POST left as the round ended, before the guard had it, and the
// cell dropped the whole round for it.
test('a request the page sends as the round ends does not make its network incomplete', async () => {
    const f = fakePlaywright({ requests: [{}] }); let sent = 0;
    const out = await execute(f, input('lean'), { sleep: async (ms) => {
        f.advance(f.now() + ms); sent++;
        f.context.emit('request', { method: () => 'POST', url: () => 'http://app.localhost:3000/api/check', resourceType: () => 'xhr', isNavigationRequest: () => false });
    } });
    assert.ok(sent > 0); assert.equal(out.result.networkComplete, true);
    assert.deepEqual(out.result.network.map((r) => r.method), ['GET']);
});

test('files the guard cut are not held: thousands of them leave the round complete', async () => {
    const cut = Array.from({ length: 2_100 }, (_, i) => ({ url: `http://app.localhost:3000/assets/${i}.js`, type: 'script', routed: 'script' }));
    const out = await execute(fakePlaywright({ requests: [...cut, { url: 'http://app.localhost:3000/api' }] }));
    assert.equal(out.result.networkComplete, true); assert.equal(out.result.networkTruncated, false);
    assert.deepEqual(out.result.network.map((r) => r.url), ['http://app.localhost:3000/api']);
});

// Seen live: the chat page was still asking for its avatars when the next step opened another page. Chromium dropped them,
// Playwright never said how they ended, and the round was lost after waiting the whole drain.
const twoPages = (left, { status = 200, late = () => {}, child = false } = {}) => {
    const f = fakePlaywright(); let opened = 0;
    const send = (type, path, nav = false) => { const req = { method: () => 'GET', url: () => `http://app.localhost:3000${path}`, resourceType: () => type, isNavigationRequest: () => nav, frame: () => ({ parentFrame: () => (child ? {} : null) }) }; f.context.emit('request', req); f.advance(f.now() + 5); return req; };
    const answer = (req, code = 200) => { f.context.emit('response', { request: () => req, status: () => code }); f.context.emit('requestfinished', req); };
    f.page.goto = async () => {
        opened++;
        const old = opened === 2 ? left.map((type) => send(type, '/left')) : [];
        answer(send('document', `/page-${opened}`, true), opened === 2 ? status : 200);
        if (opened === 2) late(f, old);
        answer(send('xhr', `/api/${opened}`));
    };
    return { f, job: { ...input('lean'), steps: [{ goto: '/' }, { goto: '/next' }, { screenshot: 'next' }] } };
};
test('what a page still asked for when the steps opened another one is not awaited nor held against the round', async () => {
    const { f, job } = twoPages(['image', 'font', 'fetch']);
    const out = await execute(f, job);
    assert.equal(out.result.networkComplete, true); assert.ok(f.now() <= 300, `waited ${f.now()} ms`);
    assert.deepEqual(out.result.network.map((r) => new URL(r.url).pathname), ['/page-1', '/api/1', '/page-2', '/api/2']);
    const cut = twoPages(['fetch'], { late: (g, old) => old.forEach((req) => g.context.emit('requestfailed', req)) });
    assert.equal((await execute(cut.f, cut.job)).result.networkComplete, true);
});
test('a request the old page got answered in the end is measured, and one of a page still open is held', async () => {
    const kept = twoPages(['fetch'], { late: (g, old) => old.forEach((req) => { g.context.emit('response', { request: () => req, status: () => 201 }); g.context.emit('requestfinished', req); }) });
    const out = await execute(kept.f, kept.job);
    assert.equal(out.result.networkComplete, true); assert.ok(out.result.network.some((r) => r.status === 201));
    // A 204 leaves the page where it was, and an iframe's navigation replaces only the iframe.
    for (const open of [twoPages(['fetch'], { status: 204 }), twoPages(['fetch'], { child: true })]) assert.equal((await execute(open.f, open.job)).result.networkComplete, false);
});

test('a page still loading as the round ends keeps its network incomplete', async () => {
    const f = fakePlaywright({ requests: [{}] }); let sent = false;
    const out = await execute(f, input('lean'), { sleep: async (ms) => {
        f.advance(f.now() + ms);
        if (!sent) { sent = true; f.context.emit('request', { method: () => 'GET', url: () => 'http://app.localhost:3000/next', resourceType: () => 'document', isNavigationRequest: () => true }); }
    } });
    assert.equal(out.result.networkComplete, false);
});

test('a Chromium launch resolving after the deadline is immediately closed', async () => {
    assert.equal(typeof runJob, 'function');
    const f = fakePlaywright(); let resolveLaunch; let expire;
    f.chromium.launch = () => new Promise((resolve) => { resolveLaunch = resolve; });
    const pending = execute(f, input('lean'), { setTimer: (fn) => { expire = fn; return 1; }, clearTimer: () => {} });
    while (!resolveLaunch) await new Promise((resolve) => setImmediate(resolve));
    f.advance(30_001); expire(); await assert.rejects(pending, /deadline/);
    resolveLaunch(f.browser); await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.calls.filter(([name]) => name === 'browser.close').length, 1);
    assert.equal(f.calls.filter(([name]) => name === 'context').length, 0);
});

test('elapsed timestamps stay integer milliseconds for the Go decoder', async () => {
    const f = fakePlaywright();
    f.page.goto = async () => {
        const req = { method: () => 'GET', url: () => 'http://app.localhost:3000/api' };
        f.advance(1.25); f.context.emit('request', req);
        f.advance(2.5); f.context.emit('response', { request: () => req, status: () => 200 });
        f.advance(3.75); f.context.emit('requestfinished', req);
        f.page.emit('console', { type: () => 'log', text: () => 'ok' });
    };
    const { result } = await execute(f);
    assert.ok(result.steps.every((s) => Number.isInteger(s.startMs) && Number.isInteger(s.endMs)));
    assert.ok(result.console.every((s) => Number.isInteger(s.at)));
    assert.ok(result.network.every((s) => Number.isInteger(s.at) && Number.isInteger(s.ms)));
});

const hardJob = (evidence = 'full') => ({ ...input(evidence), steps: [{ screenshot: 'first' }, { goto: '/' }, { screenshot: 'last' }] });

test('a deadline expiring mid-run still returns a failed result with the partial files', async () => {
    let expire;
    const f = fakePlaywright();
    f.browser.version = () => '131.0.1';
    let entered = false;
    f.page.goto = () => { entered = true; return new Promise(() => {}); };
    const pending = execute(f, hardJob(), { setTimer: (fn) => { expire = fn; return 1; }, clearTimer: () => {} });
    while (!entered) await new Promise((resolve) => setImmediate(resolve));
    f.page.emit('console', { type: () => 'log', text: () => 'before the stall' });
    f.advance(30_001); expire();
    const { result, files } = await pending;
    assert.match(result.failure, /^runner failed: runner deadline/);
    assert.equal(result.browserVersion, '131.0.1');
    assert.deepEqual(result.steps.map((s) => [s.ok, s.error]), [[true, undefined], [false, 'timeout'], [false, 'skipped']]);
    assert.ok(result.console.some((c) => c.text === 'before the stall') && result.console.some((c) => c.level === 'error' && /runner deadline/.test(c.text)));
    assert.deepEqual(files.map(([name]) => name).sort(), ['har.json', 'screenshot-0.png', 'trace.zip', 'video.webm']);
    assert.equal(f.calls.filter(([name]) => name === 'trace.stop').length, 1);
    assert.equal(f.calls.filter(([name]) => name === 'browser.close').length, 1);
});

test('a step error that escapes the step player still returns a failed result with the partial files', async () => {
    const f = fakePlaywright({ requests: [{}] });
    const out = await execute(f, hardJob(), { sleep: async () => { throw new Error('Target crashed'); } });
    assert.match(out.result.failure, /Target crashed/);
    assert.equal(out.result.steps.length, 3);
    assert.ok(out.result.steps.every((s) => s.ok === false || s.index < 3));
    assert.equal(out.result.networkComplete, true);
    assert.ok(out.files.some(([name]) => name === 'screenshot-0.png') && out.files.some(([name]) => name === 'video.webm') && out.files.some(([name]) => name === 'trace.zip'));
});

// A dashboard whose index.html loads a CDN script and a tag manager: those requests are aborted, the round still plays
// its steps and returns its screenshot, and the log names each blocked host once (never the path or query).
test('a page loading public third-party scripts still completes its round', async () => {
    const f=fakePlaywright(),results=[],lines=[];
    f.page.goto=async()=>{for(const url of['https://unpkg.com/leaflet.js','https://www.googletagmanager.com/gtm.js?id=secret','https://unpkg.com/geoman.js'])await f.context.routeHandler({
        request:()=>({url:()=>url,frame:()=>({page:()=>f.page})}),
        fetch:async()=>{results.push('fetch');throw new Error('no upstream for a third party');},
        fulfill:async()=>results.push('fulfill'),abort:async()=>results.push('abort'),
    });};
    const out=await execute(f,input('lean'),{log:(event,extra)=>lines.push([event,extra])});
    assert.deepEqual(results,['abort','abort','abort']);assert.ok(out.result.steps.length>0);assert.ok(out.result.steps.every(s=>s.ok));
    assert.deepEqual(lines.filter(([e])=>e==='network.blocked').map(([,x])=>x.host),['unpkg.com','www.googletagmanager.com']);
});

// The aborted third-party request never answers: kept in the network list it left the round incomplete, and the cell
// drops an incomplete round whole. It is no measurement of the app, so the list leaves it out; the app's own stay.
test('an aborted public third-party request is not a network measurement', async () => {
    const out = await execute(fakePlaywright({ requests: [{ url: 'https://unpkg.com/leaflet.js', failed: true }, { status: 200 }, { url: 'https://www.googletagmanager.com/gtm.js', failed: true }] }));
    assert.equal(out.result.networkComplete, true); assert.deepEqual(out.result.network.map((r) => r.url), ['http://app.localhost:3000/asset.js']);
    const own = await execute(fakePlaywright({ requests: [{ url: 'http://127.0.0.1:9099/x', failed: true }] }));
    assert.equal(own.result.networkComplete, false);
});

// The denial that ends a round reaches the caller with its closed category (and nothing of the request): the runner's exit status carries it to the cell.
test('a denied round rejects with the denial category and never the URL', async () => {
    const f = fakePlaywright();
    f.page.goto = async () => {
        const request = { url: () => 'http://api.other.kody.internal:9/pay?token=PRIVATE_QUERY', frame: () => ({ page: () => f.page }), postDataBuffer: () => null };
        await f.context.routeHandler({ request: () => request, abort: async () => {}, fetch: async () => { throw new Error('no upstream'); }, fulfill: async () => {} });
    };
    await assert.rejects(execute(f), (error) => {
        assert.equal(error.category, 'foreign_host');
        assert.ok(!`${error.message}${error.stack?.split('\n')[0]}`.includes('PRIVATE'));
        return true;
    });
});

// A Firebase app's listener (a long-poll to its own emulator) whose upstream fails: aborted by the guard and counted, the
// round goes on. It is left out of the round's network measurement, which stays complete, and only counts leave the runner.
test('a subresource the guard aborted is counted in the result and the log, and the network stays complete', async () => {
    const f = fakePlaywright({ requests: [{ url: 'http://app.localhost:3000/api' }, { url: 'http://127.0.0.1:8080/Listen/channel?PRIVATE', routed: 'xhr', method: 'POST' }] });
    const lines = [];
    const out = await execute(f, input('lean'), { log: (event, extra) => lines.push([event, extra]) });
    assert.equal(out.result.networkComplete, true);
    assert.deepEqual(out.result.network.map((n) => n.url), ['http://app.localhost:3000/api']);
    assert.deepEqual(out.result.subresources, { failed: { xhr: 1 } });
    assert.deepEqual(lines.filter(([e]) => e === 'network.subresources'), [['network.subresources', { failed: { xhr: 1 } }]]);
    assert.ok(!JSON.stringify(lines).includes('PRIVATE'));
});
// A Firestore listener's GET holds its channel open: it streams to the claim's service (network-guard STREAMED_TYPES),
// is neither counted as aborted nor measured, and the round keeps its result.
test('a long-lived GET to the claim\'s own service streams: not counted, not measured, the round goes on', async () => {
    const f = fakePlaywright({ requests: [{ url: 'http://app.localhost:3000/api' }, { url: 'http://127.0.0.1:8080/Listen/channel?PRIVATE', routed: 'fetch' }] });
    const out = await execute(f);
    assert.deepEqual(f.calls.filter(([c]) => c === 'continue'), [['continue', 'http://127.0.0.1:8080/Listen/channel?PRIVATE']]);
    assert.equal(out.result.subresources, undefined);
    assert.deepEqual(out.result.network.map((n) => n.url), ['http://app.localhost:3000/api']);
});
test('a round with no aborted subresource carries no summary', async () => {
    const out = await execute(fakePlaywright({ requests: [{ url: 'http://app.localhost:3000/api' }] }));
    assert.equal(out.result.subresources, undefined);
});

// A built single-page app asks for hundreds of chunks on its first page: past the cap of 200 every round of it was dropped as
// incomplete, although the page and its API calls were all answered.
test('files the app served do not count towards the network cap and are not measured', async () => {
    const chunks = ['script', 'stylesheet', 'image', 'font', 'media'].flatMap((type) => Array.from({ length: 500 }, (_, i) => ({ type, url: `http://app.localhost:3000/assets/${type}-${i}.98bb69e4` })));
    const f = fakePlaywright({ requests: [...chunks, { type: 'xhr', url: 'http://app.localhost:3000/api/me' }, { type: 'document', url: 'http://app.localhost:3000/' }] });
    const { result } = await execute(f);
    assert.equal(result.networkComplete, true); assert.equal(result.networkTruncated, false);
    assert.deepEqual(result.network.map((n) => n.url), ['http://app.localhost:3000/api/me', 'http://app.localhost:3000/']);
});

test('a file the app could not serve is measured, and one that broke leaves the round incomplete', async () => {
    const missing = await execute(fakePlaywright({ requests: [{ type: 'script', status: 404 }] }));
    assert.equal(missing.result.networkComplete, true); assert.deepEqual(missing.result.network.map((n) => n.status), [404]);
    const broken = await execute(fakePlaywright({ requests: [{ type: 'script', failed: true }] }));
    assert.equal(broken.result.networkComplete, false);
});

// Seen live: an app checks its connection with a HEAD it cancels as soon as the headers come, and every round of it was dropped.
test('a request the page cancelled is not held against the round, and one the network broke is', async () => {
    const api = { type: 'xhr', url: 'http://app.localhost:3000/api/me' }, check = (failed) => ({ type: 'fetch', method: 'HEAD', url: 'http://app.localhost:3000/', failed });
    const { result } = await execute(fakePlaywright({ requests: [api, check('net::ERR_ABORTED')] }));
    assert.equal(result.networkComplete, true); assert.deepEqual(result.network.map((n) => n.url), [api.url]);
    assert.equal((await execute(fakePlaywright({ requests: [api, check('net::ERR_CONNECTION_RESET')] }))).result.networkComplete, false);
    const many = await execute(fakePlaywright({ requests: [...Array.from({ length: 250 }, () => check('net::ERR_ABORTED')), api] }));
    assert.equal(many.result.networkTruncated, false); assert.deepEqual(many.result.network.map((n) => n.url), [api.url]);
});

test('more than 200 calls or 200 broken files still leave the round truncated', async () => {
    for (const requests of [Array.from({ length: 201 }, () => ({ type: 'xhr' })), Array.from({ length: 201 }, () => ({ type: 'image', status: 404 }))]) {
        const { result } = await execute(fakePlaywright({ requests }));
        assert.equal(result.networkTruncated, true); assert.equal(result.networkComplete, false); assert.equal(result.network.length, 200);
    }
});

test('files the app served are returned apart for coverage: once per path, routes before chunks, no query, no other host', async () => {
    const chunks = Array.from({ length: 300 }, (_, i) => ({ type: 'script', url: `http://app.localhost:3000/assets/${i}.js` }));
    const { result } = await execute(fakePlaywright({ requests: [
        ...chunks,
        { type: 'image', url: 'http://app.localhost:3000/charts/7.png' },
        { type: 'image', url: 'http://app.localhost:3000/api/avatar/1?token=x' }, { type: 'image', url: 'http://app.localhost:3000/api/avatar/1?token=y' },
        { type: 'image', url: 'http://localhost:4000/api/avatar/2' }, { type: 'image', url: 'data:image/png;base64,AAAA' },
        { type: 'image', url: 'http://app.localhost:3000/api/avatar/404', status: 404 },
    ] }));
    assert.equal(result.networkComplete, true);
    assert.deepEqual(result.network.map((n) => n.status), [404]);
    assert.equal(result.servedFiles.length, 200);
    assert.deepEqual(result.servedFiles.slice(0, 3).map((f) => f.url), ['http://app.localhost:3000/api/avatar/1', 'http://app.localhost:3000/charts/7.png', 'http://app.localhost:3000/assets/0.js']);
    assert.deepEqual(Object.keys(result.servedFiles[0]).sort(), ['at', 'method', 'status', 'url']);
});
