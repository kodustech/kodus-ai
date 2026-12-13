import type { ProbeVerdict } from '@libs/runtime/run';
import { RuntimeRunReportSchema } from '@libs/runtime/run/run-report';

import { buildReport, replayOf, scenarioOf } from './report';

// A finding's scenario in the report: the planner's purpose for its probe,
// on one line and cut, so the PR comment can name what was checked.

const finding: ProbeVerdict = { probeId: 'add-missing-cart', entryPoint: 'POST /carts/:id/items', verdict: 'finding', reason: 'differs' };

describe('scenarioOf', () => {
    it('puts the purpose on one line and cuts it to 160 characters', () => {
        expect(scenarioOf(new Map([['p', '  Add an item\n to a cart  ']]), 'p')).toEqual({ scenario: 'Add an item to a cart' });
        expect(scenarioOf(new Map([['p', 'x'.repeat(400)]]), 'p').scenario).toHaveLength(160);
    });

    it('is absent without a purpose for that probe', () => {
        expect(scenarioOf(undefined, 'p')).toEqual({});
        expect(scenarioOf(new Map([['q', 'other']]), 'p')).toEqual({});
        expect(scenarioOf(new Map([['p', '   ']]), 'p')).toEqual({});
    });
});

describe('buildReport scenarios', () => {
    it('names the scenario on the path of the probe it belongs to, and the report still parses', () => {
        const report = buildReport({
            req: { requestedAt: '2026-12-08T00:00:00.000Z', trigger: 'pull_request', headSha: 'a'.repeat(40) },
            state: 'regression',
            probes: [finding, { ...finding, probeId: 'other' }],
            steps: [],
            uncovered: [],
            scenarios: new Map([['add-missing-cart', 'Add an item to a cart that does not exist']]),
        });
        expect(report.paths[0].scenario).toBe('Add an item to a cart that does not exist');
        expect(report.paths[1].scenario).toBeUndefined();
        expect(RuntimeRunReportSchema.safeParse(report).error?.issues).toBeUndefined();
    });
});

describe('replayOf', () => {
    const http = (method: string, path: string, body?: string) => ({ kind: 'http', target: { service: 'api', port: 3000 }, method, path, ...(body ? { body } : {}), timeoutMs: 5_000 }) as any;

    it('lists the setup requests, then the probe, each with its body cut to 500 characters', () => {
        const replay = replayOf({
            spec: http('POST', '/carts/{{cart_id}}/items', `{"productId":1,"quantity":${'9'.repeat(600)}}`),
            given: [{ method: 'POST', path: '/carts', capture: { cart_id: '$.id' } }],
        } as any);
        expect(replay?.requests).toEqual([
            { method: 'POST', path: '/carts' },
            { method: 'POST', path: '/carts/{{cart_id}}/items', body: expect.any(String) },
        ]);
        expect(replay?.requests[1].body).toHaveLength(500);
    });

    it('keeps the last three setup requests at most, and nothing for a browser or sql probe', () => {
        const given = ['/a', '/b', '/c', '/d'].map((path) => ({ method: 'POST', path }));
        expect(replayOf({ spec: http('GET', '/x'), given } as any)?.requests.map((r) => r.path)).toEqual(['/b', '/c', '/d', '/x']);
        expect(replayOf({ spec: { kind: 'browser', steps: [] } } as any)).toBeUndefined();
        expect(replayOf({ spec: { kind: 'sql', query: 'select 1' } } as any)).toBeUndefined();
    });

    it('rides on the path of its probe in the report, which still parses', () => {
        const report = buildReport({
            req: { requestedAt: '2026-12-08T00:00:00.000Z', trigger: 'pull_request', headSha: 'a'.repeat(40) },
            state: 'regression',
            probes: [finding],
            steps: [],
            uncovered: [],
            replays: new Map([['add-missing-cart', { requests: [{ method: 'POST', path: '/carts/9/items', body: '{"quantity":0}' }] }]]),
        });
        expect(report.paths[0].replay?.requests[0].path).toBe('/carts/9/items');
        expect(RuntimeRunReportSchema.safeParse(report).error?.issues).toBeUndefined();
    });
});
