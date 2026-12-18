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
    ).toEqual(['cloud', 'advisories']);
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
