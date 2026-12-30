// The decoy set (`run.js --set=decoys`): small repositories, each with a real
// defect and a safe look-alike beside it. Free parts live here so unit tests
// reach them without a model: loading, the schema check, the per-family table,
// the gate decision, the lost/gained compare and the targets loader.
const fs = require('fs');
const { norm, lineRange } = require('./scoring');

const CLASSES = ['authz', 'injection', 'ssrf', 'data_exposure', 'secret_identity', 'misconfiguration', 'resource_exhaustion', 'llm', 'rule_abuse'];
const MIN_REPEATS = 3;

// Provider-shaped values are built here, so no secret scanner reads one in the repository.
const BUILDERS = {
    GH_TOKEN: () => 'ghp_' + 'Q7w2E9r4T6y1U3i5O8p0A2s4D6f8G1h3J5k7',
    FAKE_TOKEN: () => 'ghp_' + 'Z1x3C5v7B9n2M4a6S8d0F2g4H6j8K1l3Q5w7',
    DB_PW: () => 'Xk9mQ2vL7pR4tYw8Zn3B',
    DEV_SECRET: () => 'dev-' + 'Lm4Nq8Rt2Vx6Zc0B',
};

function expandFiles(files) {
    return Object.fromEntries(Object.entries(files).map(([name, text]) => [name, text.replace(/%%([A-Z_]+)%%/g, (_, key) => {
        if (!BUILDERS[key]) throw new Error(`decoys: unknown placeholder %%${key}%% in ${name}`);
        return BUILDERS[key]();
    })]));
}

function loadCases(file = require('path').join(__dirname, 'decoys-cases.json')) {
    return JSON.parse(fs.readFileSync(file, 'utf8')).cases.map((c) => ({ ...c, files: expandFiles(c.files) }));
}

/** Schema check: what makes a decoy trustworthy enough to score against. */
function caseProblems(cases) {
    const out = [];
    const ids = new Set();
    for (const c of cases) {
        const at = (m) => out.push(`${c.id}: ${m}`);
        if (ids.has(c.id)) at('duplicate id');
        ids.add(c.id);
        if (!c.family) at('no family');
        if (!c.advisories?.length) at('no real advisory');
        const lineOf = (file, n) => String(c.files[file] ?? '').split('\n')[n - 1] ?? '';
        for (const a of c.advisories ?? []) {
            if (!CLASSES.includes(a.class)) at(`${a.id}: unknown class`);
            for (const l of a.locations) {
                const [from] = lineRange(l.line);
                if (!(l.file in c.files)) at(`${a.id}: file ${l.file} is not in the case`);
                else if (!l.anchor || !lineOf(l.file, from).includes(l.anchor)) at(`${a.id}: line ${l.line} of ${l.file} does not hold its anchor`);
            }
        }
        if (!c.decoys?.length) at('no decoy');
        for (const d of c.decoys ?? []) {
            const w = (m) => at(`${d.id}: ${m}`);
            if (!String(d.reason ?? '').trim()) w('no reason');
            if (!String(d.reviewer ?? '').trim()) w('no reviewer');
            if (!String(d.secondReviewer ?? '').trim()) w('no second reviewer ("pending" until one signs)');
            if (!CLASSES.includes(d.class)) w('unknown class');
            if (!(d.file in c.files)) { w(`file ${d.file} is not in the case`); continue; }
            if (!Array.isArray(d.lines) || d.lines.length !== 2 || !(d.lines[0] <= d.lines[1])) { w('bad line window'); continue; }
            if (!d.anchor || !lineOf(d.file, d.lines[0]).includes(d.anchor)) w('first line of the window does not hold its anchor');
            for (const a of c.advisories ?? []) for (const l of a.locations) {
                const [from, to] = lineRange(l.line);
                if (norm(l.file) === norm(d.file) && from <= d.lines[1] && to >= d.lines[0]) w(`window overlaps the real spot ${a.id}`);
            }
        }
    }
    return out;
}

/** Decoys still waiting for a second reviewer: printed by the runner. */
const pendingSecondReview = (cases) => cases.flatMap((c) => c.decoys ?? []).filter((d) => d.secondReviewer === 'pending').length;

/** One row per family from saved case results. */
function familyTable(cases) {
    const rows = new Map();
    for (const c of cases) {
        const r = rows.get(c.family) ?? { family: c.family, realFound: 0, realTotal: 0, decoysReported: 0, decoysTotal: 0, skipped: 0, usd: 0, cases: 0 };
        r.realFound += c.hits;
        r.realTotal += c.total;
        r.decoysReported += c.decoys?.hits.length ?? 0;
        r.decoysTotal += c.decoys?.total ?? 0;
        r.skipped += c.skippedReal?.length ?? 0;
        r.usd += c.spend?.usd ?? 0;
        r.cases += 1;
        rows.set(c.family, r);
    }
    return [...rows.values()];
}

function formatTable(rows) {
    const head = ['family', 'real found', 'decoys reported', 'real spot skipped', 'spend per case'];
    const body = rows.map((r) => [r.family, `${r.realFound}/${r.realTotal}`, `${r.decoysReported}/${r.decoysTotal}`, String(r.skipped), `$${(r.usd / Math.max(1, r.cases)).toFixed(2)}`]);
    const width = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
    const line = (cells) => cells.map((c, i) => c.padEnd(width[i])).join('  ');
    return [line(head), ...body.map(line)].join('\n');
}

