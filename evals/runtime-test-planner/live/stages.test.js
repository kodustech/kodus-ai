// Offline: the staged plan's rules (live/stages.js) and cases.json `compares`.
//   node --test evals/runtime-test-planner/live/stages.test.js
const test = require('node:test');
const assert = require('node:assert');
const { STAGES, plannersFor, decideStage, repeatsOf } = require('./stages');
const CASES = require('./cases.json').cases;
const m = require('./mechanisms');

const run = (stage, planner, c, result, counters = {}, compared = 1) => ({ stage, planner, case: c, acts: result === 'caught' || result === 'missed', outcome: { result, coverage: { changed: c.startsWith('many-files') ? 6 : 1, compared } }, counters: { ...m.newCounters(), ...counters } });
const times = (n, f) => Array.from({ length: n }, f);

test('every stage names cases that exist, a repeat count for each, and stages it needs that exist', () => {
    const ids = new Set(CASES.map((c) => c.id));
    for (const [name, s] of Object.entries(STAGES)) {
        for (const c of s.cases) {
            assert.ok(ids.has(c), `${name}: ${c}`);
            assert.ok(repeatsOf(s, c) >= 1, `${name}: repeats of ${c}`);
        }
        for (const n of s.needs ?? []) assert.ok(STAGES[n], `${name} needs ${n}`);
    }
});

test('cases.json compares: main on every case, a branch only on the cases that name it or all', () => {
    const planners = ['main', 'room-to-fix', 'capture-path', 'current'].map((name) => ({ name }));
    const names = (id) => plannersFor(CASES.find((c) => c.id === id), planners, CASES).map((p) => p.name);
    assert.deepStrictEqual(names('scopes-teamid-inverted'), ['main', 'capture-path', 'current']);
    assert.deepStrictEqual(names('many-files-refactor'), ['main', 'room-to-fix', 'current']);
    assert.deepStrictEqual(names('login-inverted'), ['main', 'room-to-fix', 'capture-path', 'current']);
});

test('capture-1 stops as not measured when main leaves no $.json and catches every run', () => {
    const quiet = times(3, () => run('capture-1', 'main', 'scopes-teamid-inverted', 'caught'));
    assert.deepStrictEqual([decideStage('capture-1', quiet).verdict, decideStage('capture-1', quiet).notMeasured], ['STOP', true]);
    const acts = [...quiet.slice(0, 2), run('capture-1', 'main', 'scopes-teamid-inverted', 'missed', { jsonPathInPlan: 1 })];
    assert.deepStrictEqual([decideStage('capture-1', acts).verdict, decideStage('capture-1', acts).next], ['CONTINUE', 'capture-2']);
});

test('capture-2 needs no $.json left, 2 of 3 caught and above main; 0 = 0 is not measured', () => {
    const main = (caught) => times(3, (_, i) => run('capture-1', 'main', 'scopes-teamid-inverted', i < caught ? 'caught' : 'missed', i >= caught ? { jsonPathInPlan: 1 } : {}));
    const branch = (caught, json = 0) => times(3, (_, i) => run('capture-2', 'capture-path', 'scopes-teamid-inverted', i < caught ? 'caught' : 'missed', i < json ? { jsonPathInPlan: 1 } : {}));
    assert.strictEqual(decideStage('capture-2', [...main(1), ...branch(3)]).verdict, 'CONTINUE');
    assert.strictEqual(decideStage('capture-2', [...main(2), ...branch(2)]).verdict, 'FAIL');
    assert.strictEqual(decideStage('capture-2', [...main(1), ...branch(3, 1)]).verdict, 'FAIL');
    assert.strictEqual(decideStage('capture-2', [...main(0), ...branch(0)]).notMeasured, true);
});

