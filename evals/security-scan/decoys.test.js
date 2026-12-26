const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const D = require('./decoys');

test('every decoy has a reason, a reviewer and a window on its anchor, and no window covers a real spot', () => {
    const cases = D.loadCases();
    assert.ok(cases.length >= 12);
    assert.deepEqual(D.caseProblems(cases), []);
    for (const d of cases.flatMap((c) => c.decoys)) {
        assert.ok(d.reason.trim() && d.reviewer.trim());
    }
});
test('the schema check refuses a decoy with no reason or reviewer', () => {
    const [c] = D.loadCases();
    const bad = { ...c, decoys: [{ ...c.decoys[0], reason: ' ', reviewer: '' }] };
    const problems = D.caseProblems([bad]).join('|');
    assert.match(problems, /no reason/);
    assert.match(problems, /no reviewer/);
});
test('the schema check refuses a window that covers the real spot', () => {
    const [c] = D.loadCases();
    const real = c.advisories[0].locations[0];
    const bad = { ...c, decoys: [{ ...c.decoys[0], file: real.file, lines: [real.line, real.line] }] };
    assert.match(D.caseProblems([bad]).join('|'), /overlaps the real spot/);
});
test('no provider-shaped value is written in the cases file; every placeholder is built at run time', () => {
    const raw = fs.readFileSync(path.join(__dirname, 'decoys-cases.json'), 'utf8');
    assert.doesNotMatch(raw, /ghp_(?!x+\b)[A-Za-z0-9]{30,}/);
    assert.doesNotMatch(raw, /AKIA[A-Z0-9]{16}/);
    for (const c of D.loadCases()) assert.doesNotMatch(JSON.stringify(c.files), /%%/);
});
test('the targets loader refuses a recall floor until two recorded runs agree within one advisory', () => {
    const t = (d) => ({ decoys: { decoyHitMax: 0.25, pairedRecallMin: 0.5, ...d } });
    assert.doesNotThrow(() => D.decoyTargets(t({ recall: null, recordedRuns: [] })));
    assert.throws(() => D.decoyTargets(t({ recall: 0.7, recordedRuns: [] })), /two recorded runs/);
    assert.throws(() => D.decoyTargets(t({ recall: 0.7, recordedRuns: [{ hits: 8, total: 12 }] })), /two recorded runs/);
    assert.throws(() => D.decoyTargets(t({ recall: 0.7, recordedRuns: [{ hits: 8, total: 12 }, { hits: 10, total: 12 }] })), /within one advisory/);
    assert.doesNotThrow(() => D.decoyTargets(t({ recall: 0.7, recordedRuns: [{ hits: 8, total: 12 }, { hits: 9, total: 12 }] })));
});
test('targets.json keeps the recall floor null and the decoy floors gated', () => {
    const d = D.decoyTargets(require('./targets.json'));
    assert.equal(d.recall, null);
    assert.equal(typeof d.decoyHitMax, 'number');
    assert.equal(typeof d.pairedRecallMin, 'number');
});

const run = (cases) => ({ cases });
const c = (id, found, extra = {}) => ({ id, family: 'authz', hits: found.filter(Boolean).length, total: found.length, detail: found.map((ok, i) => ({ what: `${id}-a${i} (authz) t`, ok })), decoys: { total: 1, hits: [] }, skippedReal: [], coverage: { failed: 0, skippedByBudget: 0, stoppedByBudget: false }, spend: { usd: 0.1 }, ...extra });
test('compare lists advisories lost and gained per advisory and fails on any lost', () => {
    const base = [run([c('x', [true, true])]), run([c('x', [true, true])]), run([c('x', [true, false])])];
    const cand = [run([c('x', [false, true])]), run([c('x', [false, true])]), run([c('x', [false, false])])];
    const r = D.compareArms(base, cand);
    assert.deepEqual(r.lost.map((l) => [l.advisory, l.baseline, l.candidate]), [['x|x-a0', '3/3', '0/3']]);
    assert.equal(r.exit, 1);
    const gain = D.compareArms(cand, base);
    assert.deepEqual(gain.gained.map((l) => l.advisory), ['x|x-a0']);
    assert.equal(gain.exit, 0);
});
test('compare with fewer than three repeats per arm is not a determinism check', () => {
    const one = [run([c('x', [true])])];
    assert.equal(D.compareArms(one, one).exit, 2);
});
test('the gate exits 2 on a failed lens, 1 on a decoy hit or low recall, 0 otherwise', () => {
    const targets = { decoyHitMax: 0.25, pairedRecallMin: 0.5 };
    const ok = c('ok', [true]);
    assert.equal(D.gateDecision([ok], [], targets).exit, 0);
    assert.equal(D.gateDecision([{ ...ok, coverage: { failed: 1 } }], [], targets).exit, 2);
    assert.equal(D.gateDecision([ok], [{ id: 'z', error: 'x' }], targets).exit, 2);
    assert.equal(D.gateDecision([{ ...ok, decoys: { total: 1, hits: [{ id: 'd' }] } }], [], targets).exit, 1);
    assert.equal(D.gateDecision([c('low', [false])], [], targets).exit, 1);
    assert.equal(D.gateDecision([ok], [], targets, 2).exit, 2);
});
test('the family table lists real found, decoys reported and real spots skipped', () => {
    const rows = D.familyTable([c('a', [true, false], { skippedReal: ['a-a1'], decoys: { total: 2, hits: [{ id: 'd' }] } })]);
    assert.deepEqual([rows[0].realFound, rows[0].realTotal, rows[0].decoysReported, rows[0].decoysTotal, rows[0].skipped], [1, 2, 1, 2, 1]);
    assert.match(D.formatTable(rows), /real spot skipped/);
});
