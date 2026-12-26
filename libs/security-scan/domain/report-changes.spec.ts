import {
    areaComparable,
    areaGap,
    CHANGE_AREA_TEXT,
    reportChanges,
    reportCounts,
    type CountedReport,
} from './report-changes';

const repo = { id: '1', host: 'github.com' };
const report = (over: {
    source?: Partial<NonNullable<CountedReport['sources']>[number]>;
    accounts?: CountedReport['accounts'];
    catalog?: boolean;
}): CountedReport => ({
    catalog: over.catalog ?? false,
    sources: [
        {
            repository: repo,
            partial: false,
            secretRisks: [],
            packages: [],
            containerRisks: [],
            sensitiveFiles: [],
            advisoriesChecked: true,
            ...over.source,
        },
    ],
    accounts: over.accounts ?? [],
});
const high = (n: number) => Array(n).fill({ severity: 'high' });
const account = (
    status: string,
    findings: { severity: string }[],
    total = findings.length,
) => [{ connectionId: 'c1', name: 'prod', status, total, findings }];
const compare = (a: CountedReport, b: CountedReport, analyses?: string[]) =>
    reportChanges(
        reportCounts(a, repo, analyses),
        reportCounts(b, repo, analyses),
    );

it('lists only the counts that moved, before and now', () => {
    expect(
        compare(
            report({
                source: { secretRisks: [...high(1), { severity: 'medium' }] },
                accounts: account('read', [{ severity: 'low' }]),
            }),
            report({
                source: {
                    secretRisks: high(3),
                    packages: [{ advisories: ['GHSA-1'] }, { advisories: [] }],
                },
                accounts: account('read', [
                    { severity: 'critical' },
                    { severity: 'high' },
                    { severity: 'low' },
                ]),
            }),
        ),
    ).toEqual({
        changes: [
            { area: 'secrets', before: 2, now: 3, unit: 'places' },
            {
                area: 'vulnerable-packages',
                before: 0,
                now: 1,
                unit: 'packages',
            },
            {
                area: 'cloud',
                account: 'prod',
                before: 0,
                now: 2,
                unit: 'findings',
            },
        ],
        notComparable: [],
        unchanged: 3,
    });
});

it('never compares a count with one from a scan that did not read the area in full', () => {
    // The first complete account read is not "2 new", and an account the
    // cloud refused is not "all fixed".
    expect(
        compare(
            report({ accounts: account('failed', []) }),
            report({ accounts: account('read', high(2)) }),
        ),
    ).toEqual({
        changes: [],
        notComparable: [
            {
                area: 'cloud',
                account: 'prod',
                reason: 'earlier-unread',
                detail: 'did not read the account in full',
            },
        ],
        unchanged: 5,
    });
    expect(
        compare(
            report({
                source: {
                    advisoriesChecked: true,
                    packages: [{ advisories: ['A'] }],
                },
            }),
            report({
                source: {
                    advisoriesChecked: undefined,
                    packages: [{ advisories: [] }],
                },
            }),
        ).notComparable,
    ).toEqual([expect.objectContaining({ area: 'vulnerable-packages' })]);
    expect(
        compare(
            report({ source: { containerRisks: [1, 2] } }),
            report({ source: { partial: true, containerRisks: [] } }),
        ).notComparable,
    ).toContainEqual(expect.objectContaining({ area: 'container-risks' }));
    expect(
        compare(
            report({ source: { secretRisks: high(2) } }),
            report({ source: { secretRisks: high(30), secretsMore: true } }),
        ).notComparable,
    ).toContainEqual(expect.objectContaining({ area: 'secrets' }));
});

it('treats a capped account list that is all severe as a floor, not a count', () => {
    expect(
        compare(
            report({ accounts: account('read', high(1)) }),
            report({ accounts: account('read', high(50), 80) }),
        ),
    ).toEqual({
        changes: [],
        notComparable: [
            {
                area: 'cloud',
                account: 'prod',
                reason: 'now-unread',
                detail: 'found more cloud findings than it lists',
            },
        ],
        unchanged: 5,
    });
});

it('compares only what both scans chose to read', () => {
    // Supply only: the container, agent and cloud counts were never asked for.
    expect(
        compare(
            report({
                source: { containerRisks: [1] },
                accounts: account('read', []),
            }),
            report({
                source: { containerRisks: [1, 2, 3] },
                accounts: account('read', high(4)),
            }),
            ['supply'],
        ),
    ).toEqual({ changes: [], notComparable: [], unchanged: 2 });
    // An area the earlier scan did not cover has nothing to compare with.
    expect(
        reportChanges(
            reportCounts(report({}), repo, ['infrastructure']),
            reportCounts(
                report({ source: { packages: [{ advisories: ['A'] }] } }),
                repo,
                ['supply', 'infrastructure'],
            ),
        ).changes,
    ).toEqual([]);
});

