import {
    codeCoverageText,
    codeReadGap,
    READ_GAP_AREAS,
    READ_GAP_TEXT,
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
        'files',
        'agents',
        'secrets',
        'code',
    ]);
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

it('tells Dependency alerts off apart from OSV not answering, since the fix differs', () => {
    const unchecked = { packages: [1], partial: false };
    expect(
        readGaps({ partial: false, catalog: false, sources: [unchecked] }),
    ).toEqual(['alerts-off']);
    expect(READ_GAP_TEXT['alerts-off']).toMatch(/turn on Dependency alerts/);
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
    const stopped = {
        unitsTotal: 2028,
        unitsDone: 6,
        unitsSkippedByBudget: 3,
        filesBeyondPlan: 3896,
    };
    it('leads with how much was read, then why it stopped', () => {
        expect(codeCoverageText('stopped_by_budget', stopped)).toBe(
            'Code: 6 of 2,028 files read (0.3 percent). The scan stopped at the spending limit. 3,896 files past the plan were never planned.',
        );
        expect(
            codeCoverageText('failed', { ...stopped, filesBeyondPlan: 1 }),
        ).toBe(
            'Code: 6 of 2,028 files read (0.3 percent). The scan failed. 1 file past the plan was never planned.',
        );
    });
    it('rounds by size and never shows a small share as 0', () => {
        expect(
            codeCoverageText('stopped_by_budget', {
                unitsTotal: 100,
                unitsDone: 0,
            }),
        ).toContain('(0 percent)');
        expect(
            codeCoverageText('completed', {
                unitsTotal: 10000,
                unitsDone: 1,
                unitsSkippedByBudget: 1,
            }),
        ).toBe('Code: 1 of 10,000 files read (under 0.1 percent).');
        expect(
            codeCoverageText('completed', {
                unitsTotal: 3,
                unitsDone: 2,
                unitsFailed: 1,
            }),
        ).toContain('(67 percent)');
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
