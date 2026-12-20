import {
    areaComparable,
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
            { area: 'secrets', before: 2, now: 3 },
            { area: 'vulnerable-packages', before: 0, now: 1 },
            { area: 'cloud', account: 'prod', before: 0, now: 2 },
        ],
        notComparable: [],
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
        notComparable: [{ area: 'cloud', account: 'prod' }],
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
    ).toEqual([{ area: 'vulnerable-packages' }]);
    expect(
        compare(
            report({ source: { containerRisks: [1, 2] } }),
            report({ source: { partial: true, containerRisks: [] } }),
        ).notComparable,
    ).toContainEqual({ area: 'container-risks' });
    expect(
        compare(
            report({ source: { secretRisks: high(2) } }),
            report({ source: { secretRisks: high(30), secretsMore: true } }),
        ).notComparable,
    ).toContainEqual({ area: 'secrets' });
});

it('treats a capped account list that is all severe as a floor, not a count', () => {
    expect(
        compare(
            report({ accounts: account('read', high(1)) }),
            report({ accounts: account('read', high(50), 80) }),
        ),
    ).toEqual({
        changes: [],
        notComparable: [{ area: 'cloud', account: 'prod' }],
    });
});

it('compares only what both scans chose to read', () => {
    // Supply only: the container and cloud counts were never asked for.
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
    ).toEqual({ changes: [], notComparable: [] });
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

it('words every area for a developer', () => {
    expect(Object.keys(CHANGE_AREA_TEXT)).toEqual([
        'secrets',
        'agents',
        'vulnerable-packages',
        'container-risks',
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
    ).toEqual([{ area: 'secrets', before: 3, now: 5 }]);
});

it('never compares secrets when the search was cut or did not finish', () => {
    for (const cut of [{ secretsMore: true }, { secretsUnread: true }]) {
        const out = compare(
            report({ source: { secretRisks: high(2) } }),
            report({ source: { secretRisks: [], ...cut } }),
        );
        expect(out.changes).toEqual([]);
        expect(out.notComparable).toContainEqual({ area: 'secrets' });
    }
});

it('counts high agent risks, and not when the agent read was cut', () => {
    expect(
        compare(
            report({ source: { agentRisks: [{ severity: 'low' }] } }),
            report({ source: { agentRisks: high(2) } }),
        ).changes,
    ).toEqual([{ area: 'agents', before: 0, now: 2 }]);
    expect(
        compare(
            report({ source: { agentRisks: high(2) } }),
            report({ source: { agentsIncomplete: true } }),
        ).notComparable,
    ).toContainEqual({ area: 'agents' });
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
