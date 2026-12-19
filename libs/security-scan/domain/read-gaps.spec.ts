import { READ_GAP_TEXT, readGaps } from './read-gaps';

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
    expect(READ_GAP_TEXT.advisories).toMatch(/OSV\.dev did not answer/);
});
