import {
    checksOf,
    classCoverage,
    MAX_NOT_EXAMINED,
    notExaminedAreas,
    unitsPartlyRead,
} from './coverage-gaps';
import { coverageSummaryLines } from './plan-forecast';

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

describe('reconciling files, checks and types (a scan that stopped halfway)', () => {
    // Shaped like a real stopped scan: 4 files read in full, other files
    // stopped after some of their types, the rest never reached.
    const CLASSES = ['authz', 'injection', 'ssrf', 'misconfiguration', 'llm'];
    const units = Array.from({ length: 30 }, (_, i) =>
        unit(`u${i}`, 100 - i, CLASSES),
    );
    const progress = [
        ...units.slice(0, 4).map((u) => ({
            unitId: u.id,
            state: 'done',
            findings: 0,
        })),
        // 9 files stopped halfway: 16 finished checks between them.
        ...units.slice(4, 13).map((u, i) => ({
            unitId: u.id,
            state: i < 7 ? 'skipped_budget' : 'failed',
            findings: 0,
            lensesExamined: CLASSES.slice(0, i < 7 ? 2 : 1),
        })),
        // A file stopped before any check finished is not read in part.
        { unitId: 'u13', state: 'skipped_budget', findings: 0 },
    ] as any;

    it('counts the checks done as the sum of the per-type reads', () => {
        const byClass = classCoverage(units, progress);
        const checks = checksOf(byClass);
        expect(checks.checksDone).toBe(4 * 5 + 7 * 2 + 2 * 1);
        expect(checks.checksPlanned).toBe(30 * 5);
        expect(byClass.reduce((s, c) => s + c.read, 0)).toBe(checks.checksDone);
    });

    it('counts the files not done with a finished check as read in part', () => {
        expect(unitsPartlyRead(units, progress)).toBe(9);
    });

    it('says in one block files in full, in part, not read, and checks', () => {
        const checks = checksOf(classCoverage(units, progress));
        const lines = coverageSummaryLines({
            unitsTotal: 30,
            unitsDone: 4,
            unitsPartly: unitsPartlyRead(units, progress),
            ...checks,
        });
        expect(lines[0]).toBe(
            'Code: 4 of 30 files read in full, 9 more read in part, 17 not read.',
        );
        expect(lines[1]).toBe(
            'Checks: 36 of 150 done (one check is one file for one type of vulnerability).',
        );
    });

    it('omits the read-in-part clause for a scan stored without the count', () => {
        const lines = coverageSummaryLines({ unitsTotal: 30, unitsDone: 4 });
        expect(lines).toEqual(['Code: 4 of 30 files read in full.']);
    });
});