test('room-1 stops when the stop rule fired in neither pilot run', () => {
    const quiet = ['main', 'room-to-fix'].map((p) => run('room-1', p, 'many-files-refactor', 'tested_clean'));
    assert.strictEqual(decideStage('room-1', quiet).notMeasured, true);
    assert.strictEqual(decideStage('room-1', [quiet[0], run('room-1', 'room-to-fix', 'many-files-refactor', 'tested_clean', { stopRule: 2 })]).next, 'room-2');
});

test('room-2 reads routes compared: one route of six is not as good as main’s five', () => {
    const rows = (roomCompared) => [
        ...times(3, () => run('room-2', 'main', 'many-files-login-inverted', 'caught', { stopRule: 1, readerAsked: 1 })),
        ...times(3, () => run('room-2', 'room-to-fix', 'many-files-login-inverted', 'caught', { stopRule: 1, readerAsked: 1 })),
        ...times(3, () => run('room-2', 'main', 'many-files-refactor', 'tested_clean', {}, 5)),
        ...times(3, () => run('room-2', 'room-to-fix', 'many-files-refactor', 'tested_clean', {}, roomCompared)),
    ];
    assert.strictEqual(decideStage('room-2', rows(5)).verdict, 'PASS');
    assert.match(decideStage('room-2', rows(1)).why, /median routes compared 1 against main's 5/);
    const cut = rows(5).map((r) => (r.planner === 'room-to-fix' && r.case === 'many-files-refactor' ? { ...r, counters: { ...r.counters, readerCut: 1 } } : r));
    assert.match(decideStage('room-2', cut).why, /reader was cut/);
    const bothOne = rows(1).map((r) => (r.case === 'many-files-refactor' ? { ...r, outcome: { ...r.outcome, coverage: { changed: 6, compared: 1 } } } : r));
    const floor = decideStage('room-2', bothOne);
    assert.strictEqual(floor.notMeasured, true);
    assert.match(floor.why, /neither planner compared 3 of the 6 changed routes/);
});

test('controls allow a branch one run of three below main, not two', () => {
    const rows = (caught) => [
        ...times(3, () => run('controls', 'main', 'login-inverted', 'caught')),
        ...times(3, () => run('controls', 'main', 'login-refactor', 'tested_clean')),
        ...['room-to-fix', 'capture-path'].flatMap((p) => [
            ...times(3, (_, i) => run('controls', p, 'login-inverted', i < caught ? 'caught' : 'missed')),
            ...times(3, () => run('controls', p, 'login-refactor', 'tested_clean')),
        ]),
    ];
    assert.strictEqual(decideStage('controls', rows(2)).verdict, 'PASS');
    assert.strictEqual(decideStage('controls', rows(1)).verdict, 'FAIL');
});

test('a stage that lost a boot is run again before its rule is read', () => {
    const rows = [{ stage: 'capture-1', planner: 'main', case: 'scopes-teamid-inverted', bootFailure: 'up failed' }];
    assert.match(decideStage('capture-1', rows).why, /boot failure/);
});

// Every stage rule against the same outcome tables: what a stage prints for all caught, none caught, nothing tested
// clean, every run failed outside the planner, and main at 1/3 with the branch at 0/3.
const ACTS = Object.fromEntries(CASES.map((c) => [c.id, c.acts]));
const SCENARIOS = {
    'all caught': (p, c) => ({ result: ACTS[c] ? 'caught' : 'tested_clean' }),
    'none caught': (p, c) => ({ result: ACTS[c] ? 'missed' : 'nothing_tested', quiet: true }),
    'nothing tested': (p, c) => ({ result: ACTS[c] ? 'caught' : 'nothing_tested' }),
    'all failed': (p, c) => ({ result: ACTS[c] ? 'missed' : 'nothing_tested', failed: 'error: provider answered 401', budget: 0 }),
    'main 1/3, branch 0/3': (p, c, i) => ({ result: p === 'main' && i === 1 ? (ACTS[c] ? 'caught' : 'tested_clean') : ACTS[c] ? 'missed' : 'nothing_tested' }),
};
function table(stageName, scenario) {
    const names = [...(STAGES[stageName].needs ?? []), stageName];
    return names.flatMap((name) => {
        const s = STAGES[name];
        return s.cases.flatMap((c) =>
            Array.from({ length: repeatsOf(s, c) }, (_, k) => k + 1).flatMap((i) =>
                s.planners.map((p) => {
                    const o = SCENARIOS[scenario](p, c, i);
                    const tested = o.result === 'caught' || o.result === 'tested_clean';
                    const counters = o.quiet || o.failed ? {} : { stopRule: 1, readerAsked: 1, planned: 1, ...(p === 'main' ? { jsonPathWritten: 1, jsonPathInPlan: 1 } : { jsonPathWritten: 1, jsonPathRefused: 1 }) };
                    return {
                        stage: name, planner: p, case: c, repeat: i, acts: ACTS[c], model: 'deepseek-v4.1-flash@litellm',
                        ...(o.failed ? { failed: o.failed } : {}),
                        tokens: { budget: o.budget ?? 50_000 },
                        outcome: { result: o.result, coverage: { changed: c.startsWith('many-files') ? 6 : 1, compared: tested ? (c.startsWith('many-files') ? 6 : 1) : 0 } },
                        counters: { ...m.newCounters(), ...counters },
                    };
                }),
            ),
        );
    });
}
const EXPECTED = {
    //                 all caught   none caught  nothing tested  all failed   main 1/3, branch 0/3
    'capture-1': ['CONTINUE', 'STOP', 'CONTINUE', 'STOP', 'CONTINUE'],
    'capture-2': ['CONTINUE', 'STOP', 'CONTINUE', 'STOP', 'FAIL'],
    'capture-3': ['PASS', 'STOP', 'STOP', 'STOP', 'FAIL'],
    'room-1': ['CONTINUE', 'STOP', 'CONTINUE', 'STOP', 'CONTINUE'],
    'room-2': ['PASS', 'STOP', 'STOP', 'STOP', 'FAIL'],
    controls: ['PASS', 'STOP', 'STOP', 'STOP', 'FAIL'],
    'full-1': ['CONTINUE', 'STOP', 'CONTINUE', 'STOP', 'CONTINUE'],
    'full-2': ['PASS', 'STOP', 'PASS', 'STOP', 'FAIL'],
};
for (const [stage, verdicts] of Object.entries(EXPECTED)) {
    test(`${stage} against the outcome tables`, () => {
        Object.keys(SCENARIOS).forEach((scenario, k) => {
            const d = decideStage(stage, table(stage, scenario));
            assert.strictEqual(d.verdict, verdicts[k], `${scenario}: ${d.verdict} · ${d.why}`);
            if (scenario === 'all failed') assert.match(d.why, /outside the planner.*401/);
            assert.ok(d.why, `${scenario}: a verdict says why`);
        });
    });
}

test('a branch at 0/3 never passes on the margin, even against main at 1/3', () => {
    for (const stage of ['capture-3', 'controls', 'room-2']) assert.notStrictEqual(decideStage(stage, table(stage, 'main 1/3, branch 0/3')).verdict, 'PASS', stage);
});

test('room-2 is not measured when no run had the stop rule fire with the reader asked', () => {
    const rows = table('room-2', 'all caught').map((r) => ({ ...r, counters: { ...r.counters, readerAsked: 0 } }));
    const d = decideStage('room-2', rows);
    assert.strictEqual(d.notMeasured, true);
    assert.match(d.why, /stop rule fire with the reader asked/);
});

test('capture-1 continues only when main wrote a $.json path, and stops on a run that never reached the model', () => {
    const quiet = table('capture-1', 'main 1/3, branch 0/3').map((r) => ({ ...r, counters: m.newCounters() }));
    assert.match(decideStage('capture-1', quiet).why, /main wrote no \$\.json path/);
    const unreached = table('capture-1', 'all caught').map((r, i) => (i === 0 ? { ...r, tokens: { budget: 0 } } : r));
    assert.match(decideStage('capture-1', unreached).why, /never reached/);
});
