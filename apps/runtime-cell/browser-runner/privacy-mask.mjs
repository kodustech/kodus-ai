// Privacy mask for recorded pages (docs/runtime/environment-login.md "Residual risk"): the test account's email never
// reaches the video or a screenshot. The runner injects installMask into every frame before the page's own scripts;
// it replaces the values in text and attributes (and URL-encoded forms in them), keeps doing so (MutationObserver runs
// before paint), and hides a form control that holds one visually, without touching its real value.

export const MASK_TEXT = '••••••';
// Product max: 8 accounts x (email + local part) + 1 recipe login email = 18 values; 32 leaves room, still bounded.
export const MASK_MAX_VALUES = 32;
export const LOCAL_PART_MIN = 4;

/** The strings to hide for one account: the email, and its local part when long enough to not hit ordinary words. */
export function maskValuesOf(email) {
    if (typeof email !== 'string' || !email) return [];
    const at = email.indexOf('@');
    const local = at > 0 ? email.slice(0, at) : '';
    return local.length >= LOCAL_PART_MIN ? [email, local] : [email];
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
    const base = [...new Set(values.filter(Boolean))];
    if (!base.length) return;
    // Each value in the forms a URL or a form body carries it (%40 for @, %2B or + for +, + for a space); the regex is
    // case-insensitive, so %2b and %2B are one.
    const forms = new Set();
    for (const v of base) {
        forms.add(v);
        for (const f of [encodeURIComponent(v), encodeURI(v), v.replace(/@/g, '%40'), v.replace(/ /g, '+'), encodeURIComponent(v).replace(/%20/g, '+'), v.replace(/\+/g, '%2B'), v.replace(/\+/g, ' ')]) if (f) forms.add(f);
    }
    const list = [...forms].sort((a, b) => b.length - a.length);
    const source = list.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const re = new RegExp(source, 'gi');
    const has = new RegExp(source, 'i');
    const swap = (s) => (typeof s === 'string' && s ? s.replace(re, text) : s);
    const SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1 };
    // Attributes other code looks elements up by, the handlers' own code and srcdoc (the frame it loads is masked on its own): rewriting them would break the page, not hide anything.
    const KEEP_ATTR = /^(on|id$|name$|for$|form$|list$|headers$|srcdoc$|aria-(labelledby|describedby|controls|owns|activedescendant)$)/i;
    const KEEP_VALUE = { INPUT: 1, TEXTAREA: 1, OPTION: 1 };
    const roots = new WeakSet();
    const liveRoots = new Set();
    const framed = new WeakSet();
    const shown = new WeakSet();
    // A form control that holds a masked value stays intact (a form may submit it); only what it paints is hidden.
    const hide = (el) => {
        let on;
        try { on = has.test(el.value); } catch { return; }
        if (on === shown.has(el)) return;
        if (on) { el.style.setProperty('-webkit-text-security', 'disc', 'important'); shown.add(el); }
        else { el.style.removeProperty('-webkit-text-security'); shown.delete(el); }
    };
    const fixText = (n) => {
        const p = n.parentNode;
        if (p && p.nodeType === 1) {
            if (SKIP[p.nodeName]) return;
            if (p.nodeName === 'TEXTAREA') return hide(p); // its text is its default value
        }
        const next = swap(n.data);
        if (next !== n.data) n.data = next;
    };
    const fixAttrs = (el) => {
        const tag = el.nodeName;
        for (const a of Array.from(el.attributes)) {
            if (KEEP_ATTR.test(a.name) || (a.name === 'value' && KEEP_VALUE[tag])) continue;
            const next = swap(a.value);
            if (next === a.value) continue;
            if (a.namespaceURI) el.setAttributeNS(a.namespaceURI, a.name, next); else el.setAttribute(a.name, next);
        }
        if (tag === 'INPUT' || tag === 'TEXTAREA') hide(el);
    };
    const watchFrame = (el) => {
        try { const d = el.contentDocument; if (d) watch(d); } catch { /* cross-origin: its own init script covers it */ }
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
            }
        }
    };
    function watch(root) {
        if (roots.has(root)) return;
        roots.add(root);
        liveRoots.add(new WeakRef(root));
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
    // Typed values, and whatever else slips through (autofill, a realm the patch does not reach): before each paint.
    const tick = () => {
        for (const ref of liveRoots) {
            const r = ref.deref();
            if (!r) { liveRoots.delete(ref); continue; }
            for (const el of r.querySelectorAll('input,textarea')) hide(el);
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
