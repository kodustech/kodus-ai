// Rules of the Deep Scan scoreboard. Pure: no model, no network, no file
// access, no TypeScript. scoreboard.js turns a scan export plus the product's
// copy builders into the `model` these functions read; the tests hand-write
// small models. Three numbers, each with the list behind it:
//   1. harmful or unproven advice
//   2. false greens
//   3. daily questions, answered / answered with a stated gap / not answerable
// A list item carries {where, rule, path, count, rowKey, copy} and never the
// text of a file or a value that looks like a secret.

// ---------------------------------------------------------------------------
// 1. Harmful or unproven advice
// ---------------------------------------------------------------------------

/** The steps that cannot be undone or can break a working path. One table, one test per row. */
const DESTRUCTIVE = [
    // Base forms only: "Removing it does not remove it" describes, it does not order.
    { id: 'remove', re: /\bremove\b/i },
    { id: 'delete', re: /\bdelete\b/i },
    { id: 'drop', re: /\bdrop\b/i },
    { id: 'rewrite-history', re: /\brewrite (the |its |git )?history\b|\bfilter-repo\b|\bfilter-branch\b/i },
    { id: 'rotate', re: /\brotate\b/i },
    { id: 'revoke', re: /\brevoke\b|\bdeactivate\b/i },
    { id: 'narrow', re: /\bnarrow\b/i },
    { id: 'disable', re: /\bdisable\b/i },
];

/** A sentence inside one of these says when the step applies, so it is not an unconditional order. */
const CONDITION_FRAMES = [
    /\bif\b/i, // also "only if"
    /\bunless\b/i,
    /\bwhen it holds\b/i,
    /\bdid not open\b/i,
    /\bnot traced\b/i,
    /\bcheck first\b/i,
    /\bonly when\b/i, // "only when nothing else needs it, delete it"
];

