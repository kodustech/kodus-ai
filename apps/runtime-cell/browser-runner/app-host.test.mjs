import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { APP_HOST, appOrigin, DIAL_HOST, resolverRules } from './app-host.mjs';
import { runExplore } from './explore-job.mjs';
import { runLogin } from './login-job.mjs';
import { runJob } from './run-job.mjs';

test('the page host is a secure context over plain http, and Chromium dials it by the /etc/hosts name', () => {
    assert.match(APP_HOST, /\.localhost$/);
    assert.equal(resolverRules, `--host-resolver-rules=MAP ${APP_HOST} ${DIAL_HOST}, MAP * ~NOTFOUND, EXCLUDE ${DIAL_HOST}`);
});

test('the cell names the same two hosts', async () => {
    const go = await readFile(new URL('../internal/browser/browser.go', import.meta.url), 'utf8');
    assert.equal(/AppHost\s+= "([^"]+)"/.exec(go)?.[1], APP_HOST);
    assert.equal(/DialHost\s+= "([^"]+)"/.exec(go)?.[1], DIAL_HOST);
});

test('an origin is plain http on the app host and nothing more', () => {
    assert.equal(appOrigin(`http://${APP_HOST}:3000`)?.port, '3000');
    assert.equal(appOrigin(`http://${APP_HOST}`)?.hostname, APP_HOST);
    for (const bad of [undefined, '', `https://${APP_HOST}:3000`, `http://${APP_HOST}:3000/`, `http://u:p@${APP_HOST}:3000`, 'http://localhost:3000', `http://${DIAL_HOST}:3000`, `http://x.${APP_HOST}:3000`]) assert.equal(appOrigin(bad), undefined, String(bad));
});

// Chromium reads the last --disable-features only: a launch that writes its own list would bring the prompt back.
test('every launch passes the resolver rules once and one feature list, with Local Network Access off', async () => {
    const origin = `http://${APP_HOST}:3000`, viewport = { width: 800, height: 600 };
    const launches = {
        replay: (chromium) => runJob({ steps: [{ goto: '/' }], viewport, origin, timeoutMs: 5_000, evidence: 'lean' }, { chromium }),
        login: (chromium) => runLogin({ origin, script: { steps: [{ goto: '/' }, { click: 'a' }], signedIn: 'b' }, secretFills: [], viewport, timeoutMs: 5_000 }, { chromium }),
        explore: (chromium) => runExplore({ steps: [{ goto: '/' }], viewport, timeoutMs: 5_000 }, { origin, chromium }),
    };
    for (const [name, run] of Object.entries(launches)) {
        let args;
        await run({ launch: async (o) => { args = o.args; throw new Error('launch recorded'); } }).catch(() => {});
        assert.deepEqual(args.filter((a) => a.startsWith('--host-resolver-rules')), [resolverRules], name);
        const lists = args.filter((a) => a.startsWith('--disable-features='));
        assert.equal(lists.length, 1, name);
        assert.ok(lists[0].split('=')[1].split(',').includes('LocalNetworkAccessChecks'), name);
    }
});
