import { compareReports } from './report-since';
import type { ApplicationReport } from '../domain/application-report';

const scan = {
    uuid: 'now',
    organizationId: 'org',
    repository: {
        id: '1',
        host: 'github.com',
        platform: 'GITHUB',
        fullName: 'o/r',
    },
    createdAt: '2026-12-19T00:00:00.000Z',
    analyses: ['supply', 'infrastructure'],
} as any;
const current = (): ApplicationReport =>
    ({
        partial: false,
        catalog: false,
        buckets: [],
        sources: [
            {
                repository: { id: '1', host: 'github.com' },
                partial: false,
                resources: [],
                packages: [],
                secretRisks: [{ severity: 'high' }, { severity: 'high' }],
            },
        ],
    }) as any;

it('marks what moved since the last completed scan of the repository', async () => {
    const scans = {
        findPreviousReport: jest.fn().mockResolvedValue({
            scanId: 'before',
            at: '2026-12-12T00:00:00.000Z',
            analyses: ['supply', 'infrastructure'],
            report: {
                sources: [
                    {
                        repository: { id: '1', host: 'github.com' },
                        partial: false,
                        secretRisks: [],
                    },
                ],
            },
        }),
    };
    const report = current();
    await compareReports(scans, scan, report);
    expect(scans.findPreviousReport).toHaveBeenCalledWith(
        'org',
        { platform: 'GITHUB', host: 'github.com', id: '1' },
        scan.createdAt,
        'now',
    );
    expect(report.since).toEqual({
        scanId: 'before',
        at: '2026-12-12T00:00:00.000Z',
        changes: [{ area: 'secrets', before: 0, now: 2 }],
        // Neither scan looked its packages up: not compared, never "0 → 0".
        notComparable: [{ area: 'vulnerable-packages' }],
    });
});

it('marks nothing on the first report of a repository', async () => {
    const report = current();
    await compareReports(
        { findPreviousReport: jest.fn().mockResolvedValue(null) },
        scan,
        report,
    );
    expect(report.since).toBeUndefined();
});
