import {
    heuristicUnits,
    isNonProductionPath,
    rankCandidates,
} from './scan-units';
import { loadGoldenSurface } from './surface/testing/golden-surface';
import {
    buildForecast,
    COST_SPREAD,
    filesWithin,
    codeReadSentence,
    coverageSummaryLines,
    forecastBasisText,
    forecastFromLast,
    forecastOneLine,
    forecastLines,
    hitBearingCost,
    LensCostLedger,
    actualCostLines,
    lastScanCostHistory,
    lastScanCostPerLens,
    lensRunsOf,
    MIN_LENSES_FOR_MEAN,
    refineForecast,
    shouldRefine,
    usdRangeText,
} from './plan-forecast';

/** The Kodus repository at e980fa5d: the plan of a real USD 3 scan, 2,028 files. */
function golden(without: ReadonlySet<string> = new Set()) {
    const { surface, sourceFiles } = loadGoldenSurface();
    const units = heuristicUnits(
        rankCandidates(surface, Infinity, sourceFiles),
        2028,
    );
    const hitBearingFiles = new Set(
        Object.entries(surface.files)
            .filter(
                ([file, s]) =>
                    s.entryPoints + s.authChecks + s.sinks > 0 &&
                    !isNonProductionPath(file) &&
                    !without.has(file),
            )
            .map(([file]) => file),
    );
    return { units, hitBearingFiles };
}

const REAL_RANGE = { low: 0.0465, high: 0.064 };

describe('buildForecast on the golden plan', () => {
    // Measured on this repository before the resource_exhaustion sinks: 521
    // files with a hit and 1,327 lens runs. The sinks put 16 more files on the
    // map (1 lens run each) and add the lens to 6 more runs of mapped files.
    it('counts the files with a hit and their lens runs: 521 before the resource_exhaustion sinks put 16 more on the map', () => {
        const { newlyMappedBySinks } = loadGoldenSurface();
        const { units, hitBearingFiles } = golden(newlyMappedBySinks);
        const f = buildForecast({
            units,
            hitBearingFiles,
            passes: 1,
            basis: 'none',
        });
        expect(f.plan).toBe(2028);
        expect(f.hitBearing).toBe(521);
        expect(f.hitBearingLensRuns).toBe(1327 + 6);
    });

    it('counts the files the new sinks put on the map as hit-bearing too', () => {
        const { units, hitBearingFiles } = golden();
        const f = buildForecast({
            units,
            hitBearingFiles,
            passes: 1,
            basis: 'none',
        });
        expect(f.hitBearing).toBe(521 + 16);
        expect(f.hitBearingLensRuns).toBe(1349);
        expect(f.lensRuns).toBeGreaterThan(f.hitBearingLensRuns);
    });

    it('says USD 3 at 0.0465-0.064 per lens reaches 8 to 12 files', () => {
        const { units, hitBearingFiles } = golden();
        const f = {
            ...buildForecast({
                units,
                hitBearingFiles,
                passes: 1,
                usdPerLensRun: 0.05,
                basis: 'last_scan',
            }),
            usdPerLensRun: REAL_RANGE,
        };
        expect(filesWithin(f, 3)).toEqual({ low: 8, high: 12 });
    });

    it('prices the hit-bearing files as a range of dollars', () => {
        const { units, hitBearingFiles } = golden();
        const f = {
            ...buildForecast({
                units,
                hitBearingFiles,
                passes: 1,
                usdPerLensRun: 0.05,
                basis: 'last_scan',
            }),
            usdPerLensRun: REAL_RANGE,
        };
        const cost = hitBearingCost(f)!;
        expect(cost.low).toBeCloseTo(1349 * 0.0465, 5);
        expect(cost.high).toBeCloseTo(1349 * 0.064, 5);
        // 1,327 runs, before the new sinks, were USD 60-85.
        expect(usdRangeText(cost)).toBe('USD 60-90');
    });

    it('gives counts only, and no dollar figure, without a cost basis', () => {
        const { units, hitBearingFiles } = golden();
        const f = buildForecast({
            units,
            hitBearingFiles,
            passes: 1,
            basis: 'none',
        });
        expect(f.usdPerLensRun).toBeUndefined();
        expect(filesWithin(f, 3)).toBeUndefined();
        expect(hitBearingCost(f)).toBeUndefined();
        const text = forecastLines(f, 3).join(' ');
        expect(text).not.toMatch(/USD/);
        expect(text).toContain('2,028 files');
    });

    it('a basis with no price falls back to none', () => {
        const f = buildForecast({
            units: [{ file: 'a.ts', classes: ['authz'] }],
            hitBearingFiles: new Set(),
            passes: 1,
            usdPerLensRun: 0,
            basis: 'default',
        });
        expect(f.basis).toBe('none');
        expect(f.usdPerLensRun).toBeUndefined();
    });

    it('a file with no hit still holds its default lenses in the totals', () => {
        const { units, hitBearingFiles } = golden();
        const f = buildForecast({
            units,
            hitBearingFiles,
            passes: 1,
            basis: 'none',
        });
        const tail = units.filter((u) => u.file.startsWith('tail/'));
        expect(tail.length).toBeGreaterThan(1000);
        expect(tail.every((u) => u.classes.length === 7)).toBe(true);
        expect(f.lensRuns).toBe(
            units.reduce((sum, u) => sum + u.classes.length, 0),
        );
    });
});