it('says agents were not selected, not older, after a scan without Infrastructure', () => {
    const out = reportChanges(
        reportCounts(report({ source: { agentsScanner: undefined } }), repo, [
            'supply',
            'cloud',
        ]),
        reportCounts(report({ source: { agentsScanner: 3 } }), repo, [
            'infrastructure',
            'cloud',
        ]),
        { scanId: 'abcd1234ef', at: '2026-12-19T00:00:00.000Z' },
    );
    expect(out.notComparable.find((n) => n.area === 'agents')?.reason).toBe(
        'not-selected',
    );
});

it('words every area for a developer', () => {
    expect(Object.keys(CHANGE_AREA_TEXT)).toEqual([
        'secrets',
        'agents',
        'vulnerable-packages',
        'container-risks',
        'sensitive-files',
        'cloud',
    ]);
});

it('does not count secrets when the credential search stopped early', () => {
    const counts = reportCounts(
        report({ source: { secretsUnread: true } }),
        repo,
    );
    expect(counts.find((c) => c.id === 'secrets')?.count).toBeUndefined();
});

it('counts credential places of every severity, not only the high ones', () => {
    const medium = (n: number) => Array(n).fill({ severity: 'medium' });
    expect(
        compare(
            report({ source: { secretRisks: medium(3) } }),
            report({ source: { secretRisks: medium(5) } }),
        ).changes,
    ).toEqual([{ area: 'secrets', before: 3, now: 5, unit: 'places' }]);
});

it('never compares secrets when the search was cut or did not finish', () => {
    for (const cut of [{ secretsMore: true }, { secretsUnread: true }]) {
        const out = compare(
            report({ source: { secretRisks: high(2) } }),
            report({ source: { secretRisks: [], ...cut } }),
        );
        expect(out.changes).toEqual([]);
        expect(out.notComparable).toContainEqual(
            expect.objectContaining({ area: 'secrets' }),
        );
    }
});

it('counts high agent risks, and not when the agent read was cut', () => {
    expect(
        compare(
            report({ source: { agentRisks: [{ severity: 'low' }] } }),
            report({ source: { agentRisks: high(2) } }),
        ).changes,
    ).toEqual([{ area: 'agents', before: 0, now: 2, unit: 'agent risk rows' }]);
    expect(
        compare(
            report({ source: { agentRisks: high(2) } }),
            report({ source: { agentsIncomplete: true } }),
        ).notComparable,
    ).toContainEqual(expect.objectContaining({ area: 'agents' }));
});

it('does not compare agent risk rows found by an older version of the agent checks', () => {
    const baseline = { scanId: 'abcd1234ef', at: '2026-12-19T00:00:00.000Z' };
    const out = reportChanges(
        reportCounts(
            report({ source: { agentRisks: high(12), agentsScanner: 2 } }),
            repo,
        ),
        reportCounts(
            report({ source: { agentRisks: high(15), agentsScanner: 3 } }),
            repo,
        ),
        baseline,
    );
    expect(out.changes.map((c) => c.area)).not.toContain('agents');
    expect(out.notComparable).toContainEqual({
        area: 'agents',
        against: baseline,
        reason: 'earlier-unread',
        detail: 'used an older version of the agent checks',
    });
    // A scan stored before the version was recorded is the first version.
    expect(
        compare(
            report({ source: { agentRisks: high(1) } }),
            report({ source: { agentRisks: high(2), agentsScanner: 3 } }),
        ).changes.map((c) => c.area),
    ).not.toContain('agents');
    // Same checks on both sides: compared.
    expect(
        compare(
            report({ source: { agentRisks: high(1), agentsScanner: 3 } }),
            report({ source: { agentRisks: high(2), agentsScanner: 3 } }),
        ).changes.map((c) => c.area),
    ).toContain('agents');
});

it('says whether both reports read an area in full', () => {
    const ok = report({ source: { secretRisks: high(1) } });
    const cut = report({ source: { secretsMore: true } });
    expect(areaComparable(ok, ok, repo, {}, 'secrets')).toBe(true);
    expect(areaComparable(ok, cut, repo, {}, 'secrets')).toBe(false);
    expect(areaComparable(cut, ok, repo, {}, 'secrets')).toBe(false);
    expect(areaComparable(ok, ok, repo, {}, 'cloud:none')).toBe(false);
});

it('counts a row folded across doc languages as every place', () => {
    const count = (r: CountedReport) =>
        reportCounts(r, repo, ['supply']).find((c) => c.id === 'secrets')
            ?.count;
    const folded = report({
        source: {
            secretRisks: [{ severity: 'high', alsoIn: ['a', 'b', 'c', 'd'] }],
        },
    });
    expect(count(folded)).toBe(5);
    expect(count(folded)).toBe(
        count(report({ source: { secretRisks: high(5) } })),
    );
});

it('counts container risks when only the package list was cut', () => {
    const cut = report({
        source: {
            partial: true,
            partialCauses: { packages: true },
            containerRisks: [1, 2, 3],
            packages: [{ advisories: [] }],
        },
    });
    const counts = reportCounts(cut, repo);
    expect(counts.find((c) => c.id === 'container-risks')?.count).toBe(3);
    expect(
        counts.find((c) => c.id === 'vulnerable-packages')?.count,
    ).toBeUndefined();
});

