import { execFileSync, spawnSync } from 'child_process';
import { createServer } from 'net';
import { join } from 'path';

import { LOCALHOST_FORWARD_PATH, type SpecResult } from '@libs/runtime/suite';

import { isEnvironmentFailure } from '@libs/runtime/suite';
import { containerExitedCause, DIAGNOSTICS_COMMAND, directModeOf, downServicesOf, loopbackPortsOf, downTargetsOf, forwardDownCause, forwardTargetsOf, isForwardReset, parseServiceDiagnostics, probeCommand, serviceDeathOf } from './suite-forward';

const reset = (url: string, code = 'ECONNRESET') => `\`cy.request()\` failed trying to load:\n\n${url}\n\nWe received this error at the network level:\n\n  > Error: read ${code}`;
const timedOut = (url: string) => `\`cy.request()\` timed out waiting \`30000ms\` for a response from your server.\n\nThe request we sent was:\n\nMethod: GET\nURL: ${url}\n\nNo response was received within the timeout.`;
const spec = (errors: Array<string | undefined>, status: 'failed' | 'passed' = 'failed'): SpecResult => ({
    spec: 'a.cy.ts',
    status,
    durationMs: 0,
    tests: errors.map((error, i) => ({ title: `t${i}`, status: error ? 'failed' : 'passed', attempts: [{ ms: 0, status: error ? 'failed' : 'passed', ...(error ? { error } : {}) }] })),
});

describe('the ports the suite container forwards to localhost', () => {
    it('are the recipe expose list without the suite service, each port once, the first service keeping it', () => {
        const expose = [
            { service: 'web', port: 3000, kind: 'http' as const },
            { service: 'firebase', port: 5001, kind: 'http' as const },
            { service: 'firebase', port: 9099, kind: 'http' as const },
            { service: 'mock', port: 3000, kind: 'http' as const },
            { service: 'e2e', port: 4000, kind: 'http' as const },
        ];
        expect(forwardTargetsOf(expose, 'e2e')).toEqual([
            { service: 'web', port: 3000 },
            { service: 'firebase', port: 5001 },
            { service: 'firebase', port: 9099 },
        ]);
    });

    it('are none when the suite runs in the public service (nothing is forwarded there)', () => {
        expect(forwardTargetsOf([{ service: 'web', port: 3000, kind: 'http' as const }], undefined)).toEqual([]);
    });
});

describe('the probe of the forwarded ports', () => {
    it('runs a node script in the suite container with every target as service:port', () => {
        const cmd = probeCommand([{ service: 'firebase', port: 5001 }, { service: 'web', port: 3000 }]);
        expect(cmd.startsWith('node -e ')).toBe(true);
        expect(cmd.endsWith(' firebase:5001 web:3000')).toBe(true);
    });

    it('reads the targets that did not answer, and nothing from other lines', () => {
        expect(downTargetsOf('down 127.0.0.1:5001\nok\ndown firebase:9099\nnoise')).toEqual(['127.0.0.1:5001', 'firebase:9099']);
        expect(downTargetsOf('')).toEqual([]);
    });

    it('names the cause as a forward_down infra signature', () => {
        expect(forwardDownCause(['127.0.0.1:5001', 'firebase:9099'])).toBe('forward_down: 127.0.0.1:5001, firebase:9099 did not answer from the suite container');
    });
});

// A static module: it reads the forwarder path from the environment, so no script is assembled from a value.
const FORWARDER_PRELOAD = join(__dirname, 'forwarder-installed.fixture.cjs');

