import { inventoryEvidence } from './inventory-review';
import type { ApplicationReport } from '../domain/application-report';

it('keeps bounded samples, advisory priority and counts without raw files or profiles', () => {
    const report: ApplicationReport = {
        partial: true,
        catalog: true,
        buckets: [{ name: 'demo', observed: 'Enabled', status: 'observed' }],
        sources: [
            {
                repository: {
                    id: '1',
                    fullName: 'hidden/repo',
                    revision: '123',
                    platform: 'GITHUB',
                    host: 'github.com',
                },
                partial: true,
                resources: [],
                packages: Array.from({ length: 1500 }, (_, i) => ({
                    name: 'lib' + i,
                    version: '1',
                    parent: 'root',
                    path: 'hidden/path',
                    advisories: i === 1499 ? ['TEST-123'] : [],
                })),
            },
        ],
    };
    const evidence = inventoryEvidence(report, ['supply']);
    expect(evidence.supply?.links).toBe(1500);
    expect(evidence.supply?.sample).toHaveLength(10);
    expect(evidence.supply?.sample[0]).toBe('lib1499@1 TEST-123');
    report.sources[0].packages[1499].name = 'a'.repeat(71) + '🐋tail';
    expect(inventoryEvidence(report, ['supply']).supply?.sample[0]).toBe(
        'a'.repeat(71) + '🐋@1 TEST-123',
    );
    expect(JSON.stringify(evidence)).not.toMatch(/demo|hidden/);
    expect(inventoryEvidence(report, ['cloud'])).toEqual({
        partial: true,
        sources: 1,
        cloud: {
            s3Versioning: [['observed', 1]],
            sample: [['demo', 'Enabled', 'observed']],
        },
    });
});
