// The email mask in a real Chromium page: the header, a dropdown opened later and every attribute show no email.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkJob } from './steps.mjs';
import { installMask, maskInit, maskValuesOf, MASK_TEXT } from './privacy-mask.mjs';

const EMAIL = 'Jane.Tester@Example.test';
const PAGE = `<!doctype html><html><head><title>Account ${EMAIL}</title></head><body>
<header id="h">Signed in as ${EMAIL}</header>
<input id="i" value="${EMAIL}" placeholder="jane.tester">
<img id="img" alt="avatar of JANE.TESTER" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
<button id="b" onclick="
  const e=['Jane','Tester'].join('.')+'@Example.test';const d=document.createElement('div');d.id='menu';d.textContent='Logged: '+e.split('@')[0].toLowerCase()+' ('+e.toUpperCase()+')';
  document.body.append(d);
  const host=document.createElement('div');const sr=host.attachShadow({mode:'open'});sr.innerHTML='<p id=sp>shadow '+e+'</p>';document.body.append(host);
">menu</button></body></html>`;

async function chromiumOrSkip(t) {
    try {
        const { chromium } = await import('playwright-core');
        const browser = await chromium.launch({ chromiumSandbox: false, ...(process.env.KODY_TEST_CHROMIUM ? { executablePath: process.env.KODY_TEST_CHROMIUM } : {}) });
        return browser;
    } catch (e) { t.skip(`no chromium: ${String(e?.message).slice(0, 60)}`); return undefined; }
}

const dump = (page) => page.evaluate(() => {
    const out = [document.documentElement.outerHTML];
    out.push(document.getElementById('i').value, document.title);
    for (const el of document.querySelectorAll('div')) if (el.shadowRoot) out.push(el.shadowRoot.innerHTML);
    return out.join('\n');
});

test('the email and its local part never show in text, attributes, inputs or shadow roots, before or after a click', async (t) => {
    const browser = await chromiumOrSkip(t);
    if (!browser) return;
    try {
        const context = await browser.newContext();
        const init = maskInit(maskValuesOf(EMAIL));
        await context.addInitScript(init.script, init.arg);
        const page = await context.newPage();
        await page.route('http://app.test/**', (r) => r.fulfill({ contentType: 'text/html', body: PAGE }));
        // Every frame of every navigation sees the page only through the mask: sample on each animation frame.
        await page.addInitScript(() => {
            window.__seen = [];
            const sample = () => { window.__seen.push(document.documentElement ? document.documentElement.outerHTML : ''); requestAnimationFrame(sample); };
            requestAnimationFrame(sample);
        });
        await page.goto('http://app.test/');
        const leaked = (s) => /jane\.tester/i.test(s);
        assert.ok(!leaked(await dump(page)), 'header, title, input, alt');
        assert.match(await page.textContent('#h'), new RegExp(MASK_TEXT));
        await page.click('#b');
        await page.waitForSelector('#menu');
        const after = await dump(page);
        assert.ok(!leaked(after), 'dropdown and shadow root');
        assert.ok(!leaked(await page.evaluate(() => window.__seen.join('\n'))), 'no frame ever painted it');
        assert.match(await page.textContent('#menu'), /Logged: •{6} \(•{6}\)/);
    } finally { await browser.close(); }
});

test('without the init script the same page shows the email (the test would fail)', async (t) => {
    const browser = await chromiumOrSkip(t);
    if (!browser) return;
    try {
        const page = await (await browser.newContext()).newPage();
        await page.route('http://app.test/**', (r) => r.fulfill({ contentType: 'text/html', body: PAGE }));
        await page.goto('http://app.test/');
        assert.match(await dump(page), /jane\.tester/i);
    } finally { await browser.close(); }
});

test('the values: the email, plus its local part from 4 characters', () => {
    assert.deepEqual(maskValuesOf('jane@x.test'), ['jane@x.test', 'jane']);
    assert.deepEqual(maskValuesOf('abc@x.test'), ['abc@x.test']);
    assert.deepEqual(maskValuesOf(undefined), []);
    assert.equal(maskInit([]), undefined);
    assert.equal(typeof installMask, 'function');
});

test('a job carries the mask list and refuses a malformed one', () => {
    const base = { steps: [{ goto: '/' }], viewport: { width: 800, height: 600 }, origin: 'http://app.kody.internal:3000', timeoutMs: 5000 };
    assert.deepEqual(checkJob({ ...base, privacyMask: ['a@b.test'] }).privacyMask, ['a@b.test']);
    assert.equal(checkJob(base).privacyMask, undefined);
    assert.throws(() => checkJob({ ...base, privacyMask: 'a@b.test' }), /privacy mask/);
    assert.throws(() => checkJob({ ...base, privacyMask: ['a\nb'] }), /privacy mask/);
});
