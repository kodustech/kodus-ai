// The email mask in a real Chromium page: the header, a dropdown opened later and every attribute show no email.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkJob } from './steps.mjs';
import { checkPrivacyMask, installMask, maskInit, maskValuesOf, MASK_MAX_VALUES, MASK_TEXT } from './privacy-mask.mjs';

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

// The markup without a form control's own value (kept intact, hidden by style: see the control tests).
const SERIALIZE = `(root) => { const c = root.cloneNode(true); for (const el of c.querySelectorAll('input,textarea')) { el.removeAttribute('value'); if (el.nodeName === 'TEXTAREA') el.textContent = ''; } return c.outerHTML; }`;
const dump = (page) => page.evaluate((ser) => {
    const out = [eval(ser)(document.documentElement)];
    out.push(document.title);
    for (const el of document.querySelectorAll('div')) if (el.shadowRoot) out.push(el.shadowRoot.innerHTML);
    return out.join('\n');
}, SERIALIZE);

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
        await page.addInitScript(`{
            window.__seen = [];
            const SER = ${JSON.stringify(SERIALIZE)};
            const sample = () => { window.__seen.push(document.documentElement ? (0, eval)(SER)(document.documentElement) : ''); requestAnimationFrame(sample); };
            requestAnimationFrame(sample);
        }`);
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

const open = async (t, html, { email = EMAIL, withMask = true, route = 'http://app.test/**' } = {}) => {
    const browser = await chromiumOrSkip(t);
    if (!browser) return undefined;
    const context = await browser.newContext({ viewport: { width: 800, height: 500 } });
    if (withMask) { const init = maskInit(maskValuesOf(email)); await context.addInitScript(init.script, init.arg); }
    const page = await context.newPage();
    await page.route(route, (r) => r.fulfill({ contentType: 'text/html', body: html }));
    return { browser, page, context };
};
const SECURITY = (page, sel) => page.$eval(sel, (el) => getComputedStyle(el).webkitTextSecurity);

test('a field holding the email keeps its real value and is hidden by style, never rewritten', async (t) => {
    const h = await open(t, `<form id=f><input id=i type=email name=e value="${EMAIL}"><textarea id=ta>${EMAIL}</textarea><input id=ok value="plain"></form>`);
    if (!h) return;
    const unmasked = await open(t, `<form id=f><input id=i type=email name=e value="${EMAIL}"><textarea id=ta>${EMAIL}</textarea><input id=ok value="plain"></form>`, { withMask: false });
    try {
        await h.page.goto('http://app.test/'); await unmasked.page.goto('http://app.test/');
        assert.equal(await h.page.inputValue('#i'), EMAIL);
        assert.equal(await h.page.inputValue('#ta'), EMAIL);
        assert.equal(await h.page.$eval('#i', (el) => el.getAttribute('value')), EMAIL);
        assert.equal(await h.page.evaluate(() => new URLSearchParams(new FormData(document.getElementById('f'))).get('e')), EMAIL, 'the form submits the real email');
        assert.equal(await SECURITY(h.page, '#i'), 'disc');
        assert.equal(await SECURITY(h.page, '#ta'), 'disc');
        assert.equal(await SECURITY(h.page, '#ok'), 'none', 'other fields stay readable');
        assert.notDeepEqual(await h.page.screenshot(), await unmasked.page.screenshot(), 'it paints differently from the unmasked page');
    } finally { await h.browser.close(); await unmasked.browser.close(); }
});

test('a value set by property, setRangeText, typing or textContent is hidden at once, before any frame', async (t) => {
    const h = await open(t, '<input id=i><input id=j><textarea id=ta></textarea><textarea id=tb></textarea>');
    if (!h) return;
    try {
        await h.page.goto('http://app.test/');
        const sync = await h.page.evaluate((email) => {
            const get = (id) => document.getElementById(id);
            const out = {};
            get('i').value = email; out.value = getComputedStyle(get('i')).webkitTextSecurity;
            get('ta').value = email; out.textarea = getComputedStyle(get('ta')).webkitTextSecurity;
            get('j').setRangeText(email); out.range = getComputedStyle(get('j')).webkitTextSecurity;
            get('tb').textContent = email; return new Promise((r) => queueMicrotask(() => { out.text = getComputedStyle(get('tb')).webkitTextSecurity; r(out); }));
        }, EMAIL);
        assert.deepEqual(sync, { value: 'disc', textarea: 'disc', range: 'disc', text: 'disc' });
        assert.equal(await h.page.inputValue('#i'), EMAIL);
        // Typed by a person: hidden once the value is complete; cleared again, readable again.
        await h.page.fill('#j', ''); await h.page.type('#j', EMAIL);
        assert.equal(await SECURITY(h.page, '#j'), 'disc');
        assert.equal(await h.page.inputValue('#j'), EMAIL);
        await h.page.fill('#j', 'other');
        assert.equal(await SECURITY(h.page, '#j'), 'none');
    } finally { await h.browser.close(); }
});

test('a closed shadow root is masked as well', async (t) => {
    const h = await open(t, '<div id=host></div>');
    if (!h) return;
    try {
        await h.page.goto('http://app.test/');
        const shown = await h.page.evaluate((email) => {
            const sr = document.getElementById('host').attachShadow({ mode: 'closed' });
            sr.innerHTML = `<p id=p title="${email}">hi ${email}</p><input id=i>`;
            sr.getElementById('i').value = email;
            return new Promise((r) => requestAnimationFrame(() => r({ html: sr.innerHTML, ok: sr.getElementById('i').value === email, sec: getComputedStyle(sr.getElementById('i')).webkitTextSecurity, mode: sr.mode })));
        }, EMAIL);
        assert.ok(!/jane\.tester/i.test(shown.html), shown.html);
        assert.equal(shown.mode, 'closed', 'the page still gets a closed root');
        assert.equal(shown.ok, true);
        assert.equal(shown.sec, 'disc');
    } finally { await h.browser.close(); }
});

