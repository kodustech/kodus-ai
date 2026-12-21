// The learned login in a real Chromium against a real server: a form sign-in that answers with a redirect, then another
// (POST-redirect-GET, as Rails, Django, Laravel and the kodus web app do), signs in; the frontend's first request sends
// "Bearer null" and the session's token comes after it.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';

import { runLogin, SessionLoginError } from './login-job.mjs';
import { installNetworkGuard } from './network-guard.mjs';

async function chromiumOrSkip(t) {
    try {
        const { chromium } = await import('playwright-core');
        if (process.env.KODY_TEST_CHROMIUM) return { launch: (o) => chromium.launch({ ...o, executablePath: process.env.KODY_TEST_CHROMIUM }) };
        const b = await chromium.launch({ chromiumSandbox: false }); await b.close();
        return chromium;
    } catch (e) { t.skip(`no chromium: ${String(e?.message).slice(0, 60)}`); return undefined; }
}

const PAGES = {
    'GET /login': [200, { 'content-type': 'text/html' }, `<form method=post action=/session><input id=email name=e type=email><input id=password name=p type=password><button>go</button></form>`],
    'POST /session': [302, { location: '/', 'set-cookie': 'sid=synthetic-sid-0001; Path=/; HttpOnly' }, ''],
    'GET /': [302, { location: 'http://HOST/settings' }, ''],
    'GET /settings': [200, { 'content-type': 'text/html' }, `<div id=menu>signed in</div>
<script>fetch('/api/config', { headers: { authorization: 'Bearer ' + localStorage.getItem('token') } }).then(() => fetch('/api/me', { headers: { authorization: 'Bearer synthetic-token-0001' } }))</script>`],
    'GET /api/config': [200, { 'content-type': 'application/json' }, '{}'],
    'GET /api/me': [200, { 'content-type': 'application/json' }, '{}'],
    'GET /away': [200, { 'content-type': 'text/html' }, '<form method=post action=/leave><input id=email type=email><input id=password type=password><button>go</button></form>'],
    'POST /leave': [302, { location: '/hop' }, ''],
    'GET /hop': [302, { location: 'http://127.0.0.1:OTHER/' }, ''],
    // A signed-in page whose avatar answers with a redirect (ActiveStorage's /rails/active_storage/blobs/redirect/...),
    // to the app itself and to another host; the signed-in element shows once both images settled.
    'GET /login-avatar': [200, { 'content-type': 'text/html' }, `<form method=post action=/session-avatar><input id=email name=e type=email><input id=password name=p type=password><button>go</button></form>`],
    'POST /session-avatar': [302, { location: '/home', 'set-cookie': 'sid=synthetic-sid-0002; Path=/; HttpOnly' }, ''],
    'GET /home': [200, { 'content-type': 'text/html' }, `<img id=a src=/blobs/redirect/1><img id=b src=/blobs/redirect/2>
<script>let n=0;const done=()=>{if(++n===2)document.body.insertAdjacentHTML('beforeend','<div id=menu>signed in</div>')};for(const i of document.images){if(i.complete)done();else{i.onload=done;i.onerror=done}}</script>`],
    'GET /blobs/redirect/1': [302, { location: '/blobs/avatar.png' }, ''],
    'GET /blobs/redirect/2': [302, { location: 'http://127.0.0.1:OTHER/avatar.png' }, ''],
    'GET /blobs/avatar.png': [200, { 'content-type': 'image/png' }, ''],
};
// Every request the guard routed, by path: a followed hop must go through it again.
const recording = (paths) => async (context, opts) => {
    const route = context.route.bind(context);
    context.route = (pattern, handler) => route(pattern, (r) => { try { paths.push(new URL(r.request().url()).pathname); } catch { /* not a URL */ } return handler(r); });
    return installNetworkGuard(context, opts);
};

async function withServers(t, fn) {
    const chromium = await chromiumOrSkip(t);
    if (!chromium) return;
    let host;
    const other = createServer((req, res) => { other.hits = (other.hits ?? 0) + 1; res.end('other'); });
    const server = createServer((req, res) => {
        const [status, headers, body] = PAGES[`${req.method} ${req.url}`] ?? [404, {}, ''];
        res.writeHead(status, Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v.replace('HOST', host).replace('OTHER', String(other.address().port))])));
        req.resume(); req.on('end', () => res.end(body));
    });
    await new Promise((r) => other.listen(0, '127.0.0.1', r));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    host = `127.0.0.1:${server.address().port}`;
    const job = (path) => ({
        mode: 'login', origin: `http://${host}`, viewport: { width: 800, height: 600 }, timeoutMs: 20_000,
        script: { steps: [{ goto: path }, { fill: ['#email', 'qa@example.test'] }, { fill: ['#password', 'synthetic-pass-0001'] }, { click: 'button' }], signedIn: '#menu' },
        secretFills: [{ step: 1, field: 'email' }, { step: 2, field: 'password' }],
    });
    try { await fn({ chromium, job, other }); } finally { server.close(); other.close(); }
}

test('a sign-in that redirects within the app signs in, each hop through the guard, and keeps the first usable Authorization', (t) => withServers(t, async ({ chromium, job }) => {
    const paths = [];
    const out = await runLogin(job('/login'), { chromium, install: recording(paths) });
    assert.deepEqual(paths.filter((p) => ['/session', '/', '/settings'].includes(p)), ['/session', '/', '/settings'], 'each followed hop went through the guard');
    assert.equal(out.authorization, 'Bearer synthetic-token-0001');
    assert.ok(out.storageState.cookies.some((c) => c.name === 'sid' && c.value === 'synthetic-sid-0001'), 'the cookie the redirect set is kept');
}));

test('a sign-in redirected off the app (another port of the same machine) stops at its step, and nothing reaches it', (t) => withServers(t, async ({ chromium, job, other }) => {
    await assert.rejects(runLogin(job('/away'), { chromium }), (e) => e instanceof SessionLoginError && e.step === 3 && ['step_failed', 'not_signed_in'].includes(e.code));
    assert.equal(other.hits ?? 0, 0);
}));

// The sign-in context records nothing: a subresource that answers with a redirect (to the app or elsewhere) is aborted
// without ending the sign-in, never followed, and the account signs in.
test('a sign-in whose signed-in page loads a redirected subresource signs in, and the redirect is never followed', (t) => withServers(t, async ({ chromium, job, other }) => {
    const out = await runLogin(job('/login-avatar'), { chromium });
    assert.ok(out.storageState.cookies.some((c) => c.name === 'sid' && c.value === 'synthetic-sid-0002'));
    assert.equal(other.hits ?? 0, 0);
}));
