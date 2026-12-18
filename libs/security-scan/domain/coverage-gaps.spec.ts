import { MAX_NOT_EXAMINED, notExaminedAreas } from './coverage-gaps';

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