test('every attribute, document.title and URL-encoded forms are masked', async (t) => {
    const enc = encodeURIComponent(EMAIL);
    const h = await open(t, `<style>#c::before{content:attr(data-who)}</style><div id=c data-who="${EMAIL}" data-x="${EMAIL.split('@')[0]}" aria-description="${EMAIL}"></div>
<a id=a href="/u?email=${enc}&e2=${EMAIL.replace('@', '%40').toLowerCase()}">l</a><img id=m src="/p?e=${EMAIL.replace('@', '%40')}"><svg><use id=u href="#x${EMAIL}"/></svg>
<button id=b onclick="/* ${EMAIL} */">b</button>`);
    if (!h) return;
    try {
        await h.page.route('http://app.test/p**', (r) => r.fulfill({ contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAAAAACw=', 'base64') }));
        await h.page.goto('http://app.test/');
        const out = await h.page.evaluate(async (email) => {
            const attrs = []; for (const el of document.querySelectorAll('body *')) for (const a of el.attributes) if (a.name !== 'onclick') attrs.push(a.value);
            document.title = `Hi ${email}`;
            await new Promise((r) => requestAnimationFrame(() => r()));
            return { attrs: attrs.join('\n'), before: getComputedStyle(document.getElementById('c'), '::before').content, title: document.title, onclick: document.getElementById('b').getAttribute('onclick') };
        }, EMAIL);
        assert.ok(!/jane|tester|example\.test/i.test(out.attrs), out.attrs);
        assert.ok(!/jane|tester/i.test(out.before), out.before);
        assert.ok(!/jane|tester/i.test(out.title), out.title);
        assert.ok(out.title.includes(MASK_TEXT));
        assert.match(out.onclick, /Jane/, 'event handler code is left alone');
    } finally { await h.browser.close(); }
});

test('an email with a plus is masked in its %2B, + and %40 forms', async (t) => {
    const plus = 'jane+qa@example.test';
    const h = await open(t, `<a id=a href="/x?e=jane%2Bqa%40example.test">1</a><a id=b href="/x?e=jane+qa%40example.test">2</a><a id=c href="/x?e=jane%2bqa%40EXAMPLE.test">3</a><a id=d href="mailto:jane+qa@example.test">4</a>`, { email: plus });
    if (!h) return;
    try {
        await h.page.goto('http://app.test/');
        const hrefs = await h.page.$$eval('a', (as) => as.map((a) => a.getAttribute('href')));
        for (const href of hrefs) assert.ok(!/jane|qa(%|@)|example/i.test(href), href);
    } finally { await h.browser.close(); }
});

test('srcdoc, about:blank and script-written iframes are masked, including after they navigate', async (t) => {
    const h = await open(t, `<iframe id=s srcdoc="<p id=p>srcdoc ${EMAIL}</p><input id=i value='${EMAIL}'>"></iframe><iframe id=blank></iframe><button id=b>b</button>`);
    if (!h) return;
    try {
        await h.page.goto('http://app.test/');
        await h.page.waitForFunction(() => document.getElementById('s').contentDocument?.getElementById('p'));
        const out = await h.page.evaluate(async (email) => {
            const blank = document.getElementById('blank');
            const d = blank.contentDocument; d.open(); d.write(`<p id=w>written ${email}</p>`); d.close();
            const made = document.createElement('iframe'); document.body.append(made);
            made.contentDocument.body.innerHTML = `<p id=m>made ${email}</p>`;
            const later = document.createElement('iframe'); later.srcdoc = `<p id=l>later ${email}</p>`; document.body.append(later);
            await new Promise((r) => later.addEventListener('load', r));
            await new Promise((r) => requestAnimationFrame(() => r()));
            const text = (f) => { const c = f.contentDocument.body.cloneNode(true); for (const el of c.querySelectorAll('input')) el.removeAttribute('value'); return c.innerHTML; };
            const input = document.getElementById('s').contentDocument.getElementById('i');
            return { srcdoc: text(document.getElementById('s')), blank: text(blank), made: text(made), later: text(later), input: input.value, sec: getComputedStyle(input).webkitTextSecurity };
        }, EMAIL);
        for (const k of ['srcdoc', 'blank', 'made', 'later']) assert.ok(!/jane\.tester/i.test(out[k]), `${k}: ${out[k]}`);
        assert.equal(out.input, EMAIL);
        assert.equal(out.sec, 'disc');
    } finally { await h.browser.close(); }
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

test('a job takes up to 32 mask values (8 accounts x email + local part + the recipe login) and no more', () => {
    assert.equal(MASK_MAX_VALUES, 32);
    const many = (n) => Array.from({ length: n }, (_, i) => `v${i}@x.test`);
    assert.equal(checkPrivacyMask(many(32)).length, 32);
    assert.equal(checkPrivacyMask(many(18)).length, 18);
    assert.equal(checkPrivacyMask(many(33)), null);
    const base = { steps: [{ goto: '/' }], viewport: { width: 800, height: 600 }, origin: 'http://app.kody.internal:3000', timeoutMs: 5000 };
    assert.equal(checkJob({ ...base, privacyMask: many(32) }).privacyMask.length, 32);
    assert.throws(() => checkJob({ ...base, privacyMask: many(33) }), /privacy mask/);
});
