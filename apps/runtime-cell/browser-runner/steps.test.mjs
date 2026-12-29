// node --test apps/runtime-cell/browser-runner/ (no browser: a fake page).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkJob, JobError, playSteps, ROUND_END_MS } from './steps.mjs';
import { tarEntry, TAR_END } from './tar.mjs';

const job = (steps) => ({ steps, viewport: { width: 1280, height: 720 }, origin: 'http://app.localhost:3000', timeoutMs: 30_000 });

test('the job is the closed list: anything else is refused', () => {
    assert.ok(checkJob(job([{ goto: '/' }, { screenshot: 'home' }])));
    for (const bad of [[{ evaluate: 'document.cookie' }], [{ goto: '/', click: '#a' }], [{ goto: '//evil.example/' }], [{ goto: '/.git/config' }], [{ goto: '/.env.local' }], [{ press: 'Enter; rm' }], [{ fill: ['#a'] }], []]) {
        assert.throws(() => checkJob(job(bad)), JobError, JSON.stringify(bad));
    }
    assert.throws(() => checkJob({ ...job([{ goto: '/' }]), origin: 'https://app.localhost:3000/x' }), JobError);
    assert.throws(() => checkJob({ ...job([{ goto: '/' }]), timeoutMs: 120_000 }), JobError);
});

test('the job carries the claim\'s services as a checked closed map, the empty one when it sends none', () => {
    const network = { services: { api: 'api.svc.kody.internal' }, loopback: { 8080: { service: 'api', port: 3000 } } };
    assert.deepEqual(checkJob(job([{ goto: '/' }])).network, { services: {}, loopback: {} });
    assert.deepEqual(checkJob({ ...job([{ goto: '/' }]), network }).network, network);
    for (const bad of [{ services: { api: 'api.example.com' } }, { services: {}, loopback: { 80: { service: 'x', port: 1 } } }, [], 'x', null]) {
        assert.throws(() => checkJob({ ...job([{ goto: '/' }]), network: bad }), JobError, JSON.stringify(bad));
    }
});

function fakePage(texts) {
    const calls = [];
    const locator = (sel) => ({
        first: () => ({
            click: async () => calls.push(['click', sel]),
            fill: async (v) => calls.push(['fill', sel, v]),
            selectOption: async (v) => calls.push(['select', sel, v]),
            waitFor: async ({ state }) => {
                if (!(sel in texts)) throw Object.assign(new Error('Timeout 5000ms exceeded'), { name: 'TimeoutError' });
                calls.push(['waitFor', sel, state]);
            },
            innerText: async () => texts[sel],
            getAttribute: async (name) => (name === 'type' ? 'submit' : null),
        }),
    });
    return { calls, page: { locator, goto: async (u) => calls.push(['goto', u]), keyboard: { press: async (k) => calls.push(['press', k]) } } };
}

test('plays every step on locators, never page script, and stops at the first failure with its screenshot', async () => {
    let t = 0;
    const { page, calls } = fakePage({ '#orders': '', '#place': 'Submit' });
    const shots = [];
    const out = await playSteps({
        steps: [{ goto: '/' }, { getAttribute: ['#place', 'type'] }, { expectText: ['#orders', 'keyboard'] }, { click: '#place' }],
        origin: 'http://app.localhost:3000',
        page,
        shoot: async (name) => (shots.push(name), shots.length - 1),
        now: () => (t += 50),
        deadline: 60_000,
        sleep: async () => {},
    });
    assert.deepEqual(calls[0], ['goto', 'http://app.localhost:3000/']);
    assert.equal(out[1].value, 'submit');
    // The empty list is a mismatch with what it read, not a timeout.
    assert.equal(out[2].ok, false);
    assert.equal(out[2].error, 'mismatch');
    assert.equal(out[2].value, '');
    assert.equal(out[2].screenshot, 0);
    assert.deepEqual(shots, ['failed-step-2']);
    assert.deepEqual(out[3], { index: 3, kind: 'click', ok: false, startMs: out[3].startMs, endMs: out[3].startMs, error: 'skipped' });
    assert.ok(!calls.some((c) => c[0] === 'click'));
});

test('an element that never appears is not_found; an internal selector is refused', async () => {
    const { page } = fakePage({});
    let t = 0;
    const out = await playSteps({ steps: [{ waitFor: '#nope' }], origin: 'http://h:1', page, shoot: async () => undefined, now: () => (t += 1), deadline: 60_000 });
    assert.equal(out[0].error, 'not_found');
    const refused = await playSteps({ steps: [{ click: 'internal:role=button' }], origin: 'http://h:1', page, shoot: async () => undefined, now: () => (t += 1), deadline: 60_000 });
    assert.equal(refused[0].error, 'refused');
});

