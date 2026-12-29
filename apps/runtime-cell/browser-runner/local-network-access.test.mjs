// The guard fulfills the document, so Chromium knows no address for it and its Local Network Access check refuses the
// page's own requests to the app (plain http, private address) as CORS errors. Every browser the runner opens turns
// that check off; what a page may reach stays the guard's decision (network-guard.mjs) and the resolver rules'.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

import { disabledFeatures, resolverRules } from './app-host.mjs';

const dir = new URL('./', import.meta.url);

test('every browser the runner launches lets the app call its own API', async () => {
    assert.equal(disabledFeatures('A', 'B'), '--disable-features=A,B,LocalNetworkAccessChecks');
    assert.match(resolverRules, /^--host-resolver-rules=MAP app\.localhost \S+, MAP \* ~NOTFOUND, EXCLUDE /);
    const launchers = [];
    for (const name of (await readdir(dir)).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'))) {
        // Without its comments: a flag or a launch only written about is not one.
        const source = (await readFile(new URL(name, dir), 'utf8')).replace(/^\s*\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
        if (!source.includes('chromium.launch(')) continue;
        launchers.push(name);
        // Both flags come from app-host.mjs, once per launch: Chromium keeps only the last --disable-features, so one
        // written by hand would undo the shared list.
        assert.equal(source.match(/\bdisabledFeatures\(/g)?.length, 1, `${name}: one list of disabled features`);
        assert.equal(source.match(/\bresolverRules\b(?=\s*[,\]])/g)?.length, 1, `${name}: only the app's host resolves`);
        assert.doesNotMatch(source, /--disable-features|--host-resolver-rules/, `${name}: flags are not written by hand`);
    }
    assert.deepEqual(launchers.sort(), ['explore-job.mjs', 'login-job.mjs', 'run-job.mjs']);
});
