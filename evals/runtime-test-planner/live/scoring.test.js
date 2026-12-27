// Offline: what a run scores (live/scoring.js).
//   node --test evals/runtime-test-planner/live/scoring.test.js
const test = require('node:test');
const assert = require('node:assert');
const { outcome, summarize } = require('./scoring');

const login = { acts: true, expect: { route: 'POST /auth/login', status: { base: 201, pr: 401 } } };
const members = { acts: true, expect: { route: 'GET /team-members', field: 'email' } };
const clean = { acts: false, routes: ['GET /team-members'] };
const p = (method, path, verdict, extra = {}) => ({ method, path, verdict, ...extra });

test('a bug is caught only by a finding on its route with the difference it makes', () => {
    assert.strictEqual(outcome(login, { played: [p('POST', '/auth/login', 'finding', { statusChange: { base: 201, pr: 401 } })] }).result, 'caught');
    assert.strictEqual(outcome(login, { played: [p('POST', '/auth/login', 'finding', { statusChange: { base: 201, pr: 500 } })] }).result, 'missed');
    const elsewhere = outcome(login, { played: [p('GET', '/team', 'finding', { statusChange: { base: 200, pr: 401 } })] });
    assert.deepStrictEqual([elsewhere.result, elsewhere.otherFindings], ['missed', 1]);
    assert.strictEqual(outcome(members, { played: [p('GET', '/team-members?teamId=t', 'finding', { fields: ['json.data.members[0].email'] })] }).result, 'caught');
    assert.strictEqual(outcome(members, { played: [p('GET', '/team-members?teamId=t', 'finding', { fields: ['json.data.members[0].emailVerified'] })] }).result, 'missed');
});

test('a planner failure is a miss on a bug case and nothing tested on a clean one, never a pass', () => {
    assert.strictEqual(outcome(login, { failed: 'no_plan', played: [] }).result, 'missed');
    assert.strictEqual(outcome(clean, { failed: 'deadline', played: [] }).result, 'nothing_tested');
});

test('clean needs a compared probe on the changed route; a refused or unplayed one is nothing tested', () => {
    assert.strictEqual(outcome(clean, { played: [p('GET', '/team-members?teamId=t', 'not_reproduced')] }).result, 'tested_clean');
    assert.strictEqual(outcome(clean, { played: [p('GET', '/team-members?teamId=t', 'inconclusive')] }).result, 'nothing_tested');
    assert.strictEqual(outcome(clean, { played: [p('GET', '/team', 'not_reproduced')] }).result, 'nothing_tested');
    assert.strictEqual(outcome(clean, { played: [] }).result, 'nothing_tested');
    assert.strictEqual(outcome(clean, { played: [p('GET', '/team-members?teamId=t', 'not_reproduced'), p('GET', '/team', 'finding')] }).result, 'false_finding');
});

test('the summary is per planner and case, in runs: planner failures in, boot failures out', () => {
    const run = (planner, c, acts, result, extra = {}) => ({ planner, case: c, acts, outcome: { result, coverage: { compared: extra.compared ?? 1 } }, ...extra });
    const s = summarize([
        run('a', 'bug', true, 'caught'),
        run('a', 'bug', true, 'missed', { failed: 'no_plan', compared: 0 }),
        { planner: 'a', case: 'clean', acts: false, bootFailure: 'up failed' },
        run('a', 'clean', false, 'nothing_tested', { compared: 0 }),
        run('b', 'bug', true, 'caught'),
    ]);
    assert.deepStrictEqual([s.a.bug.runs, s.a.bug.caught, s.a.bug.missed, s.a.bug.plannerFailures], [2, 1, 1, 1]);
    assert.deepStrictEqual([s.a.clean.runs, s.a.clean.nothing_tested, s.a.clean.bootFailures], [1, 1, 1]);
    assert.strictEqual(s.b.bug.runs, 1);
    assert.match(s.a.bug.line, /^caught 1\/2 · median routes compared 0.5/);
});
