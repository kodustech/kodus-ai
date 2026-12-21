// The email mask in a real Chromium page: the header, a dropdown opened later and every painted attribute show no
// email, in pixels; the page's own text and attributes stay as written, so a step reads them and the app hydrates.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkJob, playSteps } from './steps.mjs';
import { maskerOf } from './login.mjs';
import { checkPrivacyMask, installMask, maskInit, maskValuesOf, MASK_MAX_VALUES, MASK_TEXT } from './privacy-mask.mjs';

const EMAIL = 'Jane.Tester@Example.test';
const LOCAL = 'Jane.Tester';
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

const escape = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// What the mask must cover: the email in any case, and the local part as a whole token.
const valuesSource = (email) => {
    const local = email.split('@')[0];
    return `${escape(email)}|(?<![\\p{L}\\p{N}_/])${escape(local)}(?![\\p{L}\\p{N}_/])`;
};
const SRC = valuesSource(EMAIL);
// In the page: each painted occurrence of the values in the given roots' text, and whether a highlight range covers it.
const OCCURRENCES = `(roots, src) => {
    const re = new RegExp(src, 'giu');
    const out = [];
    for (const root of roots) {
        const doc = root.ownerDocument ?? root;
        const ranges = [...(doc.defaultView.CSS?.highlights?.values() ?? [])].flatMap((h) => [...h]);
        const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            if (['SCRIPT', 'STYLE', 'TITLE', 'TEXTAREA', 'OPTION'].includes(n.parentNode?.nodeName)) continue;
            re.lastIndex = 0;
            for (let m = re.exec(n.data); m; m = re.exec(n.data)) {
                const covered = ranges.some((r) => r.startContainer === n && r.endContainer === n && r.startOffset <= m.index && r.endOffset >= m.index + m[0].length);
                const box = new Range(); box.setStart(n, m.index); box.setEnd(n, m.index + m[0].length);
                out.push({ text: m[0], covered, rects: [...box.getClientRects()].map((b) => ({ x: b.x, y: b.y, width: b.width, height: b.height })) });
            }
        }
    }
    return out;
}`;
const rootsOf = `(doc) => { const roots = [doc]; for (const el of doc.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot); return roots; }`;
const occurrences = (page, src = SRC) => page.evaluate(([occ, roots, s]) => (0, eval)(occ)((0, eval)(roots)(document), s), [OCCURRENCES, rootsOf, src]);
// The colours a clip of the page paints, decoded in the page itself (no image library in the runner).
const colours = async (page, clip) => {
    const png = await page.screenshot({ clip });
    return page.evaluate(async (b64) => {
        const img = new Image(); img.src = `data:image/png;base64,${b64}`; await img.decode();
        const c = new OffscreenCanvas(img.width, img.height); const g = c.getContext('2d'); g.drawImage(img, 0, 0);
        const d = g.getImageData(0, 0, img.width, img.height).data; const seen = new Set();
        for (let i = 0; i < d.length; i += 4) seen.add(`${d[i]},${d[i + 1]},${d[i + 2]}`);
        return [...seen];
    }, png.toString('base64'));
};
// Every occurrence is covered by the mask, and paints one solid box (inside its edges): no glyph shows.
async function assertPaintedSolid(page, found, what) {
    assert.ok(found.length > 0, `${what}: nothing to check`);
    for (const o of found) {
        assert.ok(o.covered, `${what}: "${o.text}" is not covered`);
        for (const r of o.rects) {
            if (r.width < 6 || r.height < 6) continue;
            const got = await colours(page, { x: r.x + 2, y: r.y + 2, width: r.width - 4, height: r.height - 4 });
            assert.deepEqual(got, ['128,128,128'], `${what}: "${o.text}" paints ${got.length} colours`);
        }
    }
}

