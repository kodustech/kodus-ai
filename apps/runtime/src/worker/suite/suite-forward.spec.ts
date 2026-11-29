import type { SpecResult } from '@libs/runtime/suite';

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