describe('refineForecast and filesWithin', () => {
    const base = () => {
        const { units, hitBearingFiles } = golden();
        return buildForecast({
            units,
            hitBearingFiles,
            passes: 1,
            usdPerLensRun: 0.02,
            basis: 'default',
        });
    };

    it('keeps the basis before 8 lenses and replaces it with the running mean after', () => {
        const f = base();
        expect(refineForecast(f, 0.05, MIN_LENSES_FOR_MEAN - 1)).toBe(f);
        const refined = refineForecast(f, 0.0479, MIN_LENSES_FOR_MEAN);
        expect(refined.basis).toBe('running_mean');
        expect(refined.refinedAfter).toBe(8);
        // The rest of the spend (map, checks) is added back to the lens mean.
        expect(refined.usdPerLensRun!.low).toBeCloseTo(
            (0.0479 / 0.93) * COST_SPREAD.low,
            6,
        );
        expect(forecastLines(refined, 3).join(' ')).toContain(
            'first 8 checks of this scan',
        );
    });

    it('never reports more files than the plan holds', () => {
        const f = base();
        const fits = filesWithin(f, 1_000_000)!;
        expect(fits.high).toBe(f.plan);
        expect(fits.low).toBe(f.plan);
    });

    it('does not reach a file whose lenses do not all fit', () => {
        const f = buildForecast({
            units: [
                { file: 'a.ts', classes: [1, 2, 3] },
                { file: 'b.ts', classes: [1, 2, 3] },
            ],
            hitBearingFiles: new Set(),
            passes: 1,
            usdPerLensRun: 1,
            basis: 'last_scan',
        });
        // 5 lens runs at the cheap end of 0.9 USD: one file of 3, not 1.67.
        expect(filesWithin(f, 5)).toEqual({ low: 1, high: 1 });
    });

    it('takes the last scan as the basis once it ran enough lenses', () => {
        const f = { ...base(), actual: { lensRuns: 55, usd: 2.84 } };
        const next = forecastFromLast(f);
        expect(next.basis).toBe('last_scan');
        expect(next.usdPerLensRun!.low).toBeCloseTo((2.84 / 55) * 0.9, 6);
        const few = { ...base(), actual: { lensRuns: 3, usd: 1 } };
        expect(forecastFromLast(few)).toBe(few);
    });
});

describe('forecast copy', () => {
    it('shows every dollar figure as a range, with its basis, and never promises the end', () => {
        const { units, hitBearingFiles } = golden();
        const f = {
            ...buildForecast({
                units,
                hitBearingFiles,
                passes: 1,
                usdPerLensRun: 0.05,
                basis: 'last_scan' as const,
            }),
            usdPerLensRun: REAL_RANGE,
        };
        const text = forecastLines(f, 3);
        expect(text).toMatchInlineSnapshot(`
            [
              "USD 3 reads about 8-12 of 2,028 files.",
              "The 537 files with a route, check or risky call need about USD 60-90. The rest have no such hit and are read last.",
              "Based on the last scan of this repository.",
            ]
        `);
        const joined = text.join(' ');
        // The only dollar figures are the limit the person typed and ranges.
        const money = joined.match(/USD [\d.]+(?:-[\d.]+)?/g)!;
        expect(money.filter((m) => !m.includes('-'))).toEqual(['USD 3']);
        expect(joined).not.toMatch(/reaches the end|run it again/i);
    });

    it('rounds a range outward, so two ends never read as one figure', () => {
        expect(usdRangeText({ low: 61.7, high: 84.9 })).toBe('USD 60-85');
        expect(usdRangeText({ low: 2.51, high: 2.52 })).toBe('USD 2.5-3');
    });
});