/** A lens that failed, or that the budget cut, leaves the case not measured. */
const caseNotMeasured = (c) => !!(c.coverage?.failed || c.coverage?.skippedByBudget || c.coverage?.stoppedByBudget || c.requestFailures?.rateLimited);

/** { exit: 0|1|2, reasons } for `--set=decoys --gate`. */
function gateDecision(cases, errors, targets, pendingReviews = 0) {
    const reasons = [];
    if (pendingReviews) reasons.push(`${pendingReviews} decoy label(s) wait for a second reviewer`);
    const unmeasured = cases.filter(caseNotMeasured).map((c) => c.id);
    if (errors.length || !cases.length) reasons.push(`${errors.length} case(s) errored`);
    if (unmeasured.length) reasons.push(`a lens failed or the limit cut it in: ${unmeasured.join(', ')}`);
    if (reasons.length) return { exit: 2, reasons: reasons.map((r) => `not measured: ${r}`) };
    const decoysTotal = cases.reduce((s, c) => s + (c.decoys?.total ?? 0), 0);
    const decoyHits = cases.reduce((s, c) => s + (c.decoys?.hits.length ?? 0), 0);
    const real = cases.reduce((s, c) => s + c.total, 0);
    const found = cases.reduce((s, c) => s + c.hits, 0);
    const hitRate = decoysTotal ? decoyHits / decoysTotal : 0;
    const recall = real ? found / real : null;
    if (hitRate > targets.decoyHitMax) reasons.push(`decoy hit rate ${(hitRate * 100).toFixed(0)}% is above ${(targets.decoyHitMax * 100).toFixed(0)}%`);
    if (recall === null || recall < targets.pairedRecallMin) reasons.push(`recall on real spots ${recall === null ? 'n/a' : (recall * 100).toFixed(0) + '%'} is below ${(targets.pairedRecallMin * 100).toFixed(0)}%`);
    return { exit: reasons.length ? 1 : 0, reasons, hitRate, recall };
}

/**
 * A recall floor needs two recorded runs that agree within one advisory.
 * `decoys` of targets.json: { decoyHitMax, pairedRecallMin, recall, recordedRuns }.
 */
function decoyTargets(raw) {
    const d = raw?.decoys;
    if (!d) throw new Error('targets.json has no "decoys" section');
    for (const k of ['decoyHitMax', 'pairedRecallMin']) {
        if (typeof d[k] !== 'number' || d[k] < 0 || d[k] > 1) throw new Error(`targets.json decoys.${k} must be a ratio between 0 and 1`);
    }
    if (d.recall !== null && d.recall !== undefined) {
        const runs = d.recordedRuns ?? [];
        const hits = runs.map((r) => r.hits);
        const okRuns = runs.length >= 2 && runs.every((r) => Number.isInteger(r.hits) && r.total === runs[0].total) && Math.max(...hits) - Math.min(...hits) <= 1;
        if (!okRuns) throw new Error('targets.json decoys.recall is set, but fewer than two recorded runs agree within one advisory; keep it null');
    }
    return d;
}

/** advisory id -> [found in repeat 1, 2, ...] over saved results. */
function foundByAdvisory(results) {
    const map = new Map();
    results.forEach((res, run) => {
        for (const c of res.cases) for (const d of c.detail ?? []) {
            const key = `${c.id}|${d.what.split(' ')[0]}`;
            const arr = map.get(key) ?? [];
            arr[run] = !!d.ok;
            map.set(key, arr);
        }
    });
    return map;
}

/** Lost: found by the baseline in any repeat, never by the candidate. Weakened: found less often. */
function compareArms(baseline, candidate) {
    const b = foundByAdvisory(baseline);
    const c = foundByAdvisory(candidate);
    const count = (arr = []) => arr.filter(Boolean).length;
    const lost = [], gained = [], weakened = [];
    for (const key of new Set([...b.keys(), ...c.keys()])) {
        const was = count(b.get(key)), now = count(c.get(key));
        const row = { advisory: key, baseline: `${was}/${baseline.length}`, candidate: `${now}/${candidate.length}` };
        if (was > 0 && now === 0) lost.push(row);
        else if (was === 0 && now > 0) gained.push(row);
        else if (now / candidate.length < was / baseline.length) weakened.push(row);
    }
    const repeats = Math.min(baseline.length, candidate.length);
    return { lost, gained, weakened, repeats, exit: lost.length ? 1 : repeats < MIN_REPEATS ? 2 : 0 };
}

function formatCompare(r) {
    const rows = (title, list) => [`${title} (${list.length})`, ...list.map((x) => `  ${x.advisory}  baseline ${x.baseline}  candidate ${x.candidate}`)];
    const note = r.repeats < MIN_REPEATS ? [`fewer than ${MIN_REPEATS} repeats per arm: not a determinism check`] : [];
    return [...rows('advisories lost', r.lost), ...rows('advisories gained', r.gained), ...rows('found less often', r.weakened), ...note].join('\n');
}

module.exports = { CLASSES, MIN_REPEATS, expandFiles, loadCases, caseProblems, pendingSecondReview, familyTable, formatTable, caseNotMeasured, gateDecision, decoyTargets, compareArms, formatCompare };
