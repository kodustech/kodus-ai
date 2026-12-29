// node --test apps/runtime-cell/browser-runner/ (no browser: fakes).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkJob, JobError, GOTO_TIMEOUT_MS, SIGNED_IN_TIMEOUT_MS } from './steps.mjs';
import { checkLogin, LoginError, maskerOf, scrubHar, signIn } from './login.mjs';

// Synthetic values, never a real credential.
const EMAIL = 'qa@example.test';
const PASSWORD = 'synthetic-pass-0001';
const login = (extra = {}) => ({ path: '/login', emailSelector: '#email', passwordSelector: '#password', submitSelector: 'button[type=submit]', signedInSelector: '#user-menu', email: EMAIL, password: PASSWORD, ...extra });
const job = (extra = {}) => ({ steps: [{ goto: '/' }], viewport: { width: 1280, height: 720 }, origin: 'http://app.localhost:3000', timeoutMs: 30_000, ...extra });

test('a job without login is as before, a valid login is carried', () => {
    assert.equal(checkJob(job()).login, undefined);
    assert.deepEqual(checkJob(job({ login: login() })).login, login());
});

test('the login is closed: unknown or missing fields, off-app paths, internal selectors and short values are refused', () => {
    for (const bad of [
        { ...login(), extra: 'x' },
        (({ email, ...rest }) => rest)(login()),
        login({ path: '//evil.example/' }),
        login({ path: '/.env.local' }),
        login({ emailSelector: 'internal:text=x' }),
        login({ password: 'short' }),
        login({ email: 'a\nb@example.test' }),
        login({ submitSelector: '' }),
        'login',
        [],
    ]) assert.throws(() => checkLogin(bad), JobError, JSON.stringify(bad).replace(PASSWORD, '*'));
});

test('the masker hides both values in every form and leaves the rest', () => {
    const mask = maskerOf(login());
    const b64 = Buffer.from(PASSWORD).toString('base64');
    const out = mask({ text: `hello ${EMAIL} ${PASSWORD}`, nested: [`pw=${encodeURIComponent(PASSWORD)}`, b64], [PASSWORD]: 'k', n: 3 });
    const json = JSON.stringify(out);
    for (const secret of [EMAIL, PASSWORD, b64, encodeURIComponent(PASSWORD)]) assert.ok(!json.includes(secret), secret);
    assert.equal(out.n, 3);
    assert.equal(maskerOf(undefined)('x'), 'x');
});

test('the kept HAR has no cookie or authorization value and no credential', () => {
    const har = { log: { entries: [{ request: { url: 'http://app/login', headers: [{ name: 'Cookie', value: 'sid=abc' }, { name: 'X-A', value: 'ok' }], cookies: [{ name: 'sid', value: 'abc' }], postData: { text: `email=${EMAIL}&password=${encodeURIComponent(PASSWORD)}` } }, response: { headers: [{ name: 'Set-Cookie', value: 'sid=abc' }], cookies: [{ name: 'sid', value: 'abc' }], content: { text: PASSWORD } } }] } };
    const out = scrubHar(Buffer.from(JSON.stringify(har)), login()).toString();
    for (const secret of [EMAIL, PASSWORD, 'sid=abc', encodeURIComponent(PASSWORD)]) assert.ok(!out.includes(secret), secret);
    assert.ok(out.includes('"X-A"') && out.includes('ok'));
    assert.equal(scrubHar(Buffer.from('not json'), login()), null);
    assert.equal(scrubHar(Buffer.from('{}'), login()), null);
});

function fakeBrowser({ failOn } = {}) {
    const waits = [];
    const calls = [];
    const page = {
        goto: async (url, o) => { calls.push(['goto', url, o.timeout]); if (failOn === 'goto') throw new Error(`boom ${PASSWORD}`); },
        locator: (sel) => ({ first: () => ({
            fill: async (v) => { calls.push(['fill', sel, v]); if (failOn === sel) throw new Error(`boom ${v}`); },
            click: async () => { calls.push(['click', sel]); if (failOn === sel) throw new Error('boom'); },
            waitFor: async ({ state, timeout }) => { calls.push(['waitFor', sel, state]); waits.push(timeout); if (failOn === sel) throw new Error('boom'); },
        }) }),
    };
    const context = { newPage: async () => page, storageState: async (o) => { calls.push(['state', o]); return { cookies: [{ name: 'sid', value: 'state' }], origins: [] }; }, close: async () => calls.push(['close']) };
    return { calls, waits, browser: { newContext: async (o) => { calls.push(['context', o]); return context; } } };
}
const guardFake = (calls) => async () => ({ check() {}, bindPage() { calls.push(['bind']); }, retire() { calls.push(['retire']); } });
const args = (f) => ({ browser: f.browser, login: login(), origin: 'http://app.localhost:3000', options: { viewport: { width: 1280, height: 720 } }, guard: {}, timeout: 5_000, install: guardFake(f.calls) });

