// Offline contract test of the live mode's two machines: no Docker, no model.
//   node --test evals/runtime-test-planner/live/local-env.test.js
const test = require('node:test');
const assert = require('node:assert');
const { LocalComposeEnv, PINNED_IMAGE_ID } = require('./local-env');

const stack = (project) => ({ project, dir: `/work/${project}`, files: ['docker-compose.dev.yml', '.kodus/runtime/compose.yml'], publicService: 'kodus-api' });

/** Docker as the env calls it: one container per service, two named volumes per project. */
function fakeDocker() {
    const calls = [];
    const run = async (file, args) => {
        calls.push([file, ...args].join(' '));
        if (args.includes('ps')) return { code: 0, stdout: args.at(-1) === 'gone' ? '' : `${args[2]}-${args.at(-1)}\n`, stderr: '' };
        if (args[0] === 'inspect') return { code: 0, stdout: args.at(-1) === 'kodus-live-base-kodus-api' ? '172.20.0.5 ' : '172.21.0.5 ', stderr: '' };
        if (args[0] === 'volume' && args[1] === 'ls') return { code: 0, stdout: `${args.at(-1).split('=').at(-1)}_pgdata\n${args.at(-1).split('=').at(-1)}_mongodata\n`, stderr: '' };
        if (args.includes('exec')) return { code: 3, stdout: 'out', stderr: 'err' };
        return { code: 0, stdout: '', stderr: '' };
    };
    return { run, calls };
}

const httpProbe = (path, extra = {}) => ({ id: 'p', origin: 'agent', purpose: 'x', expected: '201', compare: ['status'], spec: { kind: 'http', target: { service: 'kodus-api', port: 3001 }, method: 'POST', path, headers: { 'Content-Type': 'application/json' }, body: '{"a":1}', timeoutMs: 1_000, ...extra } });

test('a probe goes to the side’s own container, and comes back as the observer answers it', async () => {
    const docker = fakeDocker();
    const seen = [];
    const fetch = async (url, init) => {
        seen.push({ url, method: init.method, body: init.body, redirect: init.redirect });
        return new Response('{"data":{"accessToken":"t"}}', { status: 201, headers: { 'content-type': 'application/json' } });
    };
    const env = new LocalComposeEnv({ base: stack('kodus-live-base'), pr: stack('kodus-live-pr') }, { run: docker.run, fetch });
    const out = await env.probe('base', httpProbe('/auth/login?x=1'), 'step-1');
    assert.deepStrictEqual(seen, [{ url: 'http://172.20.0.5:3001/auth/login?x=1', method: 'POST', body: '{"a":1}', redirect: 'manual' }]);
    assert.strictEqual(out.transport, 'ok');
    assert.strictEqual(out.vmHealth, 'ok');
    assert.strictEqual(out.http.status, 201);
    assert.strictEqual(out.http.body, '{"data":{"accessToken":"t"}}');
    assert.deepStrictEqual(out.requests, [{ method: 'POST', route: '/auth/login', status: 201 }]);
    env.phase = 'replay';
    await env.probe('pr', httpProbe('/auth/login'), 'step-2');
    assert.deepStrictEqual(env.sent.map((s) => [s.side, s.phase, s.status]), [['base', 'plan', 201], ['pr', 'replay', 201]]);
    assert.strictEqual(seen[1].url, 'http://172.21.0.5:3001/auth/login');
});

test('no container, or no answer, is the observer’s lost transport', async () => {
    const docker = fakeDocker();
    const env = new LocalComposeEnv({ base: stack('kodus-live-base'), pr: stack('kodus-live-pr') }, { run: docker.run, fetch: async () => { throw new TypeError('fetch failed'); } });
    assert.strictEqual((await env.probe('base', httpProbe('/x', { target: { service: 'gone', port: 1 } }), 's')).transport, 'lost');
    assert.strictEqual((await env.probe('base', httpProbe('/x'), 's')).transport, 'lost');
    assert.strictEqual(env.sent.at(-1).why, 'refused');
});

test('a reset puts back the copy taken at the first ready, then boots the project and reads its address again', async () => {
    const docker = fakeDocker();
    const env = new LocalComposeEnv({ base: stack('kodus-live-base'), pr: stack('kodus-live-pr') }, { run: docker.run, fetch: async () => new Response('', { status: 200 }) });
    await env.snapshot('base');
    await env.probe('base', httpProbe('/x'), 's');
    docker.calls.length = 0;
    await env.reset('base');
    const copies = docker.calls.filter((c) => c.startsWith('docker run --rm'));
    assert.deepStrictEqual(copies.map((c) => c.match(/-v (\S+):\/from/)[1]), ['kodus-live-base_mongodata-snap', 'kodus-live-base_pgdata-snap']);
    assert.ok(docker.calls[0].includes(' stop'), 'stops before copying');
    assert.ok(docker.calls.at(-1).includes('up -d --no-build --wait'), 'boots after copying');
    await env.probe('base', httpProbe('/x'), 's');
    assert.ok(docker.calls.some((c) => c.includes(' ps -q kodus-api')), 'the address is read again');
});

test('a command runs in the public service unless the request names one', async () => {
    const docker = fakeDocker();
    const env = new LocalComposeEnv({ base: stack('kodus-live-base'), pr: stack('kodus-live-pr') }, { run: docker.run });
    const out = await env.exec('base', { stepId: 'e', command: 'ls /', timeoutMs: 1_000 });
    assert.deepStrictEqual([out.exitCode, out.stdout, out.stderr, out.transport], [3, 'out', 'err', 'ok']);
    assert.ok(docker.calls[0].endsWith('exec -T kodus-api sh -c ls /'));
    await env.exec('base', { stepId: 'e', command: 'id', timeoutMs: 1_000, service: 'worker' });
    assert.ok(docker.calls[1].endsWith('exec -T worker sh -c id'));
});

test('both sides answer on the image the replay pins: another one makes every verdict inconclusive', async () => {
    const docker = fakeDocker();
    const env = new LocalComposeEnv({ base: stack('kodus-live-base'), pr: stack('kodus-live-pr') }, { run: docker.run, fetch: async () => new Response('', { status: 200 }) });
    assert.strictEqual(PINNED_IMAGE_ID, 'local');
    assert.deepStrictEqual([(await env.probe('base', httpProbe('/x'), 's')).imageId, (await env.probe('pr', httpProbe('/x'), 's')).imageId], [PINNED_IMAGE_ID, PINNED_IMAGE_ID]);
});

test('docker and git run with only PATH, HOME and DOCKER_*: never the eval’s .env', async () => {
    const { childEnv, runCommand } = require('./local-env');
    const env = childEnv({ PATH: '/bin', HOME: '/h', DOCKER_HOST: 'unix:///d.sock', API_CLOUD_MODE: 'true', API_PG_DB_HOST: 'prod-db', OPENAI_API_KEY: 'k' });
    assert.deepStrictEqual(env, { PATH: '/bin', HOME: '/h', DOCKER_HOST: 'unix:///d.sock' });
    process.env.API_LIVE_ENV_PROBE = 'leaked';
    try {
        const r = await runCommand(process.execPath, ['-e', 'process.stdout.write(String(process.env.API_LIVE_ENV_PROBE))']);
        assert.strictEqual(r.stdout, 'undefined');
    } finally {
        delete process.env.API_LIVE_ENV_PROBE;
    }
});