describe('LensCostLedger', () => {
    it('refuses nothing before it has 8 lenses to judge by', () => {
        const ledger = new LensCostLedger();
        for (let i = 0; i < 7; i++) ledger.record(1);
        expect(ledger.ready).toBe(false);
        expect(ledger.admits(0.0001, 0)).toBe(true);
    });

    it('refuses a lens when what is left is under the 80th percentile of the costs so far', () => {
        const ledger = new LensCostLedger();
        [1, 1, 1, 1, 1, 1, 1, 2, 2, 5].forEach((c) => ledger.record(c));
        expect(ledger.p80).toBe(2);
        expect(ledger.admits(2, 0)).toBe(true);
        expect(ledger.admits(1.9, 0)).toBe(false);
    });

    it('counts the lenses in flight as spending the mean each', () => {
        const ledger = new LensCostLedger();
        for (let i = 0; i < 8; i++) ledger.record(1);
        expect(ledger.admits(3, 2)).toBe(true);
        expect(ledger.admits(2.9, 2)).toBe(false);
    });

    it('admits without a cap to measure', () => {
        const ledger = new LensCostLedger();
        for (let i = 0; i < 8; i++) ledger.record(1);
        expect(ledger.admits(undefined, 5)).toBe(true);
    });

    it('ignores a cost that is not a positive number', () => {
        const ledger = new LensCostLedger();
        [0, -1, Number.NaN, Infinity].forEach((c) => ledger.record(c));
        expect(ledger.count).toBe(0);
    });
});

describe('lensRunsOf', () => {
    it('counts a finished unit by its classes and a halfway one by what it ran', () => {
        const units = [
            { id: 'a', classes: ['x', 'y', 'z'] },
            { id: 'b', classes: ['x', 'y'] },
            { id: 'c', classes: ['x', 'y'] },
            { id: 'd', classes: ['x'] },
        ];
        expect(
            lensRunsOf(
                units,
                [
                    { unitId: 'a', state: 'done', lensesInherited: ['x'] },
                    { unitId: 'b', state: 'skipped_budget', lensesRun: ['x'] },
                    { unitId: 'c', state: 'failed' },
                    { unitId: 'd', state: 'pending' },
                    { unitId: 'gone', state: 'done' },
                ],
                1,
            ),
        ).toBe(2 + 1 + 2 + 0);
    });
});

describe('lastScanCostPerLens', () => {
    const scan = (
        modelName: string,
        lensRuns: number,
        usd: number,
    ): { modelName: string; forecast: any } => ({
        modelName,
        forecast: { actual: { lensRuns, usd } },
    });

    it('takes the median of the latest scans on the same model that ran enough lenses', () => {
        expect(
            lastScanCostPerLens(
                [
                    scan('m', 55, 2.75),
                    scan('other', 50, 50),
                    scan('m', 3, 9),
                    scan('m', 100, 8),
                    scan('m', 10, 0.2),
                    scan('m', 10, 99),
                ],
                'm',
            ),
        ).toBeCloseTo(0.05, 6);
    });

    it('is undefined when no scan can say', () => {
        expect(lastScanCostPerLens([], 'm')).toBeUndefined();
        expect(
            lastScanCostPerLens([scan('m', 2, 1), { modelName: 'm' }], 'm'),
        ).toBeUndefined();
        expect(lastScanCostPerLens([scan('x', 50, 5)], 'm')).toBeUndefined();
    });
});