test('the email and its local part never paint in text, inputs or shadow roots, before or after a click, and the text stays as written', async (t) => {
    const browser = await chromiumOrSkip(t);
    if (!browser) return;
    try {
        const context = await browser.newContext();
        const init = maskInit(maskValuesOf(EMAIL));
        await context.addInitScript(init.script, init.arg);
        const page = await context.newPage();
        await page.route('http://app.test/**', (r) => r.fulfill({ contentType: 'text/html', body: PAGE }));
        // Every frame of every navigation: each occurrence is covered before it paints.
        await page.addInitScript(`{
            window.__exposed = [];
            const occ = (0, eval)(${JSON.stringify(OCCURRENCES)}); const roots = (0, eval)(${JSON.stringify(rootsOf)});
            const sample = () => { if (document.documentElement) for (const o of occ(roots(document), ${JSON.stringify(SRC)})) if (!o.covered) window.__exposed.push(o.text); requestAnimationFrame(sample); };
            requestAnimationFrame(sample);
        }`);
        await page.goto('http://app.test/');
        assert.equal(await page.textContent('#h'), `Signed in as ${EMAIL}`, 'the page text is the real text');
        await assertPaintedSolid(page, await occurrences(page), 'header');
        assert.equal(await page.getAttribute('#i', 'placeholder'), MASK_TEXT, 'a painted attribute is rewritten');
        assert.equal(await page.getAttribute('#img', 'alt'), `avatar of ${MASK_TEXT}`);
        assert.equal(await page.$eval('#i', (el) => getComputedStyle(el).webkitTextSecurity), 'disc');
        await page.click('#b');
        await page.waitForSelector('#menu');
        assert.equal(await page.textContent('#menu'), `Logged: jane.tester (${EMAIL.toUpperCase()})`);
        const after = await occurrences(page);
        assert.ok(after.some((o) => o.text === 'shadow' || /JANE\.TESTER@/.test(o.text)), JSON.stringify(after.map((o) => o.text)));
        await assertPaintedSolid(page, after, 'dropdown and shadow root');
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        assert.deepEqual(await page.evaluate(() => window.__exposed), [], 'no frame ever painted it');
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
        const shown = await h.page.evaluate(([email, occ, src]) => {
            const sr = document.getElementById('host').attachShadow({ mode: 'closed' });
            sr.innerHTML = `<p id=p title="${email}">hi ${email}</p><input id=i>`;
            sr.getElementById('i').value = email;
            return new Promise((r) => requestAnimationFrame(() => r({ found: (0, eval)(occ)([sr], src), title: sr.getElementById('p').title, ok: sr.getElementById('i').value === email, sec: getComputedStyle(sr.getElementById('i')).webkitTextSecurity, mode: sr.mode })));
        }, [EMAIL, OCCURRENCES, SRC]);
        await assertPaintedSolid(h.page, shown.found, 'closed root');
        assert.equal(shown.title, EMAIL, 'an attribute nothing paints is left as written');
        assert.equal(shown.mode, 'closed', 'the page still gets a closed root');
        assert.equal(shown.ok, true);
        assert.equal(shown.sec, 'disc');
    } finally { await h.browser.close(); }
});

