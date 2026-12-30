import { codeReadGap } from './read-gaps';
import {
    gateCoverage,
    gateConcerns,
    releaseGate,
    scanIsPartial,
    storedGateGaps,
    gateStaleness,
    parseCommit,
    parseMaxAge,
    partialCause,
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
            recheck: 0,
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

describe('releaseGate on a proof made on code that has changed since', () => {
    const provenAt = {
        commitSha: 'aaa',
        files: [{ path: 'src/search.ts', blob: 'b1' }],
    };
    const moved = {
        commitSha: 'bbb',
        files: [{ path: 'src/search.ts', blob: 'b2' }],
    };

    it('does not count it as verified or reproduced, and never passes on it', () => {
        const verdict = releaseGate({
            scan,
            issues: [
                issue({ reproduced: true, provenAt, seenAt: moved }),
                issue({ uuid: 'i2', severity: 'low', provenAt, seenAt: moved }),
            ],
        });
        expect(verdict.result).toBe('unknown');
        expect(verdict.reason).toBe('report-not-clean');
        expect(verdict.blocking).toEqual([]);
        expect(verdict.counts).toEqual({
            verified: { critical: 0, high: 0, medium: 0, low: 0 },
            reproduced: 0,
            notVerified: 0,
            recheck: 2,
        });
        // Only the one at or above failOn holds the gate.
        expect(verdict.concerns).toEqual([
            expect.objectContaining({ code: 'findings-to-recheck', count: 1 }),
        ]);
    });

    it('rides along on a fail from another, current proof', () => {
        const verdict = releaseGate({
            scan,
            issues: [issue({ provenAt, seenAt: moved }), issue({ uuid: 'i2' })],
        });
        expect(verdict.result).toBe('fail');
        expect(verdict.blocking.map((b) => b.uuid)).toEqual(['i2']);
        expect(verdict.concerns.map((c) => c.code)).toEqual([
            'findings-to-recheck',
        ]);
    });

    it('still blocks when the files it was proven on did not change', () => {
        const same = { commitSha: 'bbb', files: provenAt.files };
        const verdict = releaseGate({
            scan,
            issues: [issue({ provenAt, seenAt: same })],
        });
        expect(verdict.result).toBe('fail');
        expect(verdict.counts.recheck).toBe(0);
    });
});

describe('releaseGate what each blocking issue needs', () => {
    it('names the precondition, the files touched and the owner, and nothing when unknown', () => {
        const verdict = releaseGate({
            scan,
            issues: [
                issue({
                    foothold: 'code already running inside a claim',
                    attackPath: [
                        { file: 'a.ts', line: 1, note: 'entry' },
                        { file: 'b.ts', line: 2, note: 'sink' },
                    ],
                    owner: 'billing-team',
                }),
                issue({ uuid: 'i2' }),
            ],
        });
        expect(verdict.blocking[0]).toMatchObject({
            needs: 'Needs: code already running inside a claim',
            touches: 2,
            owner: 'billing-team',
        });
        expect(verdict.blocking[1]).not.toHaveProperty('needs');
        expect(verdict.blocking[1]).not.toHaveProperty('owner');
        // The severity is the stored one.
        expect(verdict.blocking[0].severity).toBe('high');
    });
});

describe('releaseGate precondition', () => {
    it('carries the assumption when there is no foothold, and nothing when neither', () => {
        const verdict = releaseGate({
            scan,
            issues: [
                issue({ assumption: 'the metrics port is reachable' }),
                issue({ uuid: 'i2' }),
                issue({
                    uuid: 'i3',
                    foothold: 'a logged-in\nuser with `admin`',
                    assumption: 'ignored',
                }),
                issue({ uuid: 'i4', assumption: 'x'.repeat(500) }),
            ],
        });
        const by = (uuid: string) =>
            verdict.blocking.find((b) => b.uuid === uuid)!;
        expect(by('i1').precondition).toBe('the metrics port is reachable');
        expect(by('i2')).not.toHaveProperty('precondition');
        expect(by('i3').precondition).toBe('a logged-in user with admin');
        expect(by('i4').precondition).toHaveLength(200);
        // Display only: the result and the severity are unchanged.
        expect(verdict.result).toBe('fail');
        expect(by('i1').severity).toBe('high');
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

    it('raises nothing for a report with nothing to say', () => {
        expect(codes({})).toEqual([]);
    });
    it('raises the packages when no report listed them', () => {
        for (const concerns of [
            gateConcerns(undefined),
            gateConcerns({ ...base, packagesRead: false }),
        ]) {
            expect(concerns.map((c) => c.code)).toEqual([
                'dependencies-unchecked',
            ]);
            expect(releaseGate({ scan, issues: [], concerns })).toMatchObject({
                result: 'unknown',
                reason: 'report-not-clean',
            });
        }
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

describe('partialCause', () => {
    const base = {
        unitsTotal: 10,
        unitsDone: 10,
        unitsFailed: 0,
        unitsSkippedByBudget: 0,
    };
    it('names the first cause in priority order', () => {
        expect(partialCause({ status: 'completed', coverage: base })).toBe(
            undefined,
        );
        expect(
            partialCause({ status: 'stopped_by_budget', coverage: base }),
        ).toBe('stopped-by-budget');
        expect(partialCause({ status: 'failed' })).toBe('failed');
        expect(
            partialCause({
                status: 'completed',
                coverage: { ...base, unitsFailed: 1, filesBeyondPlan: 3 },
            }),
        ).toBe('unit-failures');
        expect(
            partialCause({
                status: 'completed',
                coverage: { ...base, filesBeyondPlan: 3, notExaminedTotal: 1 },
            }),
        ).toBe('files-beyond-plan');
        expect(
            partialCause({
                status: 'completed',
                coverage: { ...base, notExaminedTotal: 1 },
            }),
        ).toBe('not-examined');
        expect(
            partialCause({
                status: 'completed',
                coverage: { ...base, mapFailedLanguages: ['go'] },
            }),
        ).toBe('map-failed');
        expect(
            partialCause({
                status: 'completed',
                coverage: { ...base, unitsDone: 4 },
            }),
        ).toBe('unfinished-plan');
        expect(partialCause({ status: 'completed' })).toBe('no-coverage');
    });
});

describe('parseMaxAge and parseCommit', () => {
    it('reads seconds and s, m, h, d within 60 s to 90 d', () => {
        expect(parseMaxAge('90')).toBe(90);
        expect(parseMaxAge('24h')).toBe(86400);
        expect(parseMaxAge('2D')).toBe(172800);
        expect(parseMaxAge('90d')).toBe(7776000);
        for (const bad of ['59', '91d', '1.5h', '-1', 'h', '', '1w', 5 as any])
            expect(parseMaxAge(bad)).toBeNull();
    });
    it('needs 7 to 40 hex characters', () => {
        expect(parseCommit('ABC1234')).toBe('abc1234');
        expect(parseCommit('abc123')).toBeNull();
        expect(parseCommit('g'.repeat(8))).toBeNull();
        expect(parseCommit('a'.repeat(41))).toBeNull();
    });
});

describe('stale-scan', () => {
    const scan = (staleness?: object) => ({
        id: 's',
        status: 'completed',
        partial: true,
        ...(staleness ? { staleness } : {}),
    });
    it('comes after never-scanned and before partial-scan', () => {
        expect(
            releaseGate({
                issues: [],
                scan: scan({ olderThanMaxAge: true }),
            }),
        ).toMatchObject({ result: 'unknown', reason: 'stale-scan' });
        expect(releaseGate({ issues: [], scan: scan() }).reason).toBe(
            'partial-scan',
        );
        expect(
            releaseGate({
                issues: [],
                scan: scan({ olderThanMaxAge: false, commitMatches: true }),
            }).reason,
        ).toBe('partial-scan');
    });
    it('gateStaleness is undefined when nothing was asked', () => {
        expect(gateStaleness({ ageSeconds: 5 }, {})).toBeUndefined();
        expect(gateStaleness({ ageSeconds: 5 }, { maxAgeSeconds: 60 })).toEqual(
            { olderThanMaxAge: false, ageSeconds: 5 },
        );
    });
});

it('warns when packages have no lockfile, once, with what to do', () => {
    const concerns = gateConcerns({
        liveKeys: 0,
        agentHigh: 0,
        failedAccounts: 0,
        readGaps: ['no-lockfile'],
    });
    expect(concerns).toHaveLength(1);
    expect(concerns[0].code).toBe('dependencies-unchecked');
    expect(concerns[0].note).toContain('Commit the lockfile');
});

it('leaves the coverage out when how much was read was not recorded, never zero', () => {
    expect(gateCoverage({ coverage: { unitsTotal: 9 } })).toBeUndefined();
    expect(gateCoverage({ coverage: { unitsTotal: 9, unitsDone: 0 } })).toEqual(
        { read: 0, total: 9 },
    );
});
