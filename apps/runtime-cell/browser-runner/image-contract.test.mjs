import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// A final image inheriting Playwright keeps every browser layer even if a
// subsequent RUN deletes the files. The selected files must cross a stage.
function stages(dockerfile) {
    return dockerfile.split('\n').filter((line) => /^FROM /i.test(line)).map((line) => {
        const parts = line.trim().split(/\s+/);
        return { base: parts[1], alias: parts[2]?.toLowerCase() === 'as' ? parts[3] : undefined };
    });
}
test('final runtime ancestry never includes the full Playwright image', async () => {
    const file = await readFile(new URL('./Dockerfile', import.meta.url), 'utf8');
    const all = stages(file), named = new Map(all.filter((s) => s.alias).map((s) => [s.alias, s.base]));
    let base = all.at(-1).base; const seen = new Set();
    while (named.has(base)) { assert.ok(!seen.has(base), 'stage ancestry cycle'); seen.add(base); base = named.get(base); }
    assert.match(base, /^ubuntu:24\.04@sha256:[a-f0-9]{64}$/);
    for (const stage of all) if (!named.has(stage.base)) assert.match(stage.base, /@sha256:[a-f0-9]{64}$/);
});
test('browser payload is explicitly limited and package installation stays in a builder', async () => {
    const file = await readFile(new URL('./Dockerfile', import.meta.url), 'utf8');
    const final = file.slice(file.toUpperCase().lastIndexOf('\nFROM '));
    const copies = final.split('\n').filter((line) => /^COPY .*\/ms-playwright\//.test(line));
    assert.equal(copies.length, 2, 'only headless-shell and bundled ffmpeg may cross into final');
    assert.ok(copies.some((line) => /\/chromium_headless_shell-1248\//.test(line)));
    assert.ok(copies.some((line) => /\/ffmpeg-1013\//.test(line)));
    assert.doesNotMatch(final, /npm\s+(?:ci|install)|yarn\s+(?:install|add)|playwright(?:-core)?\s+install/);
    assert.match(file, /npm ci .*--ignore-scripts/);
    assert.match(final, /USER 10001:10001/);
});

// A module the runner imports that the image does not carry fails at start, in every round of every customer.
test('every module the runner imports is in the build context and copied into the image', async () => {
    const dockerfile = await readFile(new URL('./Dockerfile', import.meta.url), 'utf8');
    const ignore = (await readFile(new URL('./.dockerignore', import.meta.url), 'utf8')).split('\n');
    const copied = new Set(dockerfile.split('\n').filter((line) => /^COPY [^-]/.test(line)).flatMap((line) => line.split(/\s+/).slice(1, -1)));
    const seen = new Set(), queue = ['runner.mjs'];
    while (queue.length) {
        const name = queue.pop();
        if (seen.has(name)) continue;
        seen.add(name);
        const source = await readFile(new URL(`./${name}`, import.meta.url), 'utf8');
        for (const match of source.matchAll(/from\s*['"]\.\/([a-z0-9-]+\.mjs)['"]/g)) queue.push(match[1]);
    }
    assert.ok(seen.has('service-routes.mjs'), 'the walk reaches the service routes');
    for (const name of seen) {
        assert.ok(ignore.includes(`!${name}`), `${name} is not in .dockerignore's allow list`);
        assert.ok(copied.has(name), `${name} is not copied into the image`);
    }
});
