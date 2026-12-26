// Offline: the per-run mechanism counters (live/mechanisms.js).
//   node --test evals/runtime-test-planner/live/mechanisms.test.js
const test = require('node:test');
const assert = require('node:assert');
const m = require('./mechanisms');

test('the stop rule, the second reader and the plan are counted from what production emits', () => {
    const n = m.newCounters();
    m.onRunnerResult(n, { id: 'runtime-test-planner' }, { trace: [{ kind: 'force-finalize', detail: { reason: 'tokens' } }, { kind: 'stop' }] });
    m.onRunnerResult(n, { id: 'runtime-test-planner-challenger' }, { steps: [{ finishReason: 'length' }], trace: [] });
    m.onLogLine(n, { msg: 'run.plan.step', tool: 'challenge_plan', reason: 'not_json' });
    m.onLogLine(n, { msg: 'run.plan.step', tool: 'read_file', reason: 'whatever' });
    m.onAnswer(n, { status: 'planned' });
    m.onAnswer(n, { status: 'no_plan' });
    assert.deepStrictEqual([n.stopRule, n.stopReasons, n.readerAsked, n.readerCut, n.readerFailures, n.planned, n.noPlan], [1, ['tokens'], 1, 1, { not_json: 1 }, 1, 1]);
});

test('a reader skipped for room is counted once, told or silent', () => {
    const told = m.newCounters();
    m.onAnswer(told, { status: 'planned' });
    m.onLogLine(told, { msg: 'run.plan.step', tool: 'challenge_plan', reason: 'no_room' });
    m.onFinalPlan(told, { probes: [{}] });
    assert.deepStrictEqual([told.readerSkippedLogged, told.readerSkippedSilent], [1, 0]);
    const silent = m.newCounters();
    m.onAnswer(silent, { status: 'planned' });
    m.onFinalPlan(silent, { probes: [{}] });
    assert.deepStrictEqual([silent.readerSkippedLogged, silent.readerSkippedSilent], [0, 1]);
});

test('$.json capture paths: written, refused, left in the plan; $.jsonId is a key like any other', () => {
    const n = m.newCounters();
    m.onToolCall(n, { probes: [{ given: [{ capture: { token: '$.json.data.accessToken', id: '$.jsonId' } }] }] }, { isError: true, content: 'given[0].capture.token: "$.json.data.accessToken" reads a key named json; ...' });
    m.onFinalPlan(n, { probes: [{ given: [{ capture: { token: '$.json.data.accessToken' } }] }] });
    assert.deepStrictEqual([n.jsonPathWritten, n.jsonPathRefused, n.jsonPathInPlan], [1, 1, 1]);
});

test('the report names every mechanism that never acted', () => {
    const r = m.mechanismReport([{ counters: m.newCounters() }]);
    assert.strictEqual(r.provesNothingAbout.length, 4);
    const fired = { ...m.newCounters(), stopRule: 1, readerCut: 1, jsonPathWritten: 1, noPlan: 1 };
    assert.deepStrictEqual(m.mechanismReport([{ counters: fired }]).provesNothingAbout, []);
});
