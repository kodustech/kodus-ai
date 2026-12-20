import {
    classCoverage,
    MAX_NOT_EXAMINED,
    notExaminedAreas,
} from './coverage-gaps';

const unit = (id: string, priority: number, classes: string[]) =>
    ({
        id,
        file: `src/${id}.ts`,
        relatedFiles: [],
        language: 'ts',
        classes,
        priority,
        reasons: [],
    }) as any;

describe('notExaminedAreas', () => {
    it('lists the checks a failed or unreached area did not finish, failed first', () => {
        const { areas, total } = notExaminedAreas(
            [
                unit('a', 1, ['authz', 'injection']),
                unit('b', 9, ['ssrf']),
                unit('c', 5, ['authz']),
            ],
            [
                {
                    unitId: 'a',
                    state: 'failed',
                    findings: 0,
                    examinedByClass: [
                        {
                            vulnerabilityClass: 'authz',
                            filePaths: ['src/a.ts'],
                        },
                    ],
                },
                { unitId: 'b', state: 'skipped_budget', findings: 0 },
                { unitId: 'c', state: 'done', findings: 0 },
            ] as any,
        );

        expect(total).toBe(2);
        expect(areas).toEqual([
            { file: 'src/a.ts', classes: ['injection'], state: 'failed' },
            { file: 'src/b.ts', classes: ['ssrf'], state: 'not_reached' },
        ]);
    });

    it('says how many findings a unit stopped at the limit kept, and omits none', () => {
        const { areas } = notExaminedAreas(
            [
                unit('a', 3, ['resource_exhaustion']),
                unit('b', 2, ['ssrf']),
                unit('c', 1, ['authz']),
            ],
            [
                { unitId: 'a', state: 'skipped_budget', findings: 1 },
                { unitId: 'b', state: 'skipped_budget', findings: 0 },
                { unitId: 'c', state: 'failed', findings: 2 },
            ] as any,
        );
        const by = Object.fromEntries(areas.map((a) => [a.file, a]));
        expect(by['src/a.ts'].findings).toBe(1);
        expect('findings' in by['src/b.ts']).toBe(false);
        expect('findings' in by['src/c.ts']).toBe(false);
    });

    it('does not list classes an unreached area already read or inherited', () => {
        const { total } = notExaminedAreas([unit('a', 1, ['authz', 'ssrf'])], [
            {
                unitId: 'a',
                state: 'skipped_budget',
                findings: 0,
                lensesExamined: ['authz'],
                lensesInherited: ['ssrf'],
            },
        ] as any);
        expect(total).toBe(0);
    });

    it('names at most the cap and counts every area', () => {
        const units = Array.from({ length: MAX_NOT_EXAMINED + 5 }, (_, i) =>
            unit(`u${i}`, i, ['authz']),
        );
        const { areas, total } = notExaminedAreas(
            units,
            units.map((u) => ({
                unitId: u.id,
                state: 'failed',
                findings: 0,
            })) as any,
        );
        expect(areas).toHaveLength(MAX_NOT_EXAMINED);
        expect(total).toBe(MAX_NOT_EXAMINED + 5);
    });
});

describe('classCoverage', () => {
    it('says per class whether the scan read every area that called for it, some, or none', () => {
        const coverage = classCoverage(
            [
                unit('a', 1, ['authz', 'injection']),
                unit('b', 2, ['authz']),
                unit('c', 3, ['ssrf']),
                unit('d', 4, ['injection']),
            ],
            [
                { unitId: 'a', state: 'done', findings: 0 },
                // authz read before it failed; injection not.
                {
                    unitId: 'b',
                    state: 'failed',
                    findings: 0,
                    lensesExamined: [],
                },
                { unitId: 'c', state: 'skipped_budget', findings: 0 },
                {
                    unitId: 'd',
                    state: 'failed',
                    findings: 0,
                    examinedByClass: [
                        {
                            vulnerabilityClass: 'injection',
                            filePaths: ['src/d.ts'],
                        },
                    ],
                },
            ] as any,
        );
        expect(coverage).toEqual([
            {
                vulnerabilityClass: 'ssrf',
                state: 'not_read',
                read: 0,
                total: 1,
            },
            { vulnerabilityClass: 'authz', state: 'partly', read: 1, total: 2 },
            {
                vulnerabilityClass: 'injection',
                state: 'read',
                read: 2,
                total: 2,
            },
        ]);
    });

    it('leaves out classes no area called for: the plan never asked, which is not "not read"', () => {
        expect(
            classCoverage([unit('a', 1, ['authz'])], [
                { unitId: 'a', state: 'done', findings: 0 },
            ] as any).map((c) => c.vulnerabilityClass),
        ).toEqual(['authz']);
    });
});