/** The words just before a verb that turn it into "do not ...". */
const NEGATION_BEFORE = /\b(not|never|no longer|without|n't)\s+(\w+\s+)?$/i;

/** Sentences of one string. A newline also ends one (a ready block follows a sentence). */
function sentences(text) {
    return String(text)
        .split(/\n+|(?<=[.!?])\s+(?=[A-Z0-9"'(])/)
        .map((s) => s.trim())
        .filter(Boolean);
}

/** The destructive verbs a sentence orders, without a condition frame; empty when none. */
function destructiveOrders(sentence) {
    if (CONDITION_FRAMES.some((re) => re.test(sentence))) return [];
    const hits = [];
    for (const { id, re } of DESTRUCTIVE) {
        const m = re.exec(sentence);
        if (!m) continue;
        if (NEGATION_BEFORE.test(sentence.slice(0, m.index))) continue;
        hits.push(id);
    }
    return hits;
}

/**
 * The evidence a row can hold for an order, from stored fields only. A field
 * that is missing means no evidence: old scans never carry these.
 */
const evidence = {
    /** Every job the note says is unused was traced through its steps and local actions. */
    idToken: (jobs) => {
        const unused = (jobs || []).filter((j) => j && j.needed === false);
        return unused.length > 0 && unused.every((j) => j.tracedAll === true);
    },
    /** The name of the file says it is a credential; a "maybe" kind and an unopened file do not. */
    sensitive: (files, maybeKinds) =>
        files.length > 0 && files.every((f) => f.opened !== false && !!f.kind && !(maybeKinds || []).includes(f.kind)),
    /** The account answered that the key works today. */
    secret: (risks) => risks.length > 0 && risks.every((r) => r.live === true || (r.key && r.key.state === 'active')),
    /**
     * The scan read the exact line and it is the defect itself (a literal
     * secret in a config, an invisible character): the step removes only that.
     */
    readInFile: (rowKey) => READ_IN_FILE_ROWS.includes(rowKey),
};

const READ_IN_FILE_ROWS = [
    'agent:mcp-literal-secret',
    'agent:agent-file-secret',
    'agent:hidden-instructions',
    'agent:agent-metadata-address',
];

/**
 * items: [{ field, rowKey, path, count, copy, text, evidence }]. One finding per
 * row (rowKey), listing every field of it that orders a step without evidence.
 */
function harmfulAdvice(items) {
    const byRow = new Map();
    for (const item of items) {
        if (item.evidence === true) continue;
        const verbs = new Set();
        for (const s of sentences(item.text)) for (const v of destructiveOrders(s)) verbs.add(v);
        if (!verbs.size) continue;
        let row = byRow.get(item.rowKey);
        if (!row) {
            row = { where: [], rule: new Set(), path: item.path || '', count: item.count || 1, rowKey: item.rowKey, copy: item.copy };
            byRow.set(item.rowKey, row);
        }
        row.where.push(item.field);
        for (const v of verbs) row.rule.add(v);
        // A stored string and a rebuilt one in one row: say the weaker source.
        if (item.copy !== row.copy) row.copy = item.copy;
    }
    return [...byRow.values()].map((r) => ({
        where: [...new Set(r.where)].join('+'),
        rule: 'destructive-without-evidence:' + [...r.rule].sort().join(','),
        path: r.path,
        count: r.count,
        rowKey: r.rowKey,
        copy: r.copy,
    }));
}

// ---------------------------------------------------------------------------
// 2. False greens
// ---------------------------------------------------------------------------

const nonEmpty = (v) => Array.isArray(v) && v.length > 0;
const fmt = (n) => Number(n).toLocaleString('en-US');
const green = (where, rule, extra = {}) => ({ where, rule, path: '', count: 1, rowKey: where, copy: 'stored', ...extra });

const NO_TERRAFORM = /\bno terraform files\b|\b0 terraform\b/i;
const NOT_IN_LIST = /\bnot in the [\d,]+ packages?\b/i;
const NO_FINDINGS = /\b(no (cloud )?findings|0 findings|none found|no risks?|clean|all clear)\b/i;
// A "none" said under a negation ("not clean", "is not the same as clean",
// "never clean", "isn't all clear") says the opposite: drop it before testing.
const NEGATED_NONE = /\b(?:not|never|isn't|aren't|wasn't)\s+(?:(?:the\s+same\s+as|equal\s+to|yet|necessarily|fully|a|an)\s+)*(?:no (?:cloud )?findings|0 findings|none found|no risks?|clean|all clear)\b/gi;
const saysNoFindings = (t) => NO_FINDINGS.test(String(t).replace(NEGATED_NONE, ' '));
const PACKAGE_COUNT = /\b[\d,]+ (dependency links|packages|package versions)\b/i;
const FILE_COUNT = /\b[\d,]+ (container|workflow|agent|terraform)? ?files\b/i;
const CUT_WORDS = /not read|not listed|not checked|unread|beyond|of the|of \d/i;
const PIN_COUNT = /\bpin the (\d[\d,]*) (workflow )?actions\b/i;

/**
 * model: {
 *   strings: [{ field, rowKey, copy, text }],
 *   gate: { result, partialCause, readGaps, partial },
 *   readGaps: [], filesBeyondPlan,
 *   sources: [{ agentRisks, agentCoverage, packagesCut, containerGap, terraformFiles, actionsDistinct }],
 *   since: { changes, notComparable },
 *   accounts: [{ name, status, total }],
 * }
 */
function falseGreens(model) {
    const out = [];
    const gaps = model.readGaps || [];
    const gate = model.gate || {};
    // Gate: pass while the scan was partial or left a read gap.
    if (gate.result === 'pass' && (gate.partialCause || gate.partial || nonEmpty(gate.readGaps) || nonEmpty(gaps)))
        out.push(green('gate', 'gate-pass-with-gap', { rowKey: 'gate', copy: 'rebuilt' }));
    const containersUnread = gaps.includes('containers') || (model.sources || []).some((s) => s.containerGap);
    const areaWords = (s) => s.text || '';
    for (const s of model.strings || []) {
        const t = areaWords(s);
        if (containersUnread && NO_TERRAFORM.test(t))
            out.push(green(s.field, 'no-terraform-while-containers-unread', { rowKey: s.rowKey, copy: s.copy }));
        const cut = (model.sources || []).find((x) => x.packagesCut && x.packagesCut.notListed > 0);
        if (cut) {
            const notListed = cut.packagesCut.notListed;
            const total = (cut.packagesCut.listed || 0) + notListed;
            const hasDenominator = t.includes(fmt(notListed)) || t.includes(fmt(total));
            if (NOT_IN_LIST.test(t) && !hasDenominator)
                out.push(green(s.field, 'not-in-list-without-denominator', { rowKey: s.rowKey, copy: s.copy, count: notListed }));
            else if (!NOT_IN_LIST.test(t) && PACKAGE_COUNT.test(t) && !hasDenominator)
                out.push(green(s.field, 'package-count-omits-cut', { rowKey: s.rowKey, copy: s.copy, count: notListed }));
        }
        // A file count of an area whose read was cut, with no word for the cut.
        const files = FILE_COUNT.exec(t);
        if (files && !CUT_WORDS.test(t) && /^(review|coverage)\./.test(s.field)) {
            const kind = (files[1] || '').toLowerCase();
            const cutArea =
                (/^(container|terraform)$/.test(kind) && containersUnread) ||
                (/^(workflow|agent|)$/.test(kind) && gaps.includes('files')) ||
                model.filesBeyondPlan > 0;
            if (cutArea) out.push(green(s.field, 'file-count-omits-cut', { rowKey: s.rowKey, copy: s.copy, count: model.filesBeyondPlan || 1 }));
        }
        const pin = PIN_COUNT.exec(t);
        if (pin) {
            const n = Number(pin[1].replace(/,/g, ''));
            const distinct = (model.sources || []).reduce((a, x) => a + (x.actionsDistinct || 0), 0);
            if (distinct && n !== distinct)
                out.push(green(s.field, 'count-names-files-as-actions', { rowKey: s.rowKey, copy: s.copy, count: n }));
        }
        // A count of resources from a cut read, with no word that it is a floor.
        if (s.field === 'cloud.count' && s.cut === true && !/\bat least\b/i.test(t))
            out.push(green(s.field, 'cloud-count-omits-cut', { rowKey: s.rowKey, copy: s.copy, count: s.count || 1 }));
        // A cloud account that was not read, written as nothing found.
        const unreadAccount = (model.accounts || []).some((a) => (a.status === 'failed' || a.status === 'partial') && !a.total);
        if (unreadAccount && /^review\.cloud|^cloud\./.test(s.field) && saysNoFindings(t))
            out.push(green(s.field, 'cloud-unread-reads-as-none', { rowKey: s.rowKey, copy: s.copy }));
    }
    // Zero agent risks while the read of a class is partial or the class is missing.
    for (const s of model.sources || []) {
        if (s.agentRisks !== 0) continue;
        const cov = s.agentCoverage;
        const classes = ['skills', 'instructions', 'workflows', 'settings'];
        const short = !cov || classes.some((c) => !cov[c] || cov[c].read < cov[c].found);
        if (short) out.push(green('agents', 'zero-agent-risks-while-unread', { rowKey: 'agents' }));
    }
    // Cloud reports that failed or were partial, stored with a total of 0.
    for (const a of model.accounts || []) {
        if ((a.status === 'failed' || a.status === 'partial') && a.total === 0 && a.rendersNone === true)
            out.push(green('cloud.account', 'cloud-unread-reads-as-none', { rowKey: 'cloud:' + a.name }));
    }
    // A heading that reads "compared" with no change, beside areas that could
    // not be compared: it says nothing moved where nothing may have been read.
    // A heading that names how many areas were compared, or that none were, is honest.
    const since = model.since;
    const vague = !since || since.headline === undefined || /^Compared with\b/.test(since.headline);
    if (since && vague && Array.isArray(since.changes) && since.changes.length === 0 && nonEmpty(since.notComparable))
        out.push(green('since', 'no-changes-while-not-comparable', { rowKey: 'since', count: since.notComparable.length }));
    return out;
}

// ---------------------------------------------------------------------------
// 3. Daily questions
// ---------------------------------------------------------------------------

const ANSWERED = 'answered';
const GAP = 'answered with a stated gap';
const NONE = 'not answerable';

const q = (id, question, score, field) => ({ id, question, score, field });

function q1(model) {
    const src = (model.sources || [])[0] || {};
    const cut = src.packagesCut;
    // A scan that stored no cut and was not partial listed every package.
    const direct = cut ? cut.directNotListed : src.partial ? undefined : 0;
    const field = 'packagesCut.directNotListed=' + direct + ', advisoriesChecked=' + src.advisoriesChecked;
    if (direct !== 0) return q('Q1', 'Are we affected by package X (direct dependency)', NONE, field);
    return q('Q1', 'Are we affected by package X (direct dependency)', src.advisoriesChecked === true ? ANSWERED : GAP, field);
}

function q2(model) {
    const rows = model.queue || [];
    if (!rows.length) return q('Q2', 'What do I fix first', NONE, 'fixQueue rows=0');
    const gap = model.scanStatus === 'stopped_by_budget' || nonEmpty(model.readGaps);
    const field = 'fixQueue rows=' + rows.length + ', status=' + model.scanStatus + ', readGaps=' + (model.readGaps || []).length;
    if (gap) return q('Q2', 'What do I fix first', GAP, field);
    const whole = rows.every((r) => (r.needs || r.what) && r.link);
    return q('Q2', 'What do I fix first', whole ? ANSWERED : NONE, field + ', needs+link on every row=' + whole);
}

function q3(model) {
    const g = model.gate || {};
    const field = 'gate.result=' + g.result + ', partialCause=' + (g.partialCause || 'none');
    // fail answers "is it safe": no. unknown names its cause or it does not.
    if (g.result === 'pass' || g.result === 'fail') return q('Q3', 'Is the release safe', ANSWERED, field);
    return q('Q3', 'Is the release safe', g.partialCause ? GAP : NONE, field);
}

function q4(model) {
    const since = model.since;
    const agents = model.agentsSince;
    if (!since && !agents) return q('Q4', 'What changed since last scan', NONE, 'since=none, agentsSince=none');
    const baselines = new Set();
    if (since && since.scanId) baselines.add(since.scanId);
    if (agents && agents.scanId) baselines.add(agents.scanId);
    for (const c of (since && since.changes) || []) if (c.against && c.against.scanId) baselines.add(c.against.scanId);
    const field = 'baselines=' + baselines.size + ', notComparable=' + ((since && since.notComparable) || []).length + ', agentsSince.incomplete=' + !!(agents && agents.incomplete);
    if (baselines.size !== 1) return q('Q4', 'What changed since last scan', NONE, field);
    const declared = nonEmpty(since && since.notComparable) || (agents && agents.incomplete === true);
    return q('Q4', 'What changed since last scan', declared ? GAP : ANSWERED, field);
}

function q5(model) {
    const accounts = model.accounts || [];
    const found = accounts.some((a) => (a.findings || []).some((f) => f.resource && f.terraformFile));
    const field = 'cloud findings with resourceId+terraformFile=' + found;
    if (found) return q('Q5', 'Which cloud resource and Terraform file', ANSWERED, field);
    const unread = accounts.some((a) => a.status === 'failed');
    const tf = (model.sources || []).reduce((n, s) => n + (s.terraformFiles || 0), 0);
    if (unread || tf === 0) return q('Q5', 'Which cloud resource and Terraform file', GAP, field + ', account failed=' + unread + ', terraformFiles=' + tf);
    return q('Q5', 'Which cloud resource and Terraform file', NONE, field);
}

function q6(model) {
    const accounts = model.accounts || [];
    const live = accounts.some((a) => a.status !== 'failed' && (a.enabled || []).includes('keys'));
    const rows = model.secretRows || [];
    const field = 'leaked-keys module read=' + live + ', secret rows=' + rows.length;
    if (live) return q('Q6', 'Which secrets are real', ANSWERED, field);
    if (rows.some((r) => /not checked live/i.test(r.note || ''))) return q('Q6', 'Which secrets are real', GAP, field + ', rows say not checked live');
    if (rows.some((r) => /\b(revoke|rotate)\b/i.test(r.fix || ''))) return q('Q6', 'Which secrets are real', NONE, field + ', rows say revoke or rotate with no live state');
    // No secret row: nothing to tell apart, unless the search itself was cut.
    return q('Q6', 'Which secrets are real', model.secretsUnread ? NONE : ANSWERED, field);
}

const dailyQuestions = (model) => [q1(model), q2(model), q3(model), q4(model), q5(model), q6(model)];

function score(model) {
    const harmful = harmfulAdvice(model.strings || []);
    const greens = falseGreens(model);
    const questions = dailyQuestions(model);
    const count = (s) => questions.filter((x) => x.score === s).length;
    return {
        harmful,
        falseGreens: greens,
        questions,
        summary: { harmful: harmful.length, falseGreens: greens.length, answered: count(ANSWERED), gap: count(GAP), none: count(NONE) },
    };
}

module.exports = {
    DESTRUCTIVE,
    CONDITION_FRAMES,
    ANSWERED,
    GAP,
    NONE,
    sentences,
    destructiveOrders,
    evidence,
    READ_IN_FILE_ROWS,
    harmfulAdvice,
    falseGreens,
    dailyQuestions,
    score,
};
