// The guard fulfills the document, so Chromium knows no address for it and its Local Network Access check refuses the
// page's own requests to the app (plain http, private address) as CORS errors. Every browser the runner opens turns
// that check off; what a page may reach stays the guard's decision (network-guard.mjs) and the resolver rules'.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

const dir = new URL('./', import.meta.url);

test('every browser the runner launches lets the app call its own API', async () => {
    const launchers = [];
    for (const name of (await readdir(dir)).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'))) {
        // Without its comments: a flag or a launch only written about is not one.
        const source = (await readFile(new URL(name, dir), 'utf8')).replace(/^\s*\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
        if (!source.includes('chromium.launch(')) continue;
        launchers.push(name);
        const lists = [...source.matchAll(/--disable-features=([^'"`]+)/g)].map((m) => m[1].split(','));
        // Chromium keeps only the last --disable-features, so a second one would undo the first.
        assert.equal(lists.length, 1, `${name}: one --disable-features`);
        assert.ok(lists[0].includes('LocalNetworkAccessChecks'), `${name} keeps the check that blocks the app's own requests`);
        assert.match(source, /--host-resolver-rules=MAP \* ~NOTFOUND, EXCLUDE /, `${name}: only the app's host resolves`);
    }
    assert.deepEqual(launchers.sort(), ['explore-job.mjs', 'login-job.mjs', 'run-job.mjs']);
});