describe('coverageSummaryLines', () => {
    it.each([
        [4, 1, 'Code: 4 of 5 files read in full, 1 more read in part.'],
        [4, 0, 'Code: 4 of 5 files read in full, 1 not read.'],
        [5, 0, 'Code: 5 of 5 files read in full.'],
    ])(
        'names only what happened: %i in full, %i in part',
        (done, part, line) => {
            expect(
                codeReadSentence({
                    unitsTotal: 5,
                    unitsDone: done,
                    unitsPartly: part,
                }),
            ).toBe(line);
        },
    );

    const forecast = {
        plan: 2028,
        hitBearing: 537,
        lensRuns: 12_000,
        hitBearingLensRuns: 1349,
        lensCounts: '6'.repeat(2028),
        usdPerLensRun: REAL_RANGE,
        basis: 'last_scan' as const,
    };

    it('says how many files were read and not examined, where the next run starts and what fell past the plan', () => {
        expect(
            coverageSummaryLines(
                {
                    unitsTotal: 2028,
                    unitsDone: 6,
                    filesBeyondPlan: 3896,
                    forecast,
                },
                3,
                'stopped_by_budget',
            ),
        ).toEqual([
            'Code: 6 of 2,028 files read in full. A next run that is not a full scan carries on with the files not yet read if the branch has not moved.',
            '3,896 more files fall past the plan limit and are not planned.',
            'Forecast at this limit: about 7-10 files. Read in full: 6.',
        ]);
    });

    it('does not say where the next run starts for a scan with failed areas: they run again wherever they sit', () => {
        for (const status of ['completed', 'failed', undefined]) {
            expect(
                coverageSummaryLines(
                    { unitsTotal: 10, unitsDone: 8 },
                    3,
                    status,
                ),
            ).toEqual(['Code: 8 of 10 files read in full.']);
        }
    });

    it('is empty when the plan was read in full and nothing fell past it', () => {
        expect(
            coverageSummaryLines({ unitsTotal: 5, unitsDone: 5 }, 3),
        ).toEqual([]);
        expect(coverageSummaryLines({ unitsTotal: 0, unitsDone: 0 })).toEqual(
            [],
        );
    });

    it('still names the files past the plan of a plan read in full', () => {
        expect(
            coverageSummaryLines({
                unitsTotal: 5,
                unitsDone: 5,
                filesBeyondPlan: 1,
            }),
        ).toEqual([
            '1 more file falls past the plan limit and is not planned.',
        ]);
    });

    it('never says to run it again to continue', () => {
        const text = coverageSummaryLines(
            { unitsTotal: 10, unitsDone: 4, forecast },
            3,
            'stopped_by_budget',
        ).join(' ');
        expect(text).not.toMatch(/run it again/i);
    });
});

describe('forecastOneLine', () => {
    const f = {
        plan: 2028,
        hitBearing: 537,
        lensRuns: 12_000,
        hitBearingLensRuns: 1349,
        lensCounts: '6'.repeat(2028),
        usdPerLensRun: REAL_RANGE,
        basis: 'default' as const,
    };

    it('says what the limit reaches, with its basis, on one line', () => {
        expect(forecastOneLine(f, 3)).toBe(
            'USD 3 reads about 7-10 of 2,028 files. Based on a typical scan at your model price, not on this repository.',
        );
    });

    it('without a limit says what the files with a hit need, as a range', () => {
        expect(forecastOneLine(f)).toBe(
            'The 537 files with a route, check or risky call need about USD 60-90. Based on a typical scan at your model price, not on this repository.',
        );
    });

    it('has no dollar figure without a cost basis', () => {
        expect(
            forecastOneLine(
                { ...f, usdPerLensRun: undefined, basis: 'none' },
                3,
            ),
        ).not.toMatch(/USD/);
    });
});

