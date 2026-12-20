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
        changes: [{ area: 'secrets', before: 0, now: 2 }],
        // Neither scan looked its packages up: not compared, never "0 → 0".
        notComparable: [
            {
                area: 'vulnerable-packages',
                against: { scanId: 'before', at: '2026-12-12T00:00:00.000Z' },
                reason: 'earlier-unread',
                detail: 'did not look up known vulnerabilities',
            },
        ],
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

describe('look-back for an area the baseline did not read in full', () => {
    const source = (extra: Record<string, unknown>) => ({
        repository: { id: '1', host: 'github.com' },
        partial: false,
        secretRisks: [],
        ...extra,
    });
    const reportOf = (extra: Record<string, unknown>) => ({
        sources: [source(extra)],
    });

    it('compares with the nearest older scan that read it and names that scan', async () => {
        const scans = {
            findPreviousReport: jest.fn().mockResolvedValue({
                scanId: 'baseline',
                at: '2026-12-12T00:00:00.000Z',
                analyses: ['supply', 'infrastructure'],
                report: reportOf({ secretsMore: true }),
            }),
            findEarlierReports: jest.fn().mockResolvedValue([
                {
                    scanId: 'older-partial',
                    at: '2026-12-10T00:00:00.000Z',
                    report: reportOf({ secretsUnread: true }),
                },
                {
                    scanId: 'older-full',
                    at: '2026-12-08T00:00:00.000Z',
                    report: reportOf({}),
                },
            ]),
        };
        const report = current();

        await compareReports(scans, scan, report);

        expect(scans.findEarlierReports).toHaveBeenCalledWith(
            'org',
            { platform: 'GITHUB', host: 'github.com', id: '1' },
            '2026-12-12T00:00:00.000Z',
            5,
        );
        expect(report.since!.scanId).toBe('baseline');
        expect(report.since!.changes).toEqual([
            {
                area: 'secrets',
                before: 0,
                now: 2,
                against: {
                    scanId: 'older-full',
                    at: '2026-12-08T00:00:00.000Z',
                },
            },
        ]);
        expect(
            report.since!.notComparable.some((n) => n.area === 'secrets'),
        ).toBe(false);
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
