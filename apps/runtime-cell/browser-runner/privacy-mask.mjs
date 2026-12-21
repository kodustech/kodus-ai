// Privacy mask for recorded pages (docs/runtime/environment-login.md "Residual risk"): the test account's email never
// reaches the video or a screenshot. The runner injects installMask into every frame before the page's own scripts.
// It hides what is painted, never what the page reads: the text of the page stays as the server and the app wrote it
// (a step reads it, the framework hydrates it, the app parses its state from it) and is covered by a CSS highlight that
// paints a solid box over each value. Only what a browser paints from an attribute changes: a placeholder or an alt is
// rewritten, a form control or a select that holds a value is hidden by style, and generated content
// (content: attr(...)) of an element whose attribute holds an email is covered by a style rule. A same-origin frame
// (about:blank, srcdoc, script-written) is covered the same way from its parent. SVG text, which a highlight does not
// cover, and a browser without the Highlight API fall back to rewriting the text.

export const MASK_TEXT = '••••••';
// Product max: 8 accounts x (email + local part) + 1 recipe login email = 18 values; 32 leaves room, still bounded.
export const MASK_MAX_VALUES = 32;
export const LOCAL_PART_MIN = 3;

/**
 * The strings to hide for one account: the email (an entry with an "@": masked everywhere), and its local part when long
 * enough (an entry with none: masked only as a whole token, in text and display attributes, never in a URL or an
 * attribute the page's behavior reads).
 */
export function maskValuesOf(email) {
    if (typeof email !== 'string' || !email) return [];
    const at = email.indexOf('@');
    const local = at > 0 ? email.slice(0, at) : '';
    return local.length >= LOCAL_PART_MIN ? [email, local] : [email];
}

/**
 * The spellings of a local part a URL or a form body carries: as is, percent-encoded (the regex is case-insensitive, so
 * %2b is %2B), and with "+" decoded as a space ("qa+kody" is "qa%2Bkody" in a query and "qa kody" once a form is
 * decoded). Mirrored inline in installMask (it runs in the page) and by the cell's redact.TokenForms.
 */
export function tokenForms(v) {
    const spaced = v.replace(/\+/g, ' ');
    return [...new Set([v, encodeURIComponent(v), spaced, encodeURIComponent(spaced), encodeURIComponent(spaced).replace(/%20/g, '+')].filter(Boolean))];
}

/** Checked values of a job: 0 to MASK_MAX_VALUES one-line strings; never logged. */
export function checkPrivacyMask(values) {
    if (values === undefined) return [];
    if (!Array.isArray(values) || values.length > MASK_MAX_VALUES || values.some((v) => typeof v !== 'string' || !v || v.length > 512 || /[\r\n]/.test(v))) return null;
    return [...new Set(values)];
}

/**
 * Runs inside the page (serialized by Playwright's addInitScript): it must stay self-contained.
 * @param {{values: string[], text: string}} cfg
 */
