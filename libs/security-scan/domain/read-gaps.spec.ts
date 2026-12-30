import {
    accountState,
    areaReadLine,
    cloudAreaState,
    codeCoverageText,
    coverageHeadline,
    codeReadGap,
    READ_GAP_AREAS,
    READ_GAP_TEXT,
    agentGapText,
    readGaps,
} from './read-gaps';

const source = (packages: number, partial = false) =>
    ({ packages: Array(packages).fill({}), partial }) as any;

it('says what the report could not read, so no list shows it as clean', () => {
    expect(
        readGaps({ partial: false, catalog: true, sources: [source(3)] }),
    ).toEqual([]);
    expect(
        readGaps({
            partial: false,
            catalog: false,
            sources: [source(3)],
            accounts: [{ status: 'read' }, { status: 'failed' }],
        }),
    ).toEqual(['cloud', 'alerts-off']);
    expect(
        readGaps({ partial: false, catalog: true, sources: [source(0, true)] }),
    ).toEqual(['files']);
    // No packages: there was nothing to look up.
    expect(
        readGaps({ partial: false, catalog: false, sources: [source(0)] }),
    ).toEqual([]);
    expect(Object.keys(READ_GAP_TEXT)).toEqual([
        'cloud',
        'advisories',
        'alerts-off',
        'packages',
        'no-lockfile',
        'containers',
        'files',
        'agents',
        'secrets',
        'code',
    ]);
});
it('counts an account opened but read in part as a gap', () => {
    const cut = {
        status: 'read',
        coverage: { buckets: { read: 3, total: 9 } },
    };
    const whole = {
        status: 'read',
        coverage: { buckets: { read: 9, total: 9 } },
    };
    const gaps = (account: typeof cut) =>
        readGaps({
            partial: false,
            catalog: true,
            sources: [],
            accounts: [account],
        });
    expect(gaps(cut)).toEqual(['cloud']);
    expect(gaps(whole)).toEqual([]);
    expect(cloudAreaState([cut])).toBe('Partly checked');
    expect(cloudAreaState([whole])).toBeUndefined();
});

it('counts packages looked up on OSV during the scan as checked', () => {
    expect(
        readGaps({
            partial: false,
            catalog: false,
            sources: [
                { packages: [1], partial: false, advisoriesChecked: true },
            ],
        }),
    ).toEqual([]);
});

it('tells the check being off apart from OSV not answering, since the fix differs', () => {
    const unchecked = { packages: [1], partial: false };
    expect(
        readGaps({ partial: false, catalog: false, sources: [unchecked] }),
    ).toEqual(['alerts-off']);
    expect(READ_GAP_TEXT['alerts-off']).toMatch(/Check now/);
    expect(
        readGaps({
            partial: false,
            catalog: false,
            sources: [unchecked, { ...unchecked, advisoriesFailed: true }],
        }),
    ).toEqual(['advisories']);
    expect(READ_GAP_TEXT.advisories).toMatch(/lookup did not answer/);
});

it('says when the secret search found more places than the report lists', () => {
    expect(
        readGaps({
            partial: false,
            catalog: true,
            sources: [{ packages: [], partial: false, secretsMore: true }],
        }),
    ).toEqual(['secrets']);
    expect(READ_GAP_AREAS.secrets).toEqual(['infrastructure']);
});

it('places every gap on at least one overview area', () => {
    for (const gap of Object.keys(READ_GAP_TEXT))
        expect(
            READ_GAP_AREAS[gap as keyof typeof READ_GAP_AREAS]?.length,
        ).toBeGreaterThan(0);
});

