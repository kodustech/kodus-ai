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
                sensitiveFiles: [],
            },
        ],
    }) as any;

it('marks what moved since the last completed scan of the repository', async () => {
    const scans = {
        findEarlierReports: jest.fn().mockResolvedValue([]),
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
                        sensitiveFiles: [],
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
        changes: [{ area: 'secrets', before: 0, now: 2, unit: 'places' }],
        // Neither scan looked its packages up: not compared, never "0 → 0".
        notComparable: [
            {
                area: 'vulnerable-packages',
                against: { scanId: 'before', at: '2026-12-12T00:00:00.000Z' },
                reason: 'earlier-unread',
                detail: 'did not look up known vulnerabilities',
            },
        ],
        unchanged: 3,
    });
});

it('marks nothing on the first report of a repository', async () => {
    const report = current();
    await compareReports(
        {
            findEarlierReports: jest.fn().mockResolvedValue([]),
            findPreviousReport: jest.fn().mockResolvedValue(null),
        },
        scan,
        report,
    );
    expect(report.since).toBeUndefined();
});

describe('an area the baseline did not read in full', () => {
    const source = (extra: Record<string, unknown>) => ({
        repository: { id: '1', host: 'github.com' },
        partial: false,
        secretRisks: [],
        ...extra,
    });
    const reportOf = (extra: Record<string, unknown>) => ({
        sources: [source(extra)],
    });

    it('never compares with an older scan: the area is not compared and the baseline is the only one named', async () => {
        const scans = {
            findPreviousReport: jest.fn().mockResolvedValue({
                scanId: 'baseline',
                at: '2026-12-12T00:00:00.000Z',
                analyses: ['supply', 'infrastructure'],
                report: reportOf({ secretsMore: true }),
            }),
            findEarlierReports: jest.fn().mockResolvedValue([
                {
                    scanId: 'older-full',
                    at: '2026-12-08T00:00:00.000Z',
                    report: reportOf({}),
                },
            ]),
        };
        const report = current();

        await compareReports(scans, scan, report);

        expect(scans.findEarlierReports).not.toHaveBeenCalled();
        expect(report.since!.scanId).toBe('baseline');
        expect(
            report.since!.changes.filter(
                (c) => c.against && c.against.scanId !== report.since!.scanId,
            ),
        ).toEqual([]);
        expect(report.since!.notComparable).toContainEqual(
            expect.objectContaining({
                area: 'secrets',
                reason: 'earlier-unread',
                against: { scanId: 'baseline', at: '2026-12-12T00:00:00.000Z' },
            }),
        );
    });

    it('names the baseline and the cause when no scan in reach read it', async () => {
        const scans = {
            findPreviousReport: jest.fn().mockResolvedValue({
                scanId: 'baseline',
                at: '2026-12-12T00:00:00.000Z',
                analyses: ['supply', 'infrastructure'],
                report: reportOf({ secretsMore: true }),
            }),
            findEarlierReports: jest.fn().mockResolvedValue([]),
        };
        const report = current();

        await compareReports(scans, scan, report);

        expect(report.since!.notComparable).toContainEqual({
            area: 'secrets',
            against: { scanId: 'baseline', at: '2026-12-12T00:00:00.000Z' },
            reason: 'earlier-unread',
            detail: 'found more credential places than it lists',
        });
    });

    it('does not blame the credential search when this scan lists every place', async () => {
        const scans = {
            findPreviousReport: jest.fn().mockResolvedValue({
                scanId: 'baseline',
                at: '2026-12-12T00:00:00.000Z',
                analyses: ['supply', 'infrastructure'],
                report: reportOf({ secretsUnread: true }),
            }),
            findEarlierReports: jest.fn().mockResolvedValue([]),
        };
        const report = current();

        await compareReports(scans, scan, report);

        const entry = report.since!.notComparable.find(
            (n) => n.area === 'secrets',
        );
        expect(entry?.detail).toBe('did not finish the credential search');
    });
});