// What the app reads (data-*, framework state, links, handlers) keeps its value; what a browser paints from an
// attribute (generated content) is covered by a style rule, not by rewriting the attribute.
test('attributes the app reads keep their value, generated content from one is covered, and the title is left alone', async (t) => {
    const enc = encodeURIComponent(EMAIL);
    const pageProps = JSON.stringify({ component: 'Account', props: { user: { email: EMAIL } } }).replaceAll('"', '&quot;');
    const html = `<!doctype html><title>Account ${EMAIL}</title><style>body{margin:8px;font:16px sans-serif}#c{width:400px}#c::before{content:attr(data-who)}</style><div id=c data-who="${EMAIL}" data-x="${EMAIL}" aria-description="${EMAIL}"></div>
<div id=app data-page="${pageProps}"></div><div id=lw wire:snapshot="{&quot;data&quot;:{&quot;email&quot;:&quot;${EMAIL}&quot;}}"></div>
<a id=a href="/u?email=${enc}&e2=${EMAIL.replaceAll('@', '%40').toLowerCase()}">l</a><img id=m src="/p?e=${EMAIL.replaceAll('@', '%40')}"><svg><use id=u href="#x${EMAIL}"/></svg>
<button id=b onclick="/* ${EMAIL} */">b</button>`;
    const h = await open(t, html);
    const plain = await open(t, html, { withMask: false });
    if (!h) return;
    try {
        for (const x of [h, plain]) await x.page.route('http://app.test/p**', (r) => r.fulfill({ contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAAAAACw=', 'base64') }));
        await h.page.goto('http://app.test/'); await plain.page.goto('http://app.test/');
        const read = (page) => page.evaluate(() => {
            const attrs = {}; for (const el of document.querySelectorAll('body *')) for (const a of el.attributes) attrs[`${el.id}.${a.name}`] = a.value;
            const before = getComputedStyle(document.getElementById('c'), '::before');
            return { attrs, page: JSON.parse(document.getElementById('app').dataset.page).props.user.email, wire: JSON.parse(document.getElementById('lw').getAttribute('wire:snapshot')).data.email, color: before.color, title: document.title };
        });
        const masked = await read(h.page); const unmasked = await read(plain.page);
        assert.deepEqual(masked.attrs, unmasked.attrs, 'no attribute the app reads changes');
        assert.equal(masked.page, EMAIL, 'framework state (data-page) still parses to the real value');
        assert.equal(masked.wire, EMAIL, 'framework state (wire:snapshot) still parses to the real value');
        assert.equal(masked.title, `Account ${EMAIL}`, 'document.title is not painted in the page');
        assert.equal(masked.color, 'rgba(0, 0, 0, 0)', 'the generated content paints no glyph');
        // In pixels: the element that paints attr(data-who) shows no dark glyph, only the page and the mask's box.
        const box = await h.page.$eval('#c', (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
        const shown = await colours(h.page, box);
        assert.ok(shown.every((c) => c.split(',').every((v) => Number(v) >= 120)), shown.join(' '));
        assert.ok((await colours(plain.page, box)).some((c) => c.split(',').every((v) => Number(v) < 80)), 'the unmasked page paints the glyphs (the check would fail)');
    } finally { await h.browser.close(); await plain.browser.close(); }
});

test('an email with a plus is masked in its %2B, + and %40 forms where it paints, and links keep it', async (t) => {
    const plus = 'jane+qa@example.test';
    const h = await open(t, `<style>body{font:16px sans-serif}</style><p id=a>jane%2Bqa%40example.test</p><p id=b>jane+qa%40example.test</p><p id=c>jane%2bqa%40EXAMPLE.test</p><a id=d href="mailto:jane+qa@example.test">mail</a>`, { email: plus });
    if (!h) return;
    try {
        await h.page.goto('http://app.test/');
        const found = await occurrences(h.page, 'jane(\\+|%2B|%2b| )qa(@|%40)example\\.test');
        assert.equal(found.length, 3);
        await assertPaintedSolid(h.page, found, 'plus forms');
        assert.equal(await h.page.getAttribute('#d', 'href'), 'mailto:jane+qa@example.test', 'a link a page follows is left alone');
    } finally { await h.browser.close(); }
});

test('srcdoc, about:blank and script-written iframes are masked, including after they navigate', async (t) => {
    const h = await open(t, `<iframe id=s srcdoc="<p id=p>srcdoc ${EMAIL}</p><input id=i value='${EMAIL}'>"></iframe><iframe id=blank></iframe><button id=b>b</button>`);
    if (!h) return;
    try {
        await h.page.goto('http://app.test/');
        await h.page.waitForFunction(() => document.getElementById('s').contentDocument?.getElementById('p'));
        const out = await h.page.evaluate(async ([email, occ, src]) => {
            const blank = document.getElementById('blank');
            const d = blank.contentDocument; d.open(); d.write(`<p id=w>written ${email}</p>`); d.close();
            const made = document.createElement('iframe'); document.body.append(made);
            made.contentDocument.body.innerHTML = `<p id=m>made ${email}</p>`;
            const later = document.createElement('iframe'); later.srcdoc = `<p id=l>later ${email}</p>`; document.body.append(later);
            await new Promise((r) => later.addEventListener('load', r));
            await new Promise((r) => requestAnimationFrame(() => r()));
            // Each frame either covers each occurrence with its own highlight or no longer holds the value.
            const exposed = (f) => (0, eval)(occ)([f.contentDocument], src).filter((o) => !o.covered).map((o) => o.text);
            const input = document.getElementById('s').contentDocument.getElementById('i');
            // Where the written frame paints its value, in page coordinates.
            const box = blank.getBoundingClientRect();
            const painted = (0, eval)(occ)([blank.contentDocument], src).map((o) => ({ ...o, rects: o.rects.map((r) => ({ ...r, x: r.x + box.x + blank.clientLeft, y: r.y + box.y + blank.clientTop })) }));
            return { painted, srcdoc: exposed(document.getElementById('s')), blank: exposed(blank), made: exposed(made), later: exposed(later), input: input.value, sec: getComputedStyle(input).webkitTextSecurity };
        }, [EMAIL, OCCURRENCES, SRC]);
        for (const k of ['srcdoc', 'blank', 'made', 'later']) assert.deepEqual(out[k], [], k);
        await assertPaintedSolid(h.page, out.painted, 'a frame written with document.open');
        assert.equal(out.input, EMAIL);
        assert.equal(out.sec, 'disc');
    } finally { await h.browser.close(); }
});

test('without the init script the same page paints the email (the test would fail)', async (t) => {
    const browser = await chromiumOrSkip(t);
    if (!browser) return;
    try {
        const page = await (await browser.newContext()).newPage();
        await page.route('http://app.test/**', (r) => r.fulfill({ contentType: 'text/html', body: PAGE }));
        await page.goto('http://app.test/');
        const found = await occurrences(page);
        assert.ok(found.length > 0 && found.every((o) => !o.covered));
        await assert.rejects(assertPaintedSolid(page, found, 'unmasked'), /colours|not covered/);
    } finally { await browser.close(); }
});

test('the values: the email, plus its local part from 3 characters', () => {
    assert.deepEqual(maskValuesOf('jane@x.test'), ['jane@x.test', 'jane']);
    assert.deepEqual(maskValuesOf('abc@x.test'), ['abc@x.test', 'abc']);
    assert.deepEqual(maskValuesOf('qa@x.test'), ['qa@x.test']);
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

// The local part is a common word and a URL segment: masked as a whole token where a person reads it, never in what the page's
// behavior reads (href, action, class, data-*, a button's value, meta content).
const ADMIN = 'admin@acme.test';
test('a local part that is a common word keeps links, classes, forms and its text as written; where it paints, it is covered', async (t) => {
    const requests = [];
    const h = await open(t, `<!doctype html><title>Administrator console</title><meta name=who content="admin"><style>body{font:16px sans-serif}</style>
<a id=a class="admin-link" data-role="admin" href="/admin/users" title="open admin" aria-label="admin menu">Hello admin</a>
<p id=t>Administrator at ${ADMIN} (ADMIN@ACME.TEST), see /admin/users, latest, admin.</p>
<form id=f method=post action="/admin/save"><input name=u value="plain"><button id=s name=who value="admin" formaction="/admin/save2" style="--k:admin">go admin</button></form>`, { email: ADMIN });
    if (!h) return;
    try {
        await h.page.route('http://app.test/admin/**', (r) => { requests.push(`${r.request().method()} ${new URL(r.request().url()).pathname} ${r.request().postData() ?? ''}`); return r.fulfill({ contentType: 'text/html', body: '<p id=arrived>ok</p>' }); });
        await h.page.goto('http://app.test/');
        await h.page.waitForTimeout(100);
        const dom = await h.page.evaluate(() => {
            const a = document.getElementById('a'); const b = document.getElementById('s');
            return { href: a.getAttribute('href'), cls: a.className, data: a.dataset.role, meta: document.querySelector('meta').content, action: document.getElementById('f').getAttribute('action'), formaction: b.getAttribute('formaction'), bvalue: b.getAttribute('value'), style: b.getAttribute('style'),
                aText: a.textContent, title: a.title, label: a.getAttribute('aria-label'), p: document.getElementById('t').textContent, docTitle: document.title };
        });
        assert.deepEqual([dom.href, dom.cls, dom.data, dom.meta, dom.action, dom.formaction, dom.bvalue, dom.style], ['/admin/users', 'admin-link', 'admin', 'admin', '/admin/save', '/admin/save2', 'admin', '--k:admin']);
        assert.deepEqual([dom.aText, dom.title, dom.label, dom.docTitle], ['Hello admin', 'open admin', 'admin menu', 'Administrator console'], 'text and attributes stay as written');
        assert.equal(dom.p, `Administrator at ${ADMIN} (ADMIN@ACME.TEST), see /admin/users, latest, admin.`);
        const found = await occurrences(h.page, valuesSource(ADMIN));
        assert.deepEqual(found.map((o) => o.text), ['admin', ADMIN, 'ADMIN@ACME.TEST', 'admin', 'admin'], 'whole tokens only: not Administrator, not /admin/users');
        await assertPaintedSolid(h.page, found, 'local part');
        await h.page.click('#a');
        await h.page.waitForSelector('#arrived');
        await h.page.goBack();
        await h.page.click('#s');
        await h.page.waitForSelector('#arrived');
        assert.deepEqual(requests, ['GET /admin/users ', 'POST /admin/save2 u=plain&who=admin']);
    } finally { await h.browser.close(); }
});

test('a local part with a plus is covered in its %2B and form-decoded spellings, as a whole token', async (t) => {
    const h = await open(t, `<style>body{font:16px sans-serif}</style><p id=a>Hello qa+kody, qa%2Bkody, qa%2bkody and Qa Kody</p><p id=b>qa kodys, xqa%2Bkody</p><a id=c title="qa%2Bkody" href="/x?u=qa%2Bkody">go</a>`, { email: 'qa+kody@acme.test' });
    if (!h) return;
    try {
        await h.page.goto('http://app.test/');
        await h.page.waitForTimeout(100);
        const dom = await h.page.evaluate(() => ({ a: document.getElementById('a').textContent, b: document.getElementById('b').textContent, title: document.getElementById('c').title, href: document.getElementById('c').getAttribute('href') }));
        assert.equal(dom.a, 'Hello qa+kody, qa%2Bkody, qa%2bkody and Qa Kody');
        assert.equal(dom.title, 'qa%2Bkody');
        assert.equal(dom.href, '/x?u=qa%2Bkody', 'a URL a page reads is left alone');
        const covered = await h.page.evaluate(() => [...CSS.highlights.values()].flatMap((hl) => [...hl]).map((r) => [r.startContainer.parentNode.id, r.toString()]));
        assert.ok(covered.every(([id]) => id === 'a'), `nothing in #b is a whole token: ${JSON.stringify(covered)}`);
        assert.deepEqual(covered.map((c) => c[1]).sort(), ['Qa Kody', 'qa%2Bkody', 'qa%2bkody', 'qa+kody'].sort());
    } finally { await h.browser.close(); }
});

test('the local part is not masked inside an input whose value is only a longer word, and a field holding it is hidden by style', async (t) => {
    const h = await open(t, '<input id=a value="Administrator"><input id=b value="admin"><input id=c value="administrator admin">', { email: ADMIN });
    if (!h) return;
    try {
        await h.page.goto('http://app.test/');
        assert.equal(await SECURITY(h.page, '#a'), 'none');
        assert.equal(await SECURITY(h.page, '#b'), 'disc');
        assert.equal(await SECURITY(h.page, '#c'), 'disc');
        assert.equal(await h.page.inputValue('#b'), 'admin', 'the value itself is intact');
    } finally { await h.browser.close(); }
});

// The page replaces the style: the field is hidden again before the next paint, in pixels (not only by the property).
for (const [name, reset] of [
    ['removeAttribute', (el) => el.removeAttribute('style')],
    ['setAttribute', (el) => el.setAttribute('style', 'opacity:1')],
    ['cssText', (el) => { el.style.cssText = ''; }],
]) {
    test(`a page that resets the field's style (${name}) shows the same pixels as the masked field`, async (t) => {
        const html = `<style>body{margin:8px}#i{width:260px}</style><input id=i value="${EMAIL}">`;
        const h = await open(t, html);
        const plain = await open(t, html, { withMask: false });
        if (!h) return;
        try {
            await h.page.goto('http://app.test/'); await plain.page.goto('http://app.test/');
            const masked = await h.page.locator('#i').screenshot();
            const unmasked = await plain.page.locator('#i').screenshot();
            assert.notDeepEqual(masked, unmasked, 'the mask paints differently');
            await h.page.evaluate(`(${reset.toString()})(document.getElementById('i'))`);
            await h.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
            assert.equal(await SECURITY(h.page, '#i'), 'disc');
            assert.deepEqual(await h.page.locator('#i').screenshot(), masked, 'pixels equal the masked state');
        } finally { await h.browser.close(); await plain.browser.close(); }
    });
}

// A step reads the page as the app wrote it; the value read is masked afterwards, in what the round returns.
test('expectText and getAttribute read the real text through the mask, and the read value is masked in the result', async (t) => {
    const h = await open(t, `<header id=h>Signed in as ${EMAIL}</header><a id=a data-who="${EMAIL}" href="/me">me</a>`);
    if (!h) return;
    try {
        let clock = 0;
        const out = await playSteps({
            steps: [{ goto: '/' }, { expectText: ['#h', `Signed in as ${EMAIL}`] }, { expectText: ['#h', 'Signed in as'] }, { getAttribute: ['#a', 'data-who'] }],
            origin: 'http://app.test', page: h.page, shoot: async () => undefined, now: () => (clock += 10), deadline: 60_000,
        });
        assert.deepEqual(out.map((s) => s.ok), [true, true, true, true], JSON.stringify(out));
        assert.equal(out[3].value, EMAIL);
        const masked = maskerOf(undefined, [EMAIL, EMAIL.toLowerCase(), EMAIL.toUpperCase()], [LOCAL])(out);
        assert.ok(!/jane\.tester/i.test(JSON.stringify(masked)), JSON.stringify(masked));
        await assertPaintedSolid(h.page, await occurrences(h.page), 'header');
    } finally { await h.browser.close(); }
});

// A server-rendered page hydrates by comparing its markup with what its code renders: the mask changes neither, so
// it causes no console error a round would compare.
test('a server-rendered page hydrates with no console error from the mask', async (t) => {
    const props = JSON.stringify({ user: { email: EMAIL } }).replaceAll('"', '&quot;');
    const html = `<!doctype html><div id=root data-props="${props}"><p id=h>Signed in as ${EMAIL}</p><input id=i value="${EMAIL}"></div>
<script>
  const props = JSON.parse(document.getElementById('root').dataset.props);
  const want = 'Signed in as ' + props.user.email;
  if (document.getElementById('h').textContent !== want) console.error('Hydration failed: server text did not match the client');
  if (document.getElementById('i').getAttribute('value') !== props.user.email) console.error('Hydration failed: attribute did not match');
  queueMicrotask(() => { document.getElementById('h').textContent = want; });
</script>`;
    const h = await open(t, html);
    if (!h) return;
    try {
        const errors = [];
        h.page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text()); });
        h.page.on('pageerror', (e) => errors.push(String(e)));
        await h.page.goto('http://app.test/');
        await h.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        assert.deepEqual(errors, []);
        await assertPaintedSolid(h.page, await occurrences(h.page), 'hydrated text');
    } finally { await h.browser.close(); }
});

test('a select whose option holds the value paints no text, and a step still picks the option by its label', async (t) => {
    const h = await open(t, `<style>body{font:16px sans-serif}</style><select id=s><option value=1>${EMAIL}</option><option value=2>other</option></select><select id=o><option>plain</option></select>`);
    if (!h) return;
    try {
        await h.page.goto('http://app.test/');
        assert.equal(await h.page.$eval('#s', (el) => getComputedStyle(el).color), 'rgba(0, 0, 0, 0)');
        assert.notEqual(await h.page.$eval('#o', (el) => getComputedStyle(el).color), 'rgba(0, 0, 0, 0)', 'other selects stay readable');
        await h.page.selectOption('#s', { label: 'other' });
        await h.page.selectOption('#s', { label: EMAIL });
        assert.equal(await h.page.inputValue('#s'), '1');
    } finally { await h.browser.close(); }
});
