import { codeReadGap } from './read-gaps';
import {
    gateConcerns,
    releaseGate,
    scanIsPartial,
    storedGateGaps,
} from './release-gate';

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
    it.each([
        [{ unitsTotal: 10, unitsDone: 10 }],
        [{ unitsTotal: 10, unitsDone: 10, filesBeyondPlan: 2 }],
        [{ unitsTotal: 10, unitsDone: 9 }],
        [{ unitsTotal: 10, unitsDone: 10, unitsSkippedByBudget: 1 }],
        [{ unitsTotal: 10, unitsDone: 9, unitsFailed: 1 }],
        [{ unitsTotal: 10, unitsDone: 10, mapFailedLanguages: ['go'] }],
        [{ unitsTotal: 10, unitsDone: 10, notExaminedTotal: 1 }],
    ])('agrees with the overview on the code coverage %j', (c) => {
        expect(scanIsPartial({ status: 'completed', coverage: c })).toBe(
            codeReadGap(c),
        );
    });
    it('stays partial for a stopped scan with full coverage', () => {
        expect(
            scanIsPartial({
                status: 'stopped_by_budget',
                coverage: { unitsTotal: 3, unitsDone: 3 },
            }),
        ).toBe(true);
    });
});

describe('releaseGate concerns', () => {
    const concern = {
        code: 'live-aws-key' as const,
        count: 1,
        note: 'A leaked AWS key is active in a connected account. Deactivate it.',
    };

    it('never answers a bare pass when the report has a concern', () => {
        const v = releaseGate({ scan, issues: [], concerns: [concern] });
        expect(v.result).toBe('unknown');
        expect(v.reason).toBe('report-not-clean');
        expect(v.concerns).toHaveLength(1);
        expect(v.scope).toBe('code');
    });

    it('still passes with no concern, and says it is for code', () => {
        const v = releaseGate({ scan, issues: [], concerns: [] });
        expect(v.result).toBe('pass');
        expect(v.reason).toBe('clean');
        expect(v.scope).toBe('code');
        expect(v.concerns).toEqual([]);
    });

    it('keeps fail and carries the concerns', () => {
        const v = releaseGate({
            scan,
            issues: [issue()],
            concerns: [concern],
        });
        expect(v.result).toBe('fail');
        expect(v.reason).toBe('verified-findings');
        expect(v.concerns).toHaveLength(1);
    });
});

describe('gateConcerns', () => {
    const base = { liveKeys: 0, agentHigh: 0, failedAccounts: 0, readGaps: [] };
    const codes = (over: Partial<typeof base>) =>
        gateConcerns({ ...base, ...over }).map((c) => c.code);

    it('raises nothing for an empty or missing report', () => {
        expect(gateConcerns(undefined)).toEqual([]);
        expect(codes({})).toEqual([]);
    });
    it('raises live-aws-key with its count', () => {
        const [c] = gateConcerns({ ...base, liveKeys: 2 });
        expect(c).toMatchObject({ code: 'live-aws-key', count: 2 });
    });
    it('raises agent-risk and cloud-account-failed by count', () => {
        expect(codes({ agentHigh: 1, failedAccounts: 1 })).toEqual([
            'agent-risk',
            'cloud-account-failed',
        ]);
    });
    it('does not gate on the files, secrets, agents or cloud gaps', () => {
        expect(
            codes({ readGaps: ['files', 'secrets', 'agents', 'cloud'] }),
        ).toEqual([]);
    });
    it.each(['advisories', 'alerts-off'])('raises on gap %s', (gap) => {
        expect(codes({ readGaps: [gap] })).toEqual(['dependencies-unchecked']);
    });

    it('reads the gap from the report when the stored list lacks it', () => {
        const stored = storedGateGaps([], {
            catalog: false,
            sources: [{ packages: [{}], advisoriesChecked: false }],
        });
        expect(stored).toContain('alerts-off');
        expect(codes({ readGaps: stored })).toEqual(['dependencies-unchecked']);
        expect(
            storedGateGaps(['files'], {
                sources: [
                    {
                        packages: [{}],
                        advisoriesChecked: false,
                        advisoriesFailed: true,
                    },
                ],
            }),
        ).toEqual(['files', 'advisories']);
        expect(
            storedGateGaps([], {
                sources: [{ packages: [{}], advisoriesChecked: true }],
            }),
        ).toEqual([]);
    });
});
