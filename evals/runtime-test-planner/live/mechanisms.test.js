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

test('the reader answered after the stop rule only when its log line says finalizing and no error', () => {
    const step = (fields) => ({ msg: 'run.plan.step', tool: 'challenge_plan', chars: 20, ...fields });
    const after = m.newCounters();
    m.onRunnerResult(after, { id: 'x-challenger' }, { steps: [{ finishReason: 'stop' }], trace: [] });
    m.onLogLine(after, step({ isError: false, finalizing: true }));
    assert.strictEqual(m.actedIn(after).readerAnsweredAfterStop, true);
    // The reader answered first, and the stop rule fired later, during the fix: not after the stop rule.
    const before = m.newCounters();
    m.onLogLine(before, step({ isError: false, finalizing: false }));
    m.onRunnerResult(before, { id: 'x-challenger' }, { steps: [{ finishReason: 'stop' }], trace: [{ kind: 'force-finalize', detail: { reason: 'tokens' } }] });
    assert.deepStrictEqual([m.actedIn(before).stopRule, m.actedIn(before).readerAsked, m.actedIn(before).readerAnsweredAfterStop], [true, true, false]);
    // A reader that failed while finalizing did not answer.
    const failed = m.newCounters();
    m.onLogLine(failed, step({ isError: true, finalizing: true, reason: 'not_json' }));
    assert.deepStrictEqual([m.actedIn(failed).readerAnsweredAfterStop, failed.readerFailures], [false, { not_json: 1 }]);
    // A no_room skip is still a skip, not an answer.
    const skipped = m.newCounters();
    m.onLogLine(skipped, step({ isError: true, finalizing: true, reason: 'no_room' }));
    assert.deepStrictEqual([m.actedIn(skipped).readerAnsweredAfterStop, skipped.readerSkippedLogged], [false, 1]);
});
