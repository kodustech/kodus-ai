import type { ProbeVerdict } from '@libs/runtime/run';
import { RuntimeRunReportSchema } from '@libs/runtime/run/run-report';

import { buildReport, scenarioOf } from './report';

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