it('names agent files that were cut, and only then', () => {
    const base = { partial: false, catalog: true };
    const src = (extra: object) => ({ ...source(0), ...extra });
    expect(
        readGaps({ ...base, sources: [src({ agentsIncomplete: true })] }),
    ).toEqual(['agents']);
    expect(
        readGaps({
            ...base,
            sources: [
                src({ agentCoverage: { skills: { found: 5, read: 4 } } }),
            ],
        }),
    ).toEqual(['agents']);
    expect(
        readGaps({
            ...base,
            sources: [
                src({ agentCoverage: { skills: { found: 4, read: 4 } } }),
            ],
        }),
    ).toEqual([]);
    expect(READ_GAP_AREAS.agents).toEqual(['infrastructure']);
    expect(READ_GAP_TEXT.agents).toContain('agent files were not read');
});

it.each([
    [{ secretsMore: true }, 'secrets'],
    [{ secretsUnread: true }, 'secrets'],
    [{ agentsIncomplete: true }, 'agents'],
    [{ agentsMore: true }, 'agents'],
    [{ advisoriesFailed: true, advisoriesChecked: false }, 'advisories'],
    [{ partial: true }, 'files'],
])('every not-fully-read source flag maps to a gap: %j', (flag, gap) => {
    expect(
        readGaps({
            partial: false,
            catalog: false,
            sources: [{ ...source(1), ...flag }],
        }),
    ).toContain(gap);
});

describe('codeReadGap', () => {
    const full = { unitsTotal: 10, unitsDone: 10 };
    it('is false for a fully read plan and when nothing is known', () => {
        expect(codeReadGap(full)).toBe(false);
        expect(codeReadGap(undefined)).toBe(false);
    });
    it.each([
        [{ ...full, filesBeyondPlan: 1 }],
        [{ ...full, unitsSkippedByBudget: 1 }],
        [{ ...full, unitsFailed: 1 }],
        [{ ...full, notExaminedTotal: 2 }],
        [{ ...full, mapFailedLanguages: ['go'] }],
        [{ unitsTotal: 10, unitsDone: 4 }],
    ])('is true when any part of the code was not read', (coverage) => {
        expect(codeReadGap(coverage)).toBe(true);
    });
});

describe('codeCoverageText', () => {
    it('counts a file outside the plan as not read, and says why', () => {
        expect(
            codeCoverageText('completed', {
                unitsTotal: 6,
                unitsDone: 6,
                filesBeyondPlan: 1,
            }),
        ).toBe("6 of 7 files read. 1 was not in this scan's plan.");
    });
    it('names a language whose files could not be searched', () => {
        expect(
            codeCoverageText('completed', {
                unitsTotal: 6,
                unitsDone: 6,
                mapFailedLanguages: ['python'],
            }),
        ).toBe(
            '6 of 6 files read. The search for python files failed, so some may be missing.',
        );
    });

    const stopped = {
        unitsTotal: 2028,
        unitsDone: 6,
        unitsSkippedByBudget: 3,
        filesBeyondPlan: 3896,
    };
    it('leads with how much was read, then why it stopped', () => {
        expect(codeCoverageText('stopped_by_budget', stopped)).toBe(
            '6 of 5,924 files read. The scan stopped at the spending limit.',
        );
        expect(
            codeCoverageText('failed', { ...stopped, filesBeyondPlan: 1 }),
        ).toBe('6 of 2,029 files read. The scan failed.');
    });
    it('says files read in full with both numbers and the noun', () => {
        expect(
            codeCoverageText('stopped_by_budget', {
                unitsTotal: 100,
                unitsDone: 0,
            }),
        ).toBe('0 of 100 files read. The scan stopped at the spending limit.');
        expect(
            codeCoverageText('completed', {
                unitsTotal: 10000,
                unitsDone: 1,
                unitsSkippedByBudget: 1,
            }),
        ).toBe('1 of 10,000 files read.');
        expect(
            codeCoverageText('completed', {
                unitsTotal: 3,
                unitsDone: 2,
                unitsFailed: 1,
            }),
        ).toBe('2 of 3 files read.');
    });
    it('is empty when nothing is missing or coverage is unknown', () => {
        expect(
            codeCoverageText('completed', { unitsTotal: 1, unitsDone: 1 }),
        ).toBe('');
        expect(codeCoverageText('failed', undefined)).toBe('');
    });
});