export function installMask(cfg) {
    const { values, text } = cfg;
    const all = [...new Set(values.filter(Boolean))];
    const base = all.filter((v) => v.includes('@'));
    const locals = all.filter((v) => !v.includes('@'));
    if (!all.length) return;
    // Each value in the forms a URL or a form body carries it (%40 for @, %2B or + for +, + for a space); the regex is
    // case-insensitive, so %2b and %2B are one.
    const forms = new Set();
    for (const v of base) {
        forms.add(v);
        for (const f of [encodeURIComponent(v), encodeURI(v), v.replace(/@/g, '%40'), v.replace(/ /g, '+'), encodeURIComponent(v).replace(/%20/g, '+'), v.replace(/\+/g, '%2B'), v.replace(/\+/g, ' ')]) if (f) forms.add(f);
    }
    const list = [...forms].sort((a, b) => b.length - a.length);
    const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const source = list.map(escape).join('|');
    // An email never matches when there is none to hide (a never-matching class).
    const re = new RegExp(source || '(?!)', 'gi');
    const has = new RegExp(source || '(?!)', 'i');
    // A local part ("admin") is a common word and a URL segment: masked only as a whole token (not inside a longer word,
    // not next to a "/"), and only where a person reads it.
    const localForms = new Set();
    for (const v of locals) {
        const spaced = v.replace(/\+/g, ' ');
        for (const f of [v, encodeURIComponent(v), spaced, encodeURIComponent(spaced), encodeURIComponent(spaced).replace(/%20/g, '+')]) if (f) localForms.add(f);
    }
    const localSource = [...localForms].sort((a, b) => b.length - a.length).map(escape).join('|');
    const TOKEN = '(?<![\\p{L}\\p{N}_/])(?:' + localSource + ')(?![\\p{L}\\p{N}_/])';
    const reLocal = localSource ? new RegExp(TOKEN, 'giu') : undefined;
    const hasLocal = localSource ? new RegExp(TOKEN, 'iu') : undefined;
    const swap = (s) => (typeof s === 'string' && s ? s.replace(re, text) : s);
    const swapText = (s) => { const out = swap(s); return reLocal && typeof out === 'string' && out ? out.replace(reLocal, text) : out; };
    const matches = (v) => has.test(v) || (hasLocal ? hasLocal.test(v) : false);
    // The attributes a browser paints: the only ones rewritten where a highlight covers the text.
    const PAINTED_ATTR = /^(placeholder|alt)$/i;
    // Where no highlight can (a browser without the API): the attributes a person reads, as before.
    const DISPLAY_ATTR = /^(title|alt|placeholder|label|aria-label|aria-description|aria-valuetext|aria-placeholder)$/i;
    const SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1 };
    // Attributes other code looks elements up by, the handlers' own code and srcdoc (the frame it loads is masked on its own): rewriting them would break the page, not hide anything.
    const KEEP_ATTR = /^(on|id$|name$|for$|form$|list$|headers$|srcdoc$|aria-(labelledby|describedby|controls|owns|activedescendant)$)/i;
    const KEEP_VALUE = { INPUT: 1, TEXTAREA: 1, OPTION: 1 };
    const SVG = 'http://www.w3.org/2000/svg';
    const roots = new WeakSet();
    const liveRoots = new Set();
    const framed = new WeakSet();
    // The highlight: a solid box where each value is painted. One per document this copy watches (its own, and a frame
    // it reaches through contentDocument), made with that document's own constructors; its shadow roots adopt the same
    // sheet. Its name is not the page's to guess, and the tick puts it back if the page clears the registry or its
    // style sheets (document.open does).
    const NAME = 'kody-mask-' + Math.random().toString(36).slice(2, 10);
    const RULE = 'color:transparent!important;-webkit-text-fill-color:transparent!important;background-color:#808080!important;text-shadow:none!important;text-decoration:none!important';
    const paints = new WeakMap();
    const paintOf = (doc) => {
        if (!doc) return undefined;
        let st = paints.get(doc);
        if (st !== undefined) return st || undefined;
        st = null;
        try {
            const w = doc.defaultView;
            const highlight = new w.Highlight();
            highlight.priority = 1_000_000;
            w.CSS.highlights.set(NAME, highlight);
            const sheet = new w.CSSStyleSheet();
            sheet.replaceSync(`::highlight(${NAME}){${RULE}}`);
            st = { w, highlight, sheet, attrs: new Set() };
        } catch { st = null; }
        paints.set(doc, st);
        return st || undefined;
    };
    const adopt = (root) => {
        const st = paintOf(root.ownerDocument ?? root);
        if (!st) return;
        try { if (!root.adoptedStyleSheets.includes(st.sheet)) root.adoptedStyleSheets = [...root.adoptedStyleSheets, st.sheet]; } catch { /* not a document or a shadow root */ }
        try { if (st.w.CSS.highlights.get(NAME) !== st.highlight) st.w.CSS.highlights.set(NAME, st.highlight); } catch { /* registry gone */ }
    };
    // Generated content an attribute paints (content: attr(data-who)): covered by a rule on that attribute's value.
    const coverAttr = (doc, name) => {
        const st = paintOf(doc);
        if (!st || st.attrs.has(name) || st.attrs.size >= 64 || !/^[a-z_:][-a-z0-9_:.]*$/i.test(name)) return;
        st.attrs.add(name);
        try {
            const attr = st.w.CSS.escape(name);
            const sel = base.map((v) => `[${attr}*=${JSON.stringify(v)} i]`).flatMap((a) => [`${a}::before`, `${a}::after`]).join(',');
            st.sheet.insertRule(`${sel}{${RULE}}`, st.sheet.cssRules.length);
        } catch { /* a name the selector cannot hold, or the frame is gone */ }
    };
    // A form control that holds a masked value stays intact (a form may submit it); only what it paints is hidden. The
    // property is checked every time: a page that resets the style (removeAttribute, setAttribute, cssText) loses it
    // and gets it back before the next paint (the observer on its style attribute, and the per-frame check).
    const PROP = '-webkit-text-security';
    const mine = new WeakSet();
    const hide = (el) => {
        let on;
        try { on = matches(el.value); } catch { return; }
        const set = el.style.getPropertyValue(PROP) === 'disc' && el.style.getPropertyPriority(PROP) === 'important';
        if (on && !set) { el.style.setProperty(PROP, 'disc', 'important'); mine.add(el); }
        else if (!on && mine.has(el)) { el.style.removeProperty(PROP); mine.delete(el); }
    };
    // A select paints its chosen option's text outside the page's own text (a highlight does not reach it): a select
    // with an option that holds a value paints no text at all. Its options stay as written, so a step picks one by label.
    const hideSelect = (el) => {
        let on = false;
        try { for (const o of el.options) if (matches(o.text) || matches(o.label)) { on = true; break; } } catch { return; }
        const set = el.style.getPropertyValue('color') === 'transparent' && el.style.getPropertyPriority('color') === 'important';
        if (on && !set) { el.style.setProperty('color', 'transparent', 'important'); el.style.setProperty('-webkit-text-fill-color', 'transparent', 'important'); mine.add(el); }
        else if (!on && mine.has(el)) { el.style.removeProperty('color'); el.style.removeProperty('-webkit-text-fill-color'); mine.delete(el); }
    };
    const selectOf = (n) => (n && n.closest ? n.closest('select') : null);
    // The ranges of a text node's values, live: the highlight follows the text as it moves on screen.
    const ranges = new WeakMap();
    const cover = (n, highlight) => {
        for (const r of ranges.get(n) ?? []) highlight.delete(r);
        const fresh = [];
        for (const pattern of reLocal ? [re, reLocal] : [re]) {
            pattern.lastIndex = 0;
            for (let m = pattern.exec(n.data); m; m = pattern.exec(n.data)) {
                if (!m[0]) { pattern.lastIndex++; continue; }
                const r = n.ownerDocument.createRange();
                r.setStart(n, m.index);
                r.setEnd(n, m.index + m[0].length);
                fresh.push(r);
                highlight.add(r);
            }
        }
        if (fresh.length) ranges.set(n, fresh); else ranges.delete(n);
    };
    const fixText = (n) => {
        const p = n.parentNode;
        if (p && p.nodeType === 1) {
            if (Object.hasOwn(SKIP, p.nodeName)) return;
            if (p.nodeName === 'TEXTAREA') return hide(p); // its text is its default value
            if (p.nodeName === 'OPTION' || p.nodeName === 'OPTGROUP') { const sel = selectOf(p); if (sel) hideSelect(sel); }
        }
        const st = p && p.namespaceURI === SVG ? undefined : paintOf(n.ownerDocument);
        if (st) return cover(n, st.highlight);
        const next = swapText(n.data);
        if (next !== n.data) n.data = next;
    };
    const fixAttrs = (el) => {
        const tag = el.nodeName;
        const painted = paintOf(el.ownerDocument);
        for (const a of Array.from(el.attributes)) {
            if (KEEP_ATTR.test(a.name) || (a.name === 'value' && Object.hasOwn(KEEP_VALUE, tag))) continue;
            if (painted) {
                if (!PAINTED_ATTR.test(a.name)) { if (has.test(a.value)) coverAttr(el.ownerDocument, a.name); continue; }
                const next = swapText(a.value);
                if (next !== a.value) el.setAttribute(a.name, next);
                continue;
            }
            const next = DISPLAY_ATTR.test(a.name) ? swapText(a.value) : swap(a.value);
            if (next === a.value) continue;
            if (a.namespaceURI) el.setAttributeNS(a.namespaceURI, a.name, next); else el.setAttribute(a.name, next);
        }
        if (tag === 'INPUT' || tag === 'TEXTAREA') hide(el);
        else if (tag === 'SELECT') hideSelect(el);
        else if (tag === 'OPTION') { const sel = selectOf(el); if (sel) hideSelect(sel); }
    };
    // A frame this copy reaches (about:blank, srcdoc, script-written, same origin) is covered from here as well: its own
    // copy, when the init script ran there, may not outlive a document.open.
    const watchFrame = (el) => {
        try {
            const d = el.contentDocument;
            if (d) watch(d);
        } catch { /* cross-origin: its own init script covers it */ }
        if (!framed.has(el)) { framed.add(el); el.addEventListener('load', () => watchFrame(el)); }
    };
    const walk = (node) => {
        if (node.nodeType === 3) return fixText(node);
        if (node.nodeType === 1) {
            fixAttrs(node);
            if (node.shadowRoot) watch(node.shadowRoot);
            if (node.nodeName === 'IFRAME' || node.nodeName === 'FRAME') watchFrame(node);
        }
        if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return;
        for (let c = node.firstChild; c; c = c.nextSibling) walk(c);
    };
    const onRecords = (records) => {
        for (const r of records) {
            if (r.type === 'characterData') { if (r.target.nodeType === 3) fixText(r.target); }
            else if (r.type === 'attributes') { if (r.target.nodeType === 1) fixAttrs(r.target); }
            else {
                for (const n of r.addedNodes) walk(n);
                if (r.target.nodeName === 'TEXTAREA') hide(r.target);
                else { const sel = r.target.nodeName === 'SELECT' ? r.target : selectOf(r.target); if (sel) hideSelect(sel); }
            }
        }
    };
    function watch(root) {
        if (roots.has(root)) return;
        roots.add(root);
        liveRoots.add(new WeakRef(root));
        adopt(root);
        const observer = new MutationObserver(onRecords);
        // From document start: the root may have no children yet; observe() on the document itself sees them arrive.
        observer.observe(root, { characterData: true, childList: true, attributes: true, subtree: true });
        walk(root);
    }
    watch(document);
    // Closed roots too: the page holds the root attachShadow returns, so the patch does as well, whatever the mode.
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
        const root = attach.call(this, init);
        watch(root);
        return root;
    };
    // A control's value set by property is not a mutation: look again as the setter returns, so no frame shows it.
    for (const proto of [HTMLInputElement.prototype, HTMLTextAreaElement.prototype]) {
        for (const prop of ['value', 'defaultValue']) {
            const d = Object.getOwnPropertyDescriptor(proto, prop);
            if (d && d.set) Object.defineProperty(proto, prop, { ...d, set(v) { d.set.call(this, v); hide(this); } });
        }
        const range = proto.setRangeText;
        if (range) proto.setRangeText = function (...args) { const out = range.apply(this, args); hide(this); return out; };
    }
    // Typed values, and whatever else slips through (autofill, a realm the patch does not reach): before each paint. The
    // highlight and its style sheet are put back if the page dropped them, and the ranges of removed text let go.
    const tick = () => {
        for (const ref of liveRoots) {
            const r = ref.deref();
            if (!r) { liveRoots.delete(ref); continue; }
            adopt(r);
            if (r.nodeType === 9) { const st = paintOf(r); if (st) for (const range of [...st.highlight]) if (range.collapsed) st.highlight.delete(range); }
            for (const el of r.querySelectorAll('input,textarea')) hide(el);
            for (const el of r.querySelectorAll('select')) hideSelect(el);
        }
        requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    const again = () => { walk(document); };
    document.addEventListener('input', again, true);
    document.addEventListener('DOMContentLoaded', again, true);
    addEventListener('load', again, true);
}

/** The script the runner hands to context.addInitScript, or undefined when there is nothing to hide. */
export function maskInit(values) {
    if (!values.length) return undefined;
    return { script: installMask, arg: { values, text: MASK_TEXT } };
}
