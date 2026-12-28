import type { PlannedProbe } from '@libs/runtime/contracts/run-plan';

import { eachCheckOnce } from './same-probes';

const probe = (id: string, via: string | undefined, over: Partial<PlannedProbe> = {}, spec: Record<string, unknown> = {}): PlannedProbe =>
    ({
        entryPoint: 'GET /api/reports',
        ...(via ? { via } : {}),
        probe: { id, origin: 'agent', purpose: `why ${id}`, expected: `words of ${id}`, compare: ['status', 'json'], spec: { kind: 'http', method: 'GET', path: '/api/reports?page=1', role: 'admin', ...spec } },
        assertions: { kind: 'http', status: 200 },
        ...over,
    }) as PlannedProbe;

describe('eachCheckOnce', () => {
    it('keeps the first of equal probes and names the files of the others', () => {
        const out = eachCheckOnce([probe('route', 'server/reports.get.ts'), probe('reader', 'server/reader.ts'), probe('shared', 'utils/reports.ts'), probe('again', 'server/reader.ts')]);
        expect(out.map((p) => [p.probe.id, p.via, p.alsoVia])).toEqual([['route', 'server/reports.get.ts', ['server/reader.ts', 'utils/reports.ts']]]);
    });

    it('gives a probe with no file of its own the file of its copy', () => {
        const [only] = eachCheckOnce([probe('route', undefined), probe('reader', 'server/reader.ts'), probe('shared', 'utils/reports.ts')]);
        expect([only.via, only.alsoVia]).toEqual(['server/reader.ts', ['utils/reports.ts']]);
    });

    it.each([
        ['another query', {}, { path: '/api/reports?page=0' }],
        ['another role', {}, { role: 'operator' }],
        ['another expected status', { assertions: { kind: 'http', status: 404 } }, {}],
        ['another text expected', { assertions: { kind: 'http', status: 200, bodyIncludes: 'total' } }, {}],
        ['requests before it', { given: [{ method: 'POST', path: '/api/reports' }] }, {}],
        ['another route', { entryPoint: 'GET /api/:kind' }, {}],
    ])('keeps a probe with %s', (_name, over, spec) => {
        const probes = [probe('first', 'a.ts'), probe('second', 'b.ts', over as Partial<PlannedProbe>, spec)];
        expect(eachCheckOnce(probes)).toEqual(probes);
    });
});