it('raises no secrets gap when the sweep flagged neither more nor unread', () => {
    expect(
        readGaps({
            partial: false,
            catalog: true,
            sources: [{ packages: [], partial: false }],
        }),
    ).not.toContain('secrets');
});

describe('codeCoverageText with files read in part', () => {
    it('adds the files read in part and the files not read', () => {
        expect(
            codeCoverageText('stopped_by_budget', {
                unitsTotal: 2028,
                unitsDone: 4,
                unitsPartly: 5,
                unitsSkippedByBudget: 3,
            }),
        ).toBe(
            '4 of 2,028 files read in full, 5 more in part. The scan stopped at the spending limit.',
        );
        expect(
            coverageHeadline({
                coverage: { unitsTotal: 2028, unitsDone: 4, unitsPartly: 5 },
            }),
        ).toBe('4 of 2,028 files read in full, 5 more in part');
    });
});

describe('coverageHeadline', () => {
    it('says 4 of 2,027 files read, never clean, when the plan left files out', () => {
        expect(
            coverageHeadline({
                coverage: {
                    unitsDone: 4,
                    unitsTotal: 2027,
                    filesBeyondPlan: 3896,
                },
            }),
        ).toBe('4 of 5,923 files read');
    });
    it('names the file left out when every planned file was read', () => {
        expect(
            coverageHeadline({
                coverage: {
                    unitsDone: 6,
                    unitsTotal: 6,
                    unitsPartly: 0,
                    filesBeyondPlan: 1,
                },
            }),
        ).toBe('6 of 7 files read');
    });
    it('says nothing when all of it was read or nothing is known', () => {
        expect(
            coverageHeadline({ coverage: { unitsDone: 9, unitsTotal: 9 } }),
        ).toBeUndefined();
        expect(coverageHeadline({})).toBeUndefined();
        expect(
            coverageHeadline({ coverage: { filesBeyondPlan: 3 } }),
        ).toBeUndefined();
    });
});

describe('one state per cloud account', () => {
    it('never calls a failed sign-in partly read', () => {
        expect(accountState({ status: 'failed' })).toBe('failed');
        expect(accountState({ status: 'partial', signIn: 'expired' })).toBe(
            'failed',
        );
        expect(accountState({ status: 'partial', cause: 'trust-denied' })).toBe(
            'failed',
        );
        expect(accountState({ status: 'partial' })).toBe('partial');
        expect(accountState({ status: 'read' })).toBe('read');
    });
    it('names the area: all failed is Not checked, some is Partly checked with the count', () => {
        const ok = { status: 'read' };
        const bad = { status: 'failed' };
        expect(cloudAreaState([bad])).toBe('Not checked');
        expect(cloudAreaState([bad, bad])).toBe('Not checked');
        expect(cloudAreaState([ok, bad])).toBe(
            'Partly checked: 1 of 2 accounts not read',
        );
        expect(cloudAreaState([ok, { status: 'partial' }])).toBeUndefined();
        expect(cloudAreaState(undefined)).toBeUndefined();
    });
});

describe('areaReadLine', () => {
    it('says read and clean only with nothing missing and nothing found', () => {
        expect(
            areaReadLine({
                unit: 'Terraform files',
                read: 312,
                issues: 0,
                gap: false,
            }),
        ).toBe('Read 312 Terraform files: no issues');
        expect(
            areaReadLine({
                unit: 'Terraform files',
                read: 312,
                issues: 2,
                gap: false,
            }),
        ).toBe('Read 312 Terraform files.');
        expect(
            areaReadLine({
                unit: 'Terraform files',
                read: 312,
                issues: 0,
                gap: true,
            }),
        ).toBeUndefined();
    });
    it('says what was not read when part of the area was', () => {
        expect(
            areaReadLine({
                unit: 'Terraform files',
                read: 280,
                total: 312,
                issues: 2,
                gap: true,
            }),
        ).toBe('Read 280 of 312 Terraform files: 2 issues. 32 not read.');
    });
});

