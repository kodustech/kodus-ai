// Privacy mask for recorded pages (docs/runtime/environment-login.md "Residual risk"): the test account's email never
// reaches the video or a screenshot. The runner injects installMask into every frame before the page's own scripts;
// it replaces the values in text, attributes and inputs, and keeps doing so (MutationObserver runs before paint).

export const MASK_TEXT = '••••••';
export const MASK_MAX_VALUES = 8;
export const LOCAL_PART_MIN = 4;

/** The strings to hide for one account: the email, and its local part when long enough to not hit ordinary words. */
export function maskValuesOf(email) {
    if (typeof email !== 'string' || !email) return [];
    const at = email.indexOf('@');
    const local = at > 0 ? email.slice(0, at) : '';
    return local.length >= LOCAL_PART_MIN ? [email, local] : [email];
}

/** Checked values of a job: 0 to 8 one-line strings; never logged. */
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
    const list = [...new Set(values.filter(Boolean))].sort((a, b) => b.length - a.length);
    if (!list.length) return;
    const re = new RegExp(list.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
    const swap = (s) => (typeof s === 'string' && s ? s.replace(re, text) : s);
    const ATTRS = ['title', 'value', 'placeholder', 'aria-label', 'alt'];
    const SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1 };
    const roots = new WeakSet();
    const fixText = (n) => {
        const p = n.parentNode;
        if (p && p.nodeType === 1 && SKIP[p.nodeName]) return;
        const next = swap(n.data);
        if (next !== n.data) n.data = next;
    };
    const fixAttrs = (el) => {
        for (const a of ATTRS) {
            const v = el.getAttribute(a);
            const next = swap(v);
            if (v !== null && next !== v) el.setAttribute(a, next);
        }
        const tag = el.nodeName;
        if (tag === 'INPUT' || tag === 'TEXTAREA') {
            const v = el.value;
            const next = swap(v);
            if (next !== v) el.value = next;
        }
    };
    const walk = (node) => {
        if (node.nodeType === 3) return fixText(node);
        if (node.nodeType === 1) {
            fixAttrs(node);
            if (node.shadowRoot) watch(node.shadowRoot);
        }
        if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return;
        for (let c = node.firstChild; c; c = c.nextSibling) walk(c);
    };
    const onRecords = (records) => {
        for (const r of records) {
            if (r.type === 'characterData') { if (r.target.nodeType === 3) fixText(r.target); }
            else if (r.type === 'attributes') { if (r.target.nodeType === 1) fixAttrs(r.target); }
            else for (const n of r.addedNodes) walk(n);
        }
    };
    function watch(root) {
        if (roots.has(root)) return;
        roots.add(root);
        const observer = new MutationObserver(onRecords);
        // From document start: the root may have no children yet; observe() on the document itself sees them arrive.
        observer.observe(root, { characterData: true, childList: true, attributes: true, subtree: true });
        walk(root);
    }
    watch(document);
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
        const root = attach.call(this, init);
        if (init && init.mode === 'open') watch(root);
        return root;
    };
    // A form control's typed or script-set value is a property, not a mutation: look again on input and before paint.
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
