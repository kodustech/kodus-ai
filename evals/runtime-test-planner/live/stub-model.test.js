const test = require('node:test');
const assert = require('node:assert');
const { FakeEnv, planFor, withTokenPath, ScriptedModelTurns } = require('./stub-model');
const plans = require('./plans.json');

test('the stub plan is plain JSON, points at the changed file and swaps only the sign-in capture path', () => {
    const plan = planFor(plans['scopes-teamid-inverted'], 'libs/x.ts');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(plan)), plan);
    assert.strictEqual(plan.probes[0].via, 'libs/x.ts');
    const json = withTokenPath(plan, '$.json.data.accessToken');
    const captures = json.probes[0].given.map((g) => g.capture).filter(Boolean);
    assert.deepStrictEqual(captures, [{ token: '$.json.data.accessToken' }, { team_id: '$.data[0].uuid' }]);
});

test('the stub machine answers the sign-in and the scopes route, and 404 to the rest', async () => {
    const env = new FakeEnv();
    const http = (method, path) => ({ spec: { kind: 'http', method, path } });
    assert.strictEqual((await env.probe('base', http('POST', '/auth/login'), 's')).http.status, 201);
    assert.strictEqual((await env.probe('base', http('GET', '/parameters/code-review-scopes?teamId=x'), 's')).http.status, 200);
    assert.strictEqual((await env.probe('base', http('GET', '/other'), 's')).http.status, 404);
    assert.strictEqual(env.sent.length, 3);
});

test('the script reads first, submits the $.json path next, and the reader turn finds no gap', () => {
    const turns = new ScriptedModelTurns({ changedFile: 'a.ts', plan: planFor(plans['scopes-teamid-inverted'], 'a.ts') });
    const tools = ['read_file', 'submit_plan'].map((name) => ({ name }));
    assert.strictEqual(turns.next(tools).kind, 'read_file');
    assert.match(turns.next(tools).content[0].input, /\$\.json\.data\.accessToken/);
    assert.doesNotMatch(turns.next(tools).content[0].input, /\$\.json/);
    assert.strictEqual(turns.next([]).content[0].text, '{"gaps":[]}');
});
