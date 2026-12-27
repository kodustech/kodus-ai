import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { APP_HOST, appOrigin, DIAL_HOST, disabledFeatures, resolverRules } from './app-host.mjs';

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
test('every launch opens the page through the shared switches', async () => {
    assert.equal(disabledFeatures('A', 'B'), '--disable-features=A,B,LocalNetworkAccessChecks');
    for (const name of ['run-job.mjs', 'login-job.mjs', 'explore-job.mjs']) {
        const source = await readFile(new URL(`./${name}`, import.meta.url), 'utf8');
        assert.equal(source.split('disabledFeatures(').length, 2, name);
        assert.ok(source.includes('resolverRules'), name);
        assert.doesNotMatch(source, /--disable-features|--host-resolver-rules/, name);
    }
});
