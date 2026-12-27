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

test('the report counts runs per planner and case, never events, and names per case what never acted', () => {
    const fired = { ...m.newCounters(), stopRule: 3, readerAsked: 1, readerCut: 1, jsonPathWritten: 2, noPlan: 1, planned: 1 };
    const r = m.mechanismReport([
        { planner: 'main', case: 'x', counters: fired },
        { planner: 'main', case: 'x', counters: m.newCounters() },
        { planner: 'b', case: 'y', counters: m.newCounters() },
        { planner: 'b', case: 'y', bootFailure: 'down' },
    ]);
    assert.deepStrictEqual([r.byPlanner.main.x.runs, r.byPlanner.main.x.stopRule, r.byPlanner.main.x.jsonPathWritten, r.byPlanner.main.x.readerAnsweredAfterStop], [2, 1, 1, 0]);
    assert.strictEqual(r.byPlanner.b.y.runs, 1);
    assert.deepStrictEqual(r.provesNothingAbout.x, []);
    assert.strictEqual(r.provesNothingAbout.y.length, 4);
});

test('the reader answered after the stop rule only when it was asked and did not fail', () => {
    assert.strictEqual(m.actedIn({ ...m.newCounters(), stopRule: 1, readerAsked: 1 }).readerAnsweredAfterStop, true);
    assert.strictEqual(m.actedIn({ ...m.newCounters(), stopRule: 1, readerAsked: 1, readerFailures: { not_json: 1 } }).readerAnsweredAfterStop, false);
    assert.strictEqual(m.actedIn({ ...m.newCounters(), readerAsked: 1 }).readerAnsweredAfterStop, false);
});