// Behavior (seen on a real dashboard): a dialog of the app was over the page, and "not found" sent the planner after another selector.
test('a click another element is over is covered, not not_found', async () => {
    const over = Object.assign(new Error('locator.click: Timeout 30000ms exceeded.\n  - <div class="dialog"></div> intercepts pointer events'), { name: 'TimeoutError' });
    const page = { locator: () => ({ first: () => ({ click: async () => { throw over; } }) }) };
    const out = await playSteps({ steps: [{ click: '#save' }], origin: 'http://h:1', page, shoot: async () => undefined, now: () => 1, deadline: 60_000 });
    assert.equal(out[0].error, 'covered');
});

// Behavior (seen on a real single-page app): the page went from "/" to "/counter/menu" with no request, so nothing said it was opened.
test('each step says the path of the page it left the browser on, only when the page is the app\'s', async () => {
    const { page } = fakePage({ '#menu': 'Menu' });
    let url = 'about:blank';
    page.goto = async (u) => { url = u; };
    const locator = page.locator;
    page.locator = (sel) => ({ first: () => ({ ...locator(sel).first(), click: async () => { url = sel === '#out' ? 'https://pay.example/x' : 'http://h:1/counter/menu?table=9#top'; } }) });
    page.url = () => url;
    const steps = [{ goto: '/' }, { click: '#menu' }, { waitFor: '#menu' }, { click: '#out' }];
    const out = await playSteps({ steps, origin: 'http://h:1', page, shoot: async () => undefined, now: () => 1, deadline: 60_000 });
    assert.deepEqual(out.map((s) => s.page), ['/', '/counter/menu', '/counter/menu', undefined]);
});

test('the tar stream is ustar with 512-byte blocks', () => {
    const [header, data, pad] = tarEntry('result.json', Buffer.from('{}'));
    assert.equal(header.length, 512);
    assert.equal(header.subarray(257, 262).toString(), 'ustar');
    assert.equal(data.length + pad.length, 512);
    assert.equal(TAR_END.length, 1024);
    assert.throws(() => tarEntry('../x', Buffer.alloc(0)));
});

test('evidence is an explicit lean/full grant and omission preserves full', () => {
    const input = job([{ goto: '/' }]);
    assert.equal(checkJob(input).evidence, 'full');
    assert.equal(checkJob({ ...input, evidence: 'lean' }).evidence, 'lean');
    assert.equal(checkJob({ ...input, evidence: 'full' }).evidence, 'full');
    for (const evidence of ['', 'auto', null, 0, {}, ['lean']]) assert.throws(() => checkJob({ ...input, evidence }), JobError);
});

test('a step that fails at the end of the round keeps its outcome, its value and time for its screenshot', async () => {
    // The clock only moves by what each wait takes: the element is found after `foundAfter`, and its text never holds.
    const play = async (step, foundAfter) => {
        let t = 0; const shotAt = [];
        const spend = (ms, timeout) => { t += Math.min(ms, timeout); if (ms > timeout) throw Object.assign(new Error(`Timeout ${timeout}ms exceeded`), { name: 'TimeoutError' }); };
        const element = { waitFor: async ({ timeout }) => spend(foundAfter, timeout), innerText: async () => 'orders', click: async ({ timeout }) => spend(foundAfter, timeout) };
        const out = await playSteps({
            steps: [step], origin: 'http://h:1', page: { locator: () => ({ first: () => element }) },
            shoot: async () => (shotAt.push(t), 0), now: () => t, deadline: 30_000, sleep: async (ms) => { t += ms; },
        });
        assert.ok(shotAt[0] <= 30_000 - ROUND_END_MS + 100, `the screenshot starts at ${shotAt[0]} ms`);
        assert.equal(out[0].screenshot, 0);
        return out[0];
    };
    const changed = await play({ expectText: ['h1', 'invoices'] }, 100);
    assert.deepEqual([changed.error, changed.value], ['mismatch', 'orders']);
    // Finding the element late does not start the step's time again.
    const late = await play({ expectText: ['h1', 'invoices'] }, 20_000);
    assert.deepEqual([late.error, late.value], ['mismatch', 'orders']);
    assert.equal((await play({ click: '#gone' }, Infinity)).error, 'not_found');
});