describe('the probe run in a suite container', () => {
    // A port nothing listens on: taken, then freed.
    const closedPort = async (): Promise<number> => {
        const server = createServer();
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as { port: number }).port;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        return port;
    };
    // A service name nothing resolves: the only address the probe can reach is the one it is told, never 127.0.0.1.
    const NOWHERE = 'service-that-does-not-exist.invalid';
    // An open port on 127.0.0.1 (where Kodus's forwarder would listen), kept open while `fn` runs.
    const withOpenPort = async <T>(fn: (port: number) => T): Promise<T> => {
        const server = createServer((c) => c.destroy());
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
            return fn((server.address() as { port: number }).port);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    };
    // Runs the probe as the engine does (`node -e <script> targets`); `forwarder` makes the container look like one Kodus wrote.
    const probe = (service: string, port: number, forwarder: boolean): string => {
        const args = ['-e', probeScriptOf(probeCommand([{ service, port }])), `${service}:${port}`];
        if (!forwarder) return execFileSync(process.execPath, args, { encoding: 'utf8' });
        return execFileSync(process.execPath, ['--require', FORWARDER_PRELOAD, ...args], {
            encoding: 'utf8',
            env: { ...process.env, KODUS_TEST_FORWARDER_PATH: LOCALHOST_FORWARD_PATH },
        });
    };
    const probeScriptOf = (command: string): string => {
        const quoted = command.slice('node -e '.length, command.lastIndexOf("' ") + 1);
        return quoted.slice(1, -1).replace(/'\\''/g, "'");
    };

    it('reports a port that does not answer on localhost when Kodus forwards there', async () => {
        const port = await closedPort();
        expect(downTargetsOf(probe('127.0.0.1', port, true))).toEqual([`127.0.0.1:${port}`]);
    });

    it('asks the service after localhost when Kodus forwards there: the forwarder accepts, the service does not', async () => {
        await withOpenPort((port) => expect(downTargetsOf(probe(NOWHERE, port, true))).toEqual([`${NOWHERE}:${port}`]));
    });

    it('reports a service that does not accept as `down <service>:<port>` in a container without Kodus\'s forwarder, never as 127.0.0.1', async () => {
        const port = await closedPort();
        expect(downTargetsOf(probe(NOWHERE, port, false))).toEqual([`${NOWHERE}:${port}`]);
        expect(probe(NOWHERE, port, false)).not.toContain('127.0.0.1');
    });

    it('probes nothing at the pre-shard gate in a container without Kodus\'s forwarder, and says so', async () => {
        const port = await closedPort();
        const args = ['-e', probeScriptOf(probeCommand([{ service: NOWHERE, port }], { gate: true })), 'gate', `${NOWHERE}:${port}`];
        const out = execFileSync(process.execPath, args, { encoding: 'utf8' });
        expect(directModeOf(out)).toBe(true);
        expect(downTargetsOf(out)).toEqual([]);
    });

    it('reports nothing for a service that accepts, with or without Kodus\'s forwarder', async () => {
        await withOpenPort((port) => {
            expect(downTargetsOf(probe('127.0.0.1', port, false))).toEqual([]);
            expect(downTargetsOf(probe('127.0.0.1', port, true))).toEqual([]);
        });
    });
});

describe('the probe command and its mode', () => {
    it('asks `gate` first only for the pre-shard gate, and reads the mode line the script prints', () => {
        expect(probeCommand([{ service: 'a', port: 1 }], { gate: true }).endsWith(' gate a:1')).toBe(true);
        expect(probeCommand([{ service: 'a', port: 1 }]).endsWith(' a:1')).toBe(true);
        expect(directModeOf('mode direct\n')).toBe(true);
        expect(directModeOf('mode forwarder\ndown a:1')).toBe(false);
        expect(directModeOf('')).toBe(false);
    });

    it('reads the ports a spec tried on 127.0.0.1 from its failed tests', () => {
        expect(loopbackPortsOf(spec([reset('http://127.0.0.1:5001/x'), reset('http://127.0.0.1:9099/y')])).sort()).toEqual([5001, 9099]);
    });
});

describe('the services a down probe names', () => {
    const targets = [{ service: 'app', port: 5001 }, { service: 'app', port: 9099 }, { service: 'db', port: 5432 }];
    it('are the owners of the ports named on localhost and the services named directly, each once', () => {
        expect(downServicesOf(['127.0.0.1:5001', 'app:9099', 'db:5432'], targets)).toEqual(['app', 'db']);
    });
    it('leave out what no target owns', () => {
        expect(downServicesOf(['127.0.0.1:1', 'other:5001'], targets)).toEqual([]);
    });
});