describe('the cause of a partial read', () => {
    const base = { partial: false, catalog: true };
    const caused = (partialCauses: object) =>
        ({ packages: [], partial: true, partialCauses }) as any;
    it('puts a cut package list on the supply area only', () => {
        expect(
            readGaps({ ...base, sources: [caused({ packages: true })] }),
        ).toEqual(['packages']);
        expect(READ_GAP_AREAS.packages).toEqual(['supply']);
    });
    it('puts an unread container or Terraform file on infrastructure only', () => {
        expect(
            readGaps({ ...base, sources: [caused({ containers: true })] }),
        ).toEqual(['containers']);
        expect(
            readGaps({ ...base, sources: [caused({ terraform: true })] }),
        ).toEqual(['containers']);
        expect(READ_GAP_AREAS.containers).toEqual(['infrastructure']);
    });
    it('keeps the old gap for a scan that cannot say why, and for an unlisted cause', () => {
        expect(readGaps({ ...base, sources: [source(0, true)] })).toEqual([
            'files',
        ]);
        expect(
            readGaps({ ...base, sources: [caused({ other: true })] }),
        ).toEqual(['files']);
    });
});

it('names the files not read after the count', () => {
    expect(
        areaReadLine({
            unit: 'Dockerfiles and compose files',
            read: 33,
            total: 34,
            issues: 2,
            gap: true,
            unreadPaths: ['deploy/broken.yml'],
        }),
    ).toBe(
        'Read 33 of 34 Dockerfiles and compose files: 2 issues. 1 not read: deploy/broken.yml.',
    );
});

describe('agentGapText', () => {
    it('names the class that was cut and how many of its files were read', () => {
        expect(
            agentGapText({
                sources: [
                    {
                        agentUnread: [{}],
                        agentCoverage: {
                            instructions: { found: 189, read: 160 },
                            workflows: { found: 5, read: 5 },
                        },
                    },
                ],
            }),
        ).toBe(
            'some AI agent files were not read: instruction files 160 of 189',
        );
    });
    it('keeps the general text on a scan without the unread list', () => {
        expect(
            agentGapText({
                sources: [
                    {
                        agentCoverage: { instructions: { found: 9, read: 2 } },
                    },
                ],
            }),
        ).toBe(READ_GAP_TEXT.agents);
    });
});

it('never calls packages checked when no lockfile lists them', () => {
    const gaps = (packages: object[]) =>
        readGaps({
            partial: false,
            catalog: false,
            sources: [
                {
                    packages,
                    partial: false,
                    advisoriesChecked: true,
                    manifestsWithoutLock: ['package.json'],
                },
            ],
        });
    expect(gaps([])).toEqual(['no-lockfile']);
    // Only the actions of a workflow were listed: still none of its packages.
    expect(gaps([{ ecosystem: 'GitHub Actions' }])).toEqual(['no-lockfile']);
    expect(gaps([{}])).toEqual(['packages']);
    expect(READ_GAP_AREAS['no-lockfile']).toEqual(['supply']);
});

it('counts an agent class named like an Object method', () => {
    expect(
        agentGapText({
            sources: [
                {
                    agentUnread: [{}],
                    agentCoverage: {
                        constructor: { found: 3, read: 1 },
                    } as any,
                },
            ],
        }),
    ).toContain('constructor 1 of 3');
});

it('says the cloud, never the files, when only a bucket could not be read', () => {
    const report = {
        partial: true,
        catalog: false,
        sources: [{ packages: [], partial: false }],
        accounts: [{ status: 'read' as const }],
        buckets: [{ status: 'match' }, { status: 'unknown' }],
    };
    expect(readGaps(report)).toEqual(['cloud']);
    expect(readGaps({ ...report, buckets: [] })).toEqual(['files']);
});