test('signing in fills the two fields, submits, waits for the signed-in mark and returns the state', async () => {
    const f = fakeBrowser();
    const state = await signIn(args(f));
    assert.deepEqual(state.cookies.map((c) => c.name), ['sid']);
    assert.deepEqual(f.calls.filter(([k]) => k !== 'context' && k !== 'state'), [['bind'], ['goto', 'http://app.localhost:3000/login', 5_000], ['fill', '#email', EMAIL], ['fill', '#password', PASSWORD], ['click', 'button[type=submit]'], ['waitFor', '#user-menu', 'visible'], ['retire'], ['close']]);
    const options = f.calls.find(([k]) => k === 'context')[1];
    assert.equal(options.recordVideo, undefined); assert.equal(options.recordHar, undefined);
});

// Firebase Auth keeps its signed-in user in IndexedDB: without it the recorded page opens on the welcome screen.
test('the state carries IndexedDB', async () => {
    const f = fakeBrowser(); await signIn(args(f));
    assert.deepEqual(f.calls.find(([k]) => k === 'state'), ['state', { indexedDB: true }]);
});

test("the sign-in follows the app's own redirect after the form, as most apps answer it", async () => {
    const f = fakeBrowser(); let given;
    await signIn({ ...args(f), install: async (_context, options) => { given = options; return guardFake(f.calls)(); } });
    assert.equal(given.followRedirects, true); assert.equal(given.origin, 'http://app.localhost:3000');
});

// A round starts from an app just reset: the sign-in is its first use, and every backend it calls answers cold.
test('the signed-in element has its own, longer wait, read when the wait starts', async () => {
    const f = fakeBrowser(); let left = 60_000;
    f.browser.newContext = ((open) => async (o) => { left = 22_000; return open(o); })(f.browser.newContext);
    await signIn({ ...args(f), signedInTimeout: () => Math.min(SIGNED_IN_TIMEOUT_MS, left) });
    assert.deepEqual(f.waits, [22_000]); assert.ok(SIGNED_IN_TIMEOUT_MS > GOTO_TIMEOUT_MS);
});

for (const [failOn, code] of [['goto', 'login_page'], ['#email', 'email_field'], ['#password', 'password_field'], ['button[type=submit]', 'submit'], ['#user-menu', 'not_signed_in']]) {
    test(`a failure at ${code} is named by its code and never by the page's message`, async () => {
        const f = fakeBrowser({ failOn });
        const err = await signIn(args(f)).catch((e) => e);
        assert.ok(err instanceof LoginError);
        assert.equal(err.code, code);
        assert.ok(!err.message.includes(PASSWORD) && !err.message.includes(EMAIL));
        assert.equal(f.calls.at(-1)[0], 'close');
    });
}

test('maskerOf masks an email local part as a whole token only, in any letter case', () => {
    const mask = maskerOf(undefined, [], ['admin']);
    assert.deepEqual(mask({ console: ['Hello ADMIN, GET /admin/users 200, Administrator, user=admin&x=1', 'badmin admin_panel'], url: 'http://app/admin/users?who=admin' }), {
        console: ['Hello [redacted:login], GET /admin/users 200, Administrator, user=[redacted:login]&x=1', 'badmin admin_panel'],
        url: 'http://app/admin/users?who=[redacted:login]',
    });
});

test('maskerOf masks a local part with URL-reserved characters in its encoded and form-decoded spellings, still as a whole token', () => {
    const mask = maskerOf(undefined, [], ['qa+kody']);
    assert.deepEqual(mask({ url: 'http://app/x?u=qa%2Bkody&v=qa%2bkody&w=QA%2BKODY', body: 'u=qa+kody&n=qa%20kody', text: 'Hi Qa Kody, qa kodys, /qa%2Bkody/x, xqa%2Bkody' }), {
        url: 'http://app/x?u=[redacted:login]&v=[redacted:login]&w=[redacted:login]',
        body: 'u=[redacted:login]&n=[redacted:login]',
        text: 'Hi [redacted:login], qa kodys, /qa%2Bkody/x, xqa%2Bkody',
    });
});