describe('the diagnostics of a service found down', () => {
    it('read cgroup memory numbers and process names and nothing else: the command asks for no command line, environment or file', () => {
        expect(DIAGNOSTICS_COMMAND).toContain('/sys/fs/cgroup/memory.events');
        expect(DIAGNOSTICS_COMMAND).toContain('/proc/[0-9]*');
        expect(DIAGNOSTICS_COMMAND).not.toMatch(/args|cmdline|environ/);
    });

    it('does not depend on ps and ends with a status of zero whatever fails before it', () => {
        expect(DIAGNOSTICS_COMMAND).not.toMatch(/\bps\b/);
        expect(DIAGNOSTICS_COMMAND.endsWith('; true')).toBe(true);
        const sh = spawnSync('/bin/sh', ['-c', DIAGNOSTICS_COMMAND], { encoding: 'utf8' });
        expect(sh.status).toBe(0);
        expect(sh.stdout).not.toMatch(/ps: not found/);
    });

    it('reads the exec wrapper\'s container facts and nothing a command could print', () => {
        expect(containerExitedCause('container_exited status=exited exit_code=137 oom_killed=true restarts=2\nError response')).toBe('container_exited: status exited, exit code 137, oom killed true, 2 restarts');
        expect(containerExitedCause('container_gone\n')).toBe('container_gone: the container no longer exists');
        expect(containerExitedCause('grep: no such file')).toBeUndefined();
        expect(containerExitedCause('container_exited status=exited exit_code=137 oom_killed=true restarts=2 token=x')).toBeUndefined();
    });

    it('are parsed into numbers and bare process names, keeping the five biggest and dropping lines it does not know', () => {
        const out = ['current 1073741824', 'max max', 'oom 2', 'oom_kill 1', 'proc 12 900000 01:02:03 java', 'proc 7 1200 1-00:00:10 node', 'secret=abc', ...[1, 2, 3, 4].map((n) => `proc ${n} 1 00:05 sh`)].join('\n');
        const d = parseServiceDiagnostics('app', out);
        expect(d).toMatchObject({ service: 'app', memoryCurrent: 1073741824, memoryMax: null, oom: 2, oomKill: 1 });
        expect(d.top).toHaveLength(5);
        expect(d.top[0]).toEqual({ pid: 12, rssKb: 900000, elapsedSec: 3723, name: 'java' });
        expect(d.top[1]).toEqual({ pid: 7, rssKb: 1200, elapsedSec: 86410, name: 'node' });
        expect(JSON.stringify(d)).not.toContain('abc');
    });

    it('keep a bounded safe process name from an adversarial ps line, and drop a line whose columns do not parse', () => {
        const long = 'x'.repeat(200);
        const d = parseServiceDiagnostics('app', [`proc 1 10 00:01 ${long}`, 'proc 2 20 00:02 ev\u0007il\u001b[31m', 'proc 3 30 00:03 with space tail', 'proc a b c d', 'proc 4 40 bad-elapsed java'].join('\n'));
        expect(d.top.map((p) => p.name)).toEqual(['x'.repeat(32), 'evil31m', 'with', 'java']);
        expect(d.top[3].elapsedSec).toBe(0);
    });

    it('are empty facts, not an error, when the container shows no cgroup or ps', () => {
        expect(parseServiceDiagnostics('app', '')).toEqual({ service: 'app', top: [] });
    });
});

describe('a spec red because the forwarded port reset the connection', () => {
    it('is one when every failed test failed on a request to 127.0.0.1 that was reset or refused', () => {
        expect(isForwardReset(spec([reset('http://127.0.0.1:5001/p/us-central1/iam-api/healthz')]))).toBe(true);
        expect(isForwardReset(spec([reset('http://127.0.0.1:9099/identitytoolkit', 'ECONNREFUSED'), reset('http://127.0.0.1:9093/v1/x')]))).toBe(true);
    });

    it('is one when a request to 127.0.0.1 timed out waiting for an answer (an emulator that hangs, not one that resets)', () => {
        expect(isForwardReset(spec([timedOut('http://127.0.0.1:5001/p/us-central1/iam-api/healthz')]))).toBe(true);
        expect(isForwardReset(spec([timedOut('http://127.0.0.1:9093/v1/x'), reset('http://127.0.0.1:9099/y')]))).toBe(true);
        expect(isForwardReset(spec([timedOut('http://example.test/x')]))).toBe(false);
    });

    it('is not one when a test failed for its own reason, or the spec passed', () => {
        expect(isForwardReset(spec([timedOut('http://127.0.0.1:5001/x'), 'expected 3 got 4']))).toBe(false);
        expect(isForwardReset(spec([reset('http://127.0.0.1:5001/x'), 'expected 3 got 4']))).toBe(false);
        expect(isForwardReset(spec([undefined], 'passed'))).toBe(false);
        expect(isForwardReset(spec([reset('http://example.test/x')]))).toBe(false);
    });
});

describe('serviceDeathOf', () => {
    it('names the service, the exit code and the reason, an OOM kill before a plain exit', () => {
        expect(serviceDeathOf([{ signature: 'web:exited:1:0', message: '' }, { signature: 'app:oom_killed:137:2', message: 'limit 9546 MB' }])).toBe('service_died: app was killed for memory (exit 137): limit 9546 MB');
        expect(serviceDeathOf([{ signature: 'web:exited:1:0', message: '' }])).toBe('service_died: web exited (exit 1)');
    });
    it('ignores restarts, cgroup rows and anything that is not a death', () => {
        expect(serviceDeathOf([{ signature: 'cgroup:oom_kill:3', message: '' }, { signature: 'web:restarted:0:2', message: '' }, { signature: 'oom:capped', message: '' }])).toBeUndefined();
        expect(serviceDeathOf([])).toBeUndefined();
    });
});