describe('forecast recalibration (a scan that spent 0.0763 per lens run against 0.042-0.058)', () => {
    const base = () =>
        buildForecast({
            units: [{ file: 'a.ts', classes: [1, 2, 3, 4] }],
            hitBearingFiles: new Set(),
            passes: 1,
            usdPerLensRun: 0.02,
            basis: 'default',
        });

    it('is made again at 16 and 24 lens runs, not only at 8', () => {
        expect([7, 8, 12, 16, 24].map((n) => shouldRefine(n))).toEqual([
            false,
            true,
            false,
            true,
            true,
        ]);
        expect(refineForecast(base(), 0.0434, 16).refinedAfter).toBe(16);
        expect(refineForecast(base(), 0.0434, 24).refinedAfter).toBe(24);
    });

    it('takes the higher of the running mean and the last scans, and the dearest lens as the high end', () => {
        // Running mean 0.0467 all in (0.0434 lens only); last scans' median 0.0763.
        const refined = refineForecast(
            base(),
            0.0434,
            8,
            { median: 0.0763, max: 0.0763 },
            0.0434,
        );
        expect(refined.usdPerLensRun!.low).toBeCloseTo(0.0763 * 0.9, 6);
        expect(refined.usdPerLensRun!.high).toBeCloseTo(0.0763 * 1.25, 6);
        expect(refined.refinedWithLastScans).toBe(true);
        // The scan-4 actual lands inside the range.
        expect(0.0763).toBeGreaterThanOrEqual(refined.usdPerLensRun!.low);
        expect(0.0763).toBeLessThanOrEqual(refined.usdPerLensRun!.high);
        expect(forecastBasisText(refined)).toBe(
            'Updated from the first 8 checks of this scan, and the last scans of this model.',
        );
        // A dear lens in this scan widens the high end past the spread.
        const wide = refineForecast(base(), 0.0434, 8, { median: 0.0763 }, 0.2);
        expect(wide.usdPerLensRun!.high).toBeCloseTo(0.2 / 0.93, 6);
    });

    it('keeps the running mean when no earlier scan of the model says', () => {
        const refined = refineForecast(base(), 0.0434, 8);
        expect(refined.usdPerLensRun!.low).toBeCloseTo(
            (0.0434 / 0.93) * 0.9,
            6,
        );
        expect(refined.refinedWithLastScans).toBeUndefined();
        expect(forecastBasisText(refined)).toBe(
            'Updated from the first 8 checks of this scan.',
        );
    });

    it('gives the median and the largest cost of the last scans of the model', () => {
        const scan = (model: string, usd: number, runs: number) => ({
            modelName: model,
            forecast: { ...base(), actual: { lensRuns: runs, usd } },
        });
        expect(
            lastScanCostHistory(
                [scan('m', 4, 40), scan('m', 8, 40), scan('x', 99, 40)],
                'm',
            ),
        ).toEqual({ median: 0.1, max: 0.2 });
        expect(lastScanCostHistory([], 'm')).toEqual({});
    });

    it('tells the actual after the scan, and says when it was above the forecast', () => {
        const forecast = {
            ...base(),
            usdPerLensRun: { low: 0.042, high: 0.058 },
            actual: { lensRuns: 36, usd: 2.7463 },
        };
        expect(actualCostLines(forecast)).toEqual([
            'Cost: 0.0763 USD per check (36 checks, 2.75 USD). Forecast: 0.0420 to 0.0580.',
            'This was above the forecast; the forecast for the next run uses it.',
        ]);
        expect(
            actualCostLines({
                ...forecast,
                usdPerLensRun: { low: 0.07, high: 0.09 },
            }),
        ).toHaveLength(1);
        expect(actualCostLines(undefined)).toEqual([]);
        // On a scan that did not read its plan the lines follow the summary.
        const lines = coverageSummaryLines({
            unitsTotal: 2028,
            unitsDone: 4,
            forecast,
        });
        expect(lines).toContain(
            'Cost: 0.0763 USD per check (36 checks, 2.75 USD). Forecast: 0.0420 to 0.0580.',
        );
        // The next scan starts from what this one spent.
        expect(forecastFromLast(forecast).usdPerLensRun!.low).toBeCloseTo(
            0.0763 * 0.9,
            4,
        );
    });
});

describe('checks an investigator concludes together', () => {
    it('shares the cost of the run among them, and asks for room for all', () => {
        const ledger = new LensCostLedger();
        ledger.record(0.4, 8);
        expect(ledger.count).toBe(8);
        expect(ledger.mean).toBeCloseTo(0.05);
        expect(ledger.admits(0.2, 0, 4)).toBe(true);
        expect(ledger.admits(0.2, 0, 5)).toBe(false);
    });

    it('refines the forecast when a run passes a multiple without landing on it', () => {
        expect(shouldRefine(11, 6)).toBe(true);
        expect(shouldRefine(15, 11)).toBe(false);
    });

    it('does not price a scan from scans that read the other way', () => {
        const scan = (usd: number, investigated?: true) => ({
            modelName: 'm',
            forecast: {
                actual: {
                    lensRuns: 10,
                    usd,
                    ...(investigated && { investigated }),
                },
            } as any,
        });
        const scans = [scan(1), scan(0.4, true)];
        expect(lastScanCostHistory(scans, 'm', true).median).toBeCloseTo(0.04);
        expect(lastScanCostHistory(scans, 'm', false).median).toBeCloseTo(0.1);
    });
});
