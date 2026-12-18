import { releaseGate, scanIsPartial } from './release-gate';

const scan = { id: 's1', status: 'completed', partial: false };
const issue = (over: Record<string, unknown> = {}) => ({
    uuid: 'i1',
    title: 'SQL injection in search',
    severity: 'high',
    filePath: 'src/search.ts',
    startLine: 12,
    verified: true,
    ...over,
});

describe('releaseGate', () => {
    it('fails only on verified issues at or above failOn', () => {
        const verdict = releaseGate({
            scan,
            issues: [
                issue(),
                issue({ uuid: 'i2', severity: 'medium' }),
                issue({ uuid: 'i3', verified: false, severity: 'critical' }),
                issue({
                    uuid: 'i4',
                    verified: undefined,
                    severity: 'critical',
                }),
            ],
        });
        expect(verdict.result).toBe('fail');
        expect(verdict.blocking.map((b) => b.uuid)).toEqual(['i1']);
        expect(verdict.counts).toEqual({
            verified: { critical: 0, high: 1, medium: 1, low: 0 },
            reproduced: 0,
            notVerified: 2,
        });
    });

    it('never blocks on a finding the check could not judge', () => {
        const verdict = releaseGate({
            scan,
            issues: [
                issue({ verified: false, severity: 'critical' }),
                issue({
                    uuid: 'i2',
                    verified: undefined,
                    severity: 'critical',
                }),
            ],
            failOn: 'low',
        });
        expect(verdict.result).toBe('pass');
        expect(verdict.blocking).toEqual([]);
    });

    it('is unknown, never pass, without a scan or after a partial one', () => {
        expect(releaseGate({ issues: [] })).toMatchObject({
            result: 'unknown',
            reason: 'never-scanned',
        });
        expect(
            releaseGate({ issues: [], scan: { ...scan, partial: true } }),
        ).toMatchObject({ result: 'unknown', reason: 'partial-scan' });
        // A verified finding fails the gate whatever the coverage.
        expect(
            releaseGate({ issues: [issue()], scan: { ...scan, partial: true } })
                .result,
        ).toBe('fail');
        expect(releaseGate({ issues: [issue()] }).result).toBe('fail');
    });

    it('lowers the bar with failOn and lists reproduced issues first', () => {
        const verdict = releaseGate({
            scan,
            failOn: 'medium',
            issues: [
                issue({ uuid: 'a', severity: 'medium' }),
                issue({ uuid: 'b', severity: 'medium', reproduced: true }),
                issue({ uuid: 'c', severity: 'critical' }),
                issue({ uuid: 'd', severity: 'low' }),
            ],
        });
        expect(verdict.blocking.map((b) => b.uuid)).toEqual(['c', 'b', 'a']);
        expect(verdict.counts.reproduced).toBe(1);
    });
});

describe('scanIsPartial', () => {
    const coverage = {
        unitsFailed: 0,
        unitsSkippedByBudget: 0,
        notExaminedTotal: 0,
    };
    it('is partial when the scan stopped by budget or left areas unread', () => {
        expect(scanIsPartial({ status: 'completed', coverage })).toBe(false);
        expect(scanIsPartial({ status: 'stopped_by_budget', coverage })).toBe(
            true,
        );
        expect(scanIsPartial({ status: 'completed' })).toBe(true);
        expect(
            scanIsPartial({
                status: 'completed',
                coverage: { ...coverage, unitsFailed: 1 },
            }),
        ).toBe(true);
        expect(
            scanIsPartial({
                status: 'completed',
                coverage: { ...coverage, filesBeyondPlan: 3 },
            }),
        ).toBe(true);
    });
});
