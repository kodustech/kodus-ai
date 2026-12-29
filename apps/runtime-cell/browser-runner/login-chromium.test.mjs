// A sign-in and the round after it in a real Chromium, on a single-page app served as its developers serve it: the page on
// one port, its API on another, crypto.randomUUID on load, and calls that never stop once signed in. Fakes cannot show
// what the browser itself refuses (a secure context, Local Network Access). Skipped without a browser; CI requires it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { APP_HOST, DIAL_HOST } from './app-host.mjs';
import { runJob } from './run-job.mjs';
import { runLogin } from './login-job.mjs';

const TOKEN = 'synthetic-token-0001';
const page = (api) => `<!doctype html><body><div id=root></div><script type=module>
const root = document.getElementById('root'), API = 'http://localhost:${api}';
async function home() {
    const me = await fetch(API + '/me', { headers: { 'x-token': localStorage.token, 'x-request-id': crypto.randomUUID() } });
    root.innerHTML = '<h1 id=home>Orders of ' + (await me.json()).name + '</h1>';
    setInterval(() => { fetch(API + '/poll').catch(() => {}); fetch('/beat', { method: 'POST', body: 'x' }).catch(() => {}); }, 15);
}
function login() {
    root.innerHTML = '<form><input id=email type=email><input id=password type=password><button>in</button></form>';
    document.querySelector('form').onsubmit = async (ev) => {
        ev.preventDefault();
        localStorage.token = (await (await fetch(API + '/login', { method: 'POST', body: '{}' })).json()).token;
        home();
    };
}
localStorage.token ? home() : login();
</script></body>`;

const listen = async (t, handler) => {
    const server = createServer(handler);
    await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    return server.address().port;
};

/** Chromium as the runner launches it, dialing this machine: here no /etc/hosts line names DIAL_HOST. */
async function chromiumOrSkip(t) {
    const executable = process.env.KODY_TEST_CHROMIUM ? { executablePath: process.env.KODY_TEST_CHROMIUM } : {};
    try {
        const { chromium } = await import('playwright-core');
        const launch = (o) => chromium.launch({ ...o, ...executable, args: o.args.map((a) => a.replaceAll(DIAL_HOST, '127.0.0.1')) });
        await (await launch({ chromiumSandbox: false, args: [] })).close();
        return { launch };
    } catch (e) { t.skip(`no chromium: ${e?.code ?? e?.name}`); return undefined; }
}

async function app(t) {
    const api = await listen(t, (req, res) => {
        req.resume();
        res.setHeader('access-control-allow-origin', req.headers.origin ?? '*');
        res.setHeader('access-control-allow-headers', 'x-token,x-request-id');
        if (req.url === '/login') return res.end(JSON.stringify({ token: TOKEN }));
        return res.end(JSON.stringify(req.headers['x-token'] === TOKEN ? { name: 'Shop' } : {}));
    });
    const hosts = new Set();
    const port = await listen(t, (req, res) => { req.resume(); hosts.add(req.headers.host); res.setHeader('content-type', 'text/html'); res.end(req.method === 'GET' ? page(api) : ''); });
    return { origin: `http://${APP_HOST}:${port}`, hosts };
}

const viewport = { width: 800, height: 600 };

test('a round signs in on an app that keeps calling its API, and plays its steps signed in', async (t) => {
    const chromium = await chromiumOrSkip(t);
    if (!chromium) return;
    const { origin, hosts } = await app(t);
    const login = { path: '/', email: 'a.person@example.test', password: 'synthetic-pw-1', emailSelector: '#email', passwordSelector: '#password', submitSelector: 'button', signedInSelector: '#home' };
    const { result } = await runJob({ steps: [{ goto: '/' }, { waitFor: '#home' }, { expectText: ['#home', 'Orders of Shop'] }], viewport, origin, timeoutMs: 30_000, evidence: 'lean', login }, { chromium });
    assert.equal(result.failure, undefined);
    assert.deepEqual(result.steps.map((s) => s.ok), [true, true, true]);
    assert.deepEqual([...hosts], [new URL(origin).host], 'the app is asked by the name the page is opened at');
});

test('a learned sign-in returns the session of an app that keeps calling its API', async (t) => {
    const chromium = await chromiumOrSkip(t);
    if (!chromium) return;
    const { origin } = await app(t);
    const script = { steps: [{ goto: '/' }, { fill: ['#email', 'a.person@example.test'] }, { fill: ['#password', 'synthetic-pw-1'] }, { click: 'button' }], signedIn: '#home' };
    const { storageState } = await runLogin({ origin, script, secretFills: [{ step: 1, field: 'email' }, { step: 2, field: 'password' }], viewport, timeoutMs: 30_000 }, { chromium });
    assert.deepEqual(storageState.origins.map((o) => [o.origin, o.localStorage]), [[origin, [{ name: 'token', value: TOKEN }]]]);
});

test('a text that changed is a mismatch with its value and screenshot, and an image the app answers is reported for coverage', async (t) => {
    const chromium = await chromiumOrSkip(t);
    if (!chromium) return;
    const port = await listen(t, (req, res) => {
        if (req.url === '/api/avatar/1') { res.setHeader('content-type', 'image/svg+xml'); return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>'); }
        res.setHeader('content-type', 'text/html');
        return res.end('<!doctype html><link rel=icon href="data:,"><h1>orders</h1><img src="/api/avatar/1">');
    });
    const origin = `http://${APP_HOST}:${port}`;
    const { result } = await runJob({ steps: [{ goto: '/' }, { expectText: ['h1', 'invoices'] }, { screenshot: 'end' }], viewport, origin, timeoutMs: 12_000, evidence: 'lean' }, { chromium });
    assert.equal(result.failure, undefined);
    assert.deepEqual([result.steps[1].error, result.steps[1].value, result.steps[1].screenshot], ['mismatch', 'orders', 0]);
    assert.equal(result.networkComplete, true);
    assert.deepEqual(result.network.map((n) => n.url), [`${origin}/`]);
    assert.deepEqual(result.servedFiles.map((f) => [f.url, f.status]), [[`${origin}/api/avatar/1`, 200]]);
});
