import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync } from 'fs';
import { createServer } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

import { LOCALHOST_FORWARD_PATH, type SpecResult } from '@libs/runtime/suite';

import { downTargetsOf, forwardDownCause, forwardTargetsOf, isForwardReset, probeCommand } from './suite-forward';

const reset = (url: string, code = 'ECONNRESET') => `\`cy.request()\` failed trying to load:\n\n${url}\n\nWe received this error at the network level:\n\n  > Error: read ${code}`;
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

describe('the probe run in a suite container', () => {
    // A port nothing listens on: taken, then freed.
    const closedPort = async (): Promise<number> => {
        const server = createServer();
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as { port: number }).port;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        return port;
    };
    // Runs the probe as the engine does (`node -e <script> targets`); `forwarder` makes the container look like one Kodus wrote.
    const probe = (port: number, forwarder: boolean): string => {
        const args = ['-e', probeScriptOf(probeCommand([{ service: '127.0.0.1', port }])), `127.0.0.1:${port}`];
        if (!forwarder) return execFileSync(process.execPath, args, { encoding: 'utf8' });
        const dir = mkdtempSync(join(tmpdir(), 'kodus-forward-'));
        const preload = join(dir, 'forwarder-installed.cjs');
        writeFileSync(preload, `const fs = require('fs'); const real = fs.existsSync; fs.existsSync = (p) => p === ${JSON.stringify(LOCALHOST_FORWARD_PATH)} || real(p);`);
        return execFileSync(process.execPath, ['--require', preload, ...args], { encoding: 'utf8' });
    };
    const probeScriptOf = (command: string): string => {
        const quoted = command.slice('node -e '.length, command.lastIndexOf(' '));
        return quoted.slice(1, -1).replace(/'\\''/g, "'");
    };

    it('reports a port that does not answer on localhost when Kodus forwards there', async () => {
        const port = await closedPort();
        expect(downTargetsOf(probe(port, true))).toEqual([`127.0.0.1:${port}`]);
    });

    it('reports nothing in a container without Kodus\'s forwarder, whose suite service answers localhost its own way', async () => {
        const port = await closedPort();
        expect(downTargetsOf(probe(port, false))).toEqual([]);
    });
});

describe('a spec red because the forwarded port reset the connection', () => {
    it('is one when every failed test failed on a request to 127.0.0.1 that was reset or refused', () => {
        expect(isForwardReset(spec([reset('http://127.0.0.1:5001/p/us-central1/iam-api/healthz')]))).toBe(true);
        expect(isForwardReset(spec([reset('http://127.0.0.1:9099/identitytoolkit', 'ECONNREFUSED'), reset('http://127.0.0.1:9093/v1/x')]))).toBe(true);
    });

    it('is not one when a test failed for its own reason, or the spec passed', () => {
        expect(isForwardReset(spec([reset('http://127.0.0.1:5001/x'), 'expected 3 got 4']))).toBe(false);
        expect(isForwardReset(spec([undefined], 'passed'))).toBe(false);
        expect(isForwardReset(spec([reset('http://example.test/x')]))).toBe(false);
    });
});
