import type { ProbeVerdict, RuntimeRunProjection } from '@libs/runtime/run';

import { ProjectionBrowserScreenshotReader } from './projection-browser-screenshot.reader';

const RUN = 'run-1';
const PR_STEP = '22222222-2222-4222-8222-222222222222';

const browserVerdict = (probeId: string): ProbeVerdict =>
    ({
        probeId,
        entryPoint: 'GET /',
        verdict: 'finding',
        reason: 'x',
        lanes: {
            base: { side: 'base', round: 1, stepId: '11111111-1111-4111-8111-111111111111', events: [], captured: { requests: false, logs: false, db: false, outbound: false }, artifacts: [], truncated: false },
            pr: {
                side: 'pr',
                round: 1,
                stepId: PR_STEP,
                events: [],
                captured: { requests: false, logs: false, db: false, outbound: false },
                artifacts: [],
                truncated: false,
                browser: { steps: [{ index: 0, kind: 'goto', label: 'goto /', ok: true, startMs: 0, endMs: 1, screenshot: 'screenshot-0' }], console: [], network: [], truncated: false },
            },
        },
    }) as unknown as ProbeVerdict;

const run = (organizationId: string): RuntimeRunProjection => ({ runId: RUN, organizationId, findings: [browserVerdict('orders-page')], probes: [browserVerdict('other')] }) as unknown as RuntimeRunProjection;

describe('ProjectionBrowserScreenshotReader', () => {
    it('reads only the findings and probes of the org it was given, for the probes asked', async () => {
        const getSummary = jest.fn().mockResolvedValue(run('org-a'));
        const pairs = await new ProjectionBrowserScreenshotReader({ get: jest.fn(), getSummary }).pairsOf({ organizationId: 'org-a', runId: RUN }, ['orders-page']);
        expect(getSummary).toHaveBeenCalledWith(RUN, { organizationId: 'org-a' }, ['findings', 'probes']);
        expect([...pairs.keys()]).toEqual(['orders-page']);
        expect(pairs.get('orders-page')).toEqual({ pr: { stepId: PR_STEP, type: 'screenshot-0' } });
    });

    it('a Run of another org reads as nothing', async () => {
        const getSummary = jest.fn().mockResolvedValue(run('org-b'));
        const pairs = await new ProjectionBrowserScreenshotReader({ get: jest.fn(), getSummary }).pairsOf({ organizationId: 'org-a', runId: RUN }, ['orders-page']);
        expect(pairs.size).toBe(0);
    });
});