it('keeps an older scan as it was: one partial flag blanks both counts', () => {
    const old = report({
        source: {
            partial: true,
            containerRisks: [1],
            packages: [{ advisories: [] }],
        },
    });
    const counts = reportCounts(old, repo);
    expect(
        counts.find((c) => c.id === 'container-risks')?.count,
    ).toBeUndefined();
    expect(
        counts.find((c) => c.id === 'vulnerable-packages')?.count,
    ).toBeUndefined();
});

it('does not count container risks when a container file was not read', () => {
    const counts = reportCounts(
        report({
            source: {
                partial: true,
                partialCauses: { containers: true },
                containerRisks: [1],
            },
        }),
        repo,
    );
    expect(
        counts.find((c) => c.id === 'container-risks')?.count,
    ).toBeUndefined();
});

describe('the cause of an area that was not compared', () => {
    const baseline = { scanId: 'abcd1234ef', at: '2026-12-19T00:00:00.000Z' };
    const gapOf = (a: CountedReport, id: string) => areaGap(a, repo, id);

    it('names the earlier scan and its cause when it did not finish the credential search', () => {
        const out = reportChanges(
            reportCounts(report({ source: { secretsUnread: true } }), repo),
            reportCounts(report({ source: { secretRisks: high(1) } }), repo),
            baseline,
        );
        expect(out.notComparable).toContainEqual({
            area: 'secrets',
            against: baseline,
            reason: 'earlier-unread',
            detail: 'did not finish the credential search',
        });
    });

    it('does not say "found more places" when no scan found more places', () => {
        const out = reportChanges(
            reportCounts(report({ source: { secretsUnread: true } }), repo),
            reportCounts(report({ source: { secretRisks: high(1) } }), repo),
            baseline,
        );
        expect(
            out.notComparable.find((n) => n.area === 'secrets')?.detail,
        ).not.toMatch(/more/);
    });

    it('says which scan read less when this one did', () => {
        const out = reportChanges(
            reportCounts(report({}), repo),
            reportCounts(report({ source: { agentsIncomplete: true } }), repo),
            baseline,
        );
        expect(out.notComparable).toContainEqual({
            area: 'agents',
            against: baseline,
            reason: 'now-unread',
            detail: 'did not read every agent file',
        });
    });

    it('says an area one scan did not choose to analyse was not selected', () => {
        const out = reportChanges(
            reportCounts(report({}), repo, ['supply']),
            reportCounts(report({}), repo, ['supply', 'infrastructure']),
            baseline,
        );
        expect(out.notComparable).toContainEqual(
            expect.objectContaining({
                area: 'container-risks',
                reason: 'not-selected',
                against: baseline,
            }),
        );
    });

    it('mirrors the conditions that blank each count', () => {
        expect(
            gapOf(report({ source: { secretsMore: true } }), 'secrets'),
        ).toBe('found more credential places than it lists');
        expect(gapOf(report({ source: { agentsMore: true } }), 'agents')).toBe(
            'did not read every agent file',
        );
        expect(
            gapOf(
                report({
                    source: {
                        partial: true,
                        partialCauses: { packages: true },
                    },
                }),
                'vulnerable-packages',
            ),
        ).toBe('did not read every lockfile');
        expect(
            gapOf(
                report({
                    source: {
                        partial: true,
                        partialCauses: { containers: true },
                    },
                }),
                'container-risks',
            ),
        ).toBe('did not read every file');
        expect(
            gapOf(report({ accounts: account('failed', []) }), 'cloud:c1'),
        ).toBe('did not read the account in full');
        expect(gapOf(report({}), 'secrets')).toBeUndefined();
    });
});

describe('sensitive-files count', () => {
    const files = (n: number) =>
        Array.from({ length: n }, (_, i) => ({
            path: `a${i}.tfstate`,
            kind: 'Terraform state',
        }));
    const sens = (source: object) =>
        compare(report({ source: { sensitiveFiles: [] } }), report({ source }));
    it('compares across scans', () => {
        expect(sens({ sensitiveFiles: files(2) }).changes).toEqual([
            { area: 'sensitive-files', before: 0, now: 2, unit: 'files' },
        ]);
    });
    it('is not comparable when the list is cut or a scan did not list names', () => {
        const cut = sens({
            sensitiveFiles: files(2),
            sensitiveFilesMore: true,
        });
        expect(cut.changes).toEqual([]);
        expect(cut.notComparable.map((n) => n.area)).toContain(
            'sensitive-files',
        );
        const old = compare(
            report({ source: { sensitiveFiles: undefined } }),
            report({ source: { sensitiveFiles: files(1) } }),
        );
        expect(old.changes).toEqual([]);
        expect(old.notComparable.map((n) => n.area)).toContain(
            'sensitive-files',
        );
    });
});
