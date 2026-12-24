/**
 * What a scan's spending limit buys, in files read, before the money is spent.
 *
 * Pure and import-free on purpose: the engine builds the forecast from the
 * plan it just made, the dialog and the banner on the web read it with the
 * same rules (the file is copied into the web image).
 *
 * The forecast speaks in coverage, never in a promise: it is always a range
 * with the basis it rests on, and it says how many files the limit reaches,
 * not what "the end" costs. It is measured on one repository and one model
 * (n=1), and the cost of one lens run is derived from token shares and call
 * counts, not from per-call billing: that is why it is a range and why it is
 * recalibrated once the scan has run a few lenses.
 */

/** USD of one lens run, as a range. */
export interface LensCostRange {
    low: number;
    high: number;
}

/**
 * Where the cost of a lens run comes from: the last scan of this repository,
 * a typical scan priced at the model's rates, the running mean of this scan
 * (after its first lenses), or nothing (the model has no known price).
 */
export type ForecastBasis = 'last_scan' | 'default' | 'running_mean' | 'none';

export interface PlanForecast {
    /** Files in the plan. */
    plan: number;
    /**
     * Files with a route, a check or a risky call (an entry point, an auth
     * check or a sink the pattern map saw), tooling left out.
     */
    hitBearing: number;
    /** Lens runs of the whole plan, and of the hit-bearing files alone. */
    lensRuns: number;
    hitBearingLensRuns: number;
    /**
     * Lens runs of each file, one digit per file in plan order (a file never
     * has more than 9): what `filesWithin` walks to say how many files a
     * limit reaches.
     */
    lensCounts: string;
    /** USD of one lens run, all in (verification and the rest included). */
    usdPerLensRun?: LensCostRange;
    basis: ForecastBasis;
    /** Lenses the running mean was taken over, when basis is running_mean. */
    refinedAfter?: number;
    /** The refined cost also rests on the last scans of this model. */
    refinedWithLastScans?: true;
    /**
     * Written when the scan ends: what it did, to set against the forecast.
     * Only what this scan ran and spent: a scan that carries a plan on does
     * not count the lenses the earlier one finished.
     */
    actual?: {
        lensRuns: number;
        usd: number;
        /** One investigator read each area: a check costs less than alone. */
        investigated?: true;
    };
    /** Lens runs a carried-on plan arrived with already run (not this scan's). */
    inheritedLensRuns?: number;
}

/**
 * The spread around one measured cost per lens run: the two real runs the
 * range was measured on were 0.0465 and 0.064 USD, about -10 percent and
 * +25 percent of their mean.
 */
export const COST_SPREAD = { low: 0.9, high: 1.25 } as const;

/**
 * Of the spend of a scan, the share that is lens runs; the rest is the map,
 * the independent check, the recovery calls and the root-cause comparison.
 * Measured on a real scan: 94 percent of its tokens.
 */
export const LENS_SHARE_OF_SPEND = 0.93;

/** Lenses a scan runs before its own running mean replaces the basis. */
export const MIN_LENSES_FOR_MEAN = 8;

/**
 * One lens run of a typical scan, all in: measured on a real scan of 55 lens
 * runs (53.4M input tokens, 91 percent of them cache reads, 1.39M output).
 * Priced at the model's own rates it is the default basis.
 */
export const TYPICAL_LENS_RUN_USAGE = {
    inputTokens: 971_000,
    cacheReadTokens: 884_000,
    outputTokens: 25_000,
} as const;

export function costRange(usdPerLensRun: number): LensCostRange {
    return {
        low: usdPerLensRun * COST_SPREAD.low,
        high: usdPerLensRun * COST_SPREAD.high,
    };
}

export function buildForecast(input: {
    /** The plan, in the order it runs. */
    units: ReadonlyArray<{ file: string; classes: readonly unknown[] }>;
    /** Files the pattern map found a route, a check or a risky call in. */
    hitBearingFiles: ReadonlySet<string>;
    /** Lens runs per class of a file (the engine's LENS_PASSES). */
    passes: number;
    /** USD of one lens run, all in; none when the model has no price. */
    usdPerLensRun?: number;
    basis: Exclude<ForecastBasis, 'running_mean'>;
}): PlanForecast {
    let lensRuns = 0;
    let hitBearing = 0;
    let hitBearingLensRuns = 0;
    let lensCounts = '';
    for (const unit of input.units) {
        const runs = unit.classes.length * input.passes;
        lensRuns += runs;
        lensCounts += String(Math.min(9, runs));
        if (input.hitBearingFiles.has(unit.file)) {
            hitBearing++;
            hitBearingLensRuns += runs;
        }
    }
    const priced =
        input.basis !== 'none' &&
        input.usdPerLensRun !== undefined &&
        input.usdPerLensRun > 0;
    return {
        plan: input.units.length,
        hitBearing,
        lensRuns,
        hitBearingLensRuns,
        lensCounts,
        ...(priced ? { usdPerLensRun: costRange(input.usdPerLensRun!) } : {}),
        basis: priced ? input.basis : 'none',
    };
}

/**
 * What the last scans of a model spent per lens run, all in: the median is
 * the basis and the largest is a floor for the high end of the range.
 */
export interface LensCostHistory {
    median?: number;
    max?: number;
}

/**
 * The forecast with this scan's own cost of a lens run. `lensOnlyMean` is
 * what the lenses cost alone: the rest of the spend is added back. Early
 * lenses are cheaper than later ones, so the basis is the higher of this
 * scan's mean and the median of the last scans of the model; the high end
 * is the larger of the spread and the dearest lens seen (`lensOnlyMax`, or
 * the dearest of the last scans). Never reports more files than the plan
 * holds (see filesWithin). Applied again every MIN_LENSES_FOR_MEAN lenses.
 */
export function refineForecast(
    forecast: PlanForecast,
    lensOnlyMean: number,
    lenses: number,
    history?: LensCostHistory,
    lensOnlyMax?: number,
): PlanForecast {
    if (!(lensOnlyMean > 0) || lenses < MIN_LENSES_FOR_MEAN) return forecast;
    const running = lensOnlyMean / LENS_SHARE_OF_SPEND;
    const last = history?.median && history.median > 0 ? history.median : 0;
    const basis = Math.max(running, last);
    const range = costRange(basis);
    const dearest = Math.max(
        lensOnlyMax && lensOnlyMax > 0 ? lensOnlyMax / LENS_SHARE_OF_SPEND : 0,
        history?.max && history.max > 0 ? history.max : 0,
    );
    return {
        ...forecast,
        usdPerLensRun: { low: range.low, high: Math.max(range.high, dearest) },
        basis: 'running_mean',
        refinedAfter: lenses,
        ...(last > 0 ? { refinedWithLastScans: true as const } : {}),
    };
}

/** Whether the lens count is one at which the forecast is made again. */
export function shouldRefine(lenses: number, before = lenses - 1): boolean {
    // An investigator adds several checks at once: passing a multiple counts.
    const rounds = (n: number) => Math.floor(n / MIN_LENSES_FOR_MEAN);
    return rounds(lenses) > rounds(before);
}

/**
 * How many files of the plan, from the first, a limit reaches with every one
 * of their lenses: the low end at the dear end of the cost range, the high
 * end at the cheap one. Undefined without a cost basis.
 */
export function filesWithin(
    forecast: PlanForecast,
    budgetUsd: number,
): { low: number; high: number } | undefined {
    const cost = forecast.usdPerLensRun;
    if (!cost || !(budgetUsd > 0)) return undefined;
    const fit = (usdPerRun: number) => {
        let runs = Math.floor(budgetUsd / usdPerRun);
        let files = 0;
        for (const digit of forecast.lensCounts) {
            const needs = Number(digit);
            if (needs > runs) break;
            runs -= needs;
            files++;
        }
        return Math.min(files, forecast.plan);
    };
    return { low: fit(cost.high), high: fit(cost.low) };
}

/** What the hit-bearing files need in all, as a range. */
export function hitBearingCost(
    forecast: PlanForecast,
): LensCostRange | undefined {
    const cost = forecast.usdPerLensRun;
    if (!cost || !forecast.hitBearingLensRuns) return undefined;
    return {
        low: cost.low * forecast.hitBearingLensRuns,
        high: cost.high * forecast.hitBearingLensRuns,
    };
}

/**
 * The forecast of the next scan of a repository, from the last one: its plan
 * with what that scan really spent per lens run as the cost, when it ran
 * enough lenses to say.
 */
export function forecastFromLast(last: PlanForecast): PlanForecast {
    const actual = last.actual;
    if (!actual || actual.lensRuns < MIN_LENSES_FOR_MEAN || !(actual.usd > 0)) {
        return last;
    }
    return {
        ...last,
        usdPerLensRun: costRange(actual.usd / actual.lensRuns),
        basis: 'last_scan',
        refinedAfter: undefined,
    };
}

/**
 * What the last scans of a repository spent per lens run, all in: the median
 * of up to the three latest that ran enough lenses to say, on the same model
 * (another model costs another price). Undefined when none can say.
 */
export function lastScanCostPerLens(
    scans: ReadonlyArray<{ modelName?: string; forecast?: PlanForecast }>,
    modelName?: string,
): number | undefined {
    return lastScanCostHistory(scans, modelName).median;
}

/** The median and the largest per-lens cost of the last scans of a model. */
export function lastScanCostHistory(
    scans: ReadonlyArray<{ modelName?: string; forecast?: PlanForecast }>,
    modelName?: string,
    /** Scans that read by area and scans that did not cost apart per check. */
    investigated?: boolean,
): LensCostHistory {
    const costs = scans
        .filter((scan) => !modelName || scan.modelName === modelName)
        .map((scan) => scan.forecast?.actual)
        .filter(
            (actual): actual is NonNullable<typeof actual> =>
                !!actual &&
                (investigated === undefined ||
                    !!actual.investigated === investigated) &&
                actual.lensRuns >= MIN_LENSES_FOR_MEAN &&
                actual.usd > 0,
        )
        .slice(0, 3)
        .map((actual) => actual.usd / actual.lensRuns)
        .sort((a, b) => a - b);
    if (!costs.length) return {};
    return {
        median: costs[Math.floor((costs.length - 1) / 2)],
        max: costs[costs.length - 1],
    };
}

const n = (v: number) => Math.round(v).toLocaleString('en-US');

/** A figure rounded outward to a step that reads as an estimate. */
function usdStep(v: number): number {
    return v < 1 ? 0.05 : v < 10 ? 0.5 : v < 100 ? 5 : v < 1000 ? 50 : 500;
}
const trim = (v: number) => String(Number(v.toFixed(2)));

/** "USD 60-85": always a range, rounded outward. */
export function usdRangeText(range: LensCostRange): string {
    const low = Math.floor(range.low / usdStep(range.low)) * usdStep(range.low);
    const high =
        Math.ceil(range.high / usdStep(range.high)) * usdStep(range.high);
    return `USD ${trim(low)}-${trim(high)}`;
}

const BASIS_TEXT: Record<ForecastBasis, string> = {
    last_scan: 'Based on the last scan of this repository.',
    default:
        'Based on a typical scan at your model price, not on this repository.',
    running_mean: 'Updated from the first checks of this scan.',
    none: 'The model has no known price, so there is no cost estimate.',
};

export function forecastBasisText(forecast: PlanForecast): string {
    return forecast.basis === 'running_mean' && forecast.refinedAfter
        ? `Updated from the first ${forecast.refinedAfter} checks of this scan${forecast.refinedWithLastScans ? ', and the last scans of this model' : ''}.`
        : BASIS_TEXT[forecast.basis];
}

/**
 * The forecast in words, one sentence each: what the limit reaches, what the
 * files with a hit need, and the basis. Every dollar figure is a range, and
 * none says a figure reaches the end. Without a basis only counts.
 */
export function forecastLines(
    forecast: PlanForecast,
    budgetUsd?: number,
): string[] {
    const lines: string[] = [];
    const fits = budgetUsd ? filesWithin(forecast, budgetUsd) : undefined;
    if (fits && budgetUsd) {
        const reach =
            fits.low === fits.high
                ? `about ${n(fits.low)}`
                : `about ${n(fits.low)}-${n(fits.high)}`;
        lines.push(
            `USD ${trim(budgetUsd)} reads ${reach} of ${n(forecast.plan)} files.`,
        );
    }
    const cost = hitBearingCost(forecast);
    if (forecast.hitBearing > 0) {
        lines.push(
            cost
                ? `The ${n(forecast.hitBearing)} files with a route, check or risky call need about ${usdRangeText(cost)}. The rest have no such hit and are read last.`
                : `The plan holds ${n(forecast.plan)} files; ${n(forecast.hitBearing)} have a route, check or risky call (${n(forecast.hitBearingLensRuns)} checks). The rest have no such hit and are read last.`,
        );
    } else {
        lines.push(`The plan holds ${n(forecast.plan)} files.`);
    }
    lines.push(forecastBasisText(forecast));
    return lines;
}

/**
 * The forecast on one line, for under a progress bar: what the limit reaches
 * (or, with no limit, the files with a hit) and the basis.
 */
export function forecastOneLine(
    forecast: PlanForecast,
    budgetUsd?: number,
): string {
    const lines = forecastLines(forecast, budgetUsd);
    const reach = budgetUsd && filesWithin(forecast, budgetUsd) ? lines[0] : '';
    const cost = hitBearingCost(forecast);
    const hit =
        !reach && cost && forecast.hitBearing > 0
            ? `The ${n(forecast.hitBearing)} files with a route, check or risky call need about ${usdRangeText(cost)}.`
            : '';
    return [reach || hit, forecastBasisText(forecast)]
        .filter(Boolean)
        .join(' ');
}

/**
 * The code line of a coverage: files read in full, in part and not read. A
 * scan stored before the partial count existed says only what it read in
 * full: it cannot say how many of the others were read in part.
 */
export function codeReadSentence(coverage: {
    unitsTotal: number;
    unitsDone: number;
    unitsPartly?: number;
}): string {
    const total = coverage.unitsTotal ?? 0;
    const full = Math.min(total, coverage.unitsDone ?? 0);
    if (coverage.unitsPartly === undefined) {
        return `Code: ${n(full)} of ${n(total)} files read in full.`;
    }
    const part = Math.min(total - full, coverage.unitsPartly);
    const unread = total - full - part;
    return `Code: ${[
        `${n(full)} of ${n(total)} files read in full`,
        part && `${n(part)} more read in part`,
        unread && `${n(unread)} not read`,
    ]
        .filter(Boolean)
        .join(', ')}.`;
}

/** The checks line: one check is one file for one type of vulnerability. */
export function checksSentence(coverage: {
    checksDone?: number;
    checksPlanned?: number;
}): string | undefined {
    if (coverage.checksDone === undefined || !coverage.checksPlanned)
        return undefined;
    return `Checks: ${n(coverage.checksDone)} of ${n(coverage.checksPlanned)} done (one check is one file for one type of vulnerability).`;
}

/** A per-lens price, to four decimals: 0.0763. */
const price = (v: number) => v.toFixed(4);

/**
 * What the scan spent per lens run, set against the forecast it was made
 * with. Empty when the scan ran no lens or no forecast was priced.
 */
export function actualCostLines(forecast?: PlanForecast): string[] {
    const actual = forecast?.actual;
    if (!forecast || !actual || actual.lensRuns <= 0 || !(actual.usd > 0))
        return [];
    const perRun = actual.usd / actual.lensRuns;
    const range = forecast.usdPerLensRun;
    const lines = [
        `Cost: ${price(perRun)} USD per check (${n(actual.lensRuns)} checks, ${actual.usd.toFixed(2)} USD).` +
            (range
                ? ` Forecast: ${price(range.low)} to ${price(range.high)}.`
                : ''),
    ];
    if (range && perRun > range.high) {
        lines.push(
            'This was above the forecast; the forecast for the next run uses it.',
        );
    }
    return lines;
}

/**
 * Where a scan that did not read its whole plan stands, in words, first line
 * first: how many files it read in full and in part, how many checks ran,
 * where the next incremental run picks up, the files past the plan's limit,
 * and the forecast set against what it did. Empty when the plan was read in
 * full and nothing fell past it.
 */
export function coverageSummaryLines(
    coverage: {
        unitsTotal: number;
        unitsDone: number;
        unitsPartly?: number;
        checksDone?: number;
        checksPlanned?: number;
        filesBeyondPlan?: number;
        forecast?: PlanForecast;
    },
    budgetUsd?: number,
    /**
     * The scan's status: only one the limit stopped says where the next run
     * picks up. Of a scan with failed areas, those run again wherever they
     * sit in the plan.
     */
    status?: string,
): string[] {
    const total = coverage.unitsTotal ?? 0;
    const read = Math.min(total, coverage.unitsDone ?? 0);
    const beyond = coverage.filesBeyondPlan ?? 0;
    const lines: string[] = [];
    if (total > 0 && read < total) {
        lines.push(
            codeReadSentence(coverage) +
                // A run that is not a full scan carries the plan on, on the
                // same model, while the branch has not moved (the start use
                // case and the job decide it): said as the condition it is.
                (status === 'stopped_by_budget'
                    ? ` A next run that is not a full scan carries on with the files not yet read if the branch has not moved.`
                    : ''),
        );
        const checks = checksSentence(coverage);
        if (checks) lines.push(checks);
    }
    if (beyond > 0) {
        lines.push(
            beyond === 1
                ? '1 more file falls past the plan limit and is not planned.'
                : `${n(beyond)} more files fall past the plan limit and are not planned.`,
        );
    }
    const fits =
        lines.length && coverage.forecast && budgetUsd
            ? filesWithin(coverage.forecast, budgetUsd)
            : undefined;
    if (fits) {
        lines.push(
            `Forecast at this limit: about ${fits.low === fits.high ? n(fits.low) : `${n(fits.low)}-${n(fits.high)}`} files. Read in full: ${n(read)}.`,
        );
    }
    if (lines.length) lines.push(...actualCostLines(coverage.forecast));
    return lines;
}

/**
 * Lens runs a scan made, from its plan and progress: a unit that ended ran
 * every lens it was not handed finished (its classes less the inherited
 * ones); a unit left halfway, the lenses it ran.
 */
export function lensRunsOf(
    units: ReadonlyArray<{ id: string; classes: readonly unknown[] }>,
    progress: ReadonlyArray<{
        unitId: string;
        state: string;
        lensesRun?: readonly unknown[];
        lensesInherited?: readonly unknown[];
    }>,
    passes: number,
): number {
    const byId = new Map(units.map((u) => [u.id, u]));
    let runs = 0;
    for (const p of progress) {
        const unit = byId.get(p.unitId);
        if (!unit) continue;
        runs +=
            p.state === 'done' || p.state === 'failed'
                ? Math.max(
                      0,
                      (unit.classes.length - (p.lensesInherited?.length ?? 0)) *
                          passes,
                  )
                : (p.lensesRun?.length ?? 0) * passes;
    }
    return runs;
}

/**
 * The costs of the lenses a scan has run, and the question the engine asks
 * before it starts another: does what is left cover one more, at the dear end
 * of what lenses cost so far? A lens cut at the limit paid for nothing: it is
 * read in part and runs again from the start in the carried-on scan.
 *
 * Costs are in whatever unit the scan is capped in (USD, or tokens). Before
 * MIN_LENSES_FOR_MEAN lenses there is no dear end to speak of: what a lens is
 * expected to cost stands in for it, or a low limit would start lenses at
 * once that it can only cut, and end with none read. The first is never
 * refused, an expectation is no reason to read nothing, and once one ended
 * its real cost is what counts.
 */
export class LensCostLedger {
    private readonly costs: number[] = [];

    /** `expected`: what one lens should cost, when something says. */
    constructor(private readonly expected?: number) {}

    /** `checks`: how many the run concluded; each takes its share of the cost. */
    record(cost: number, checks = 1): void {
        if (!Number.isFinite(cost) || cost <= 0) return;
        for (let i = 0; i < checks; i++) this.costs.push(cost / checks);
    }

    get count(): number {
        return this.costs.length;
    }

    get ready(): boolean {
        return this.costs.length >= MIN_LENSES_FOR_MEAN;
    }

    get mean(): number {
        return this.costs.length
            ? this.costs.reduce((a, b) => a + b, 0) / this.costs.length
            : 0;
    }

    /** The dearest lens so far. */
    get max(): number {
        return this.costs.length ? Math.max(...this.costs) : 0;
    }

    /** The cost 80 percent of the lenses so far stayed under. */
    get p80(): number {
        if (!this.costs.length) return 0;
        const sorted = [...this.costs].sort((a, b) => a - b);
        return sorted[
            Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.8) - 1)
        ];
    }

    /**
     * `headroom`: what the cap leaves beyond what was answered (undefined
     * when the scan has no cap this unit can measure). `inFlight` lenses
     * already running will each take about the mean out of it.
     */
    admits(
        headroom: number | undefined,
        inFlight: number,
        /** Checks the run about to start holds. */
        checks = 1,
        /** None has ended yet, not even one that told no cost. */
        first = !this.count,
    ): boolean {
        if (headroom === undefined) return true;
        if (!this.ready) {
            if (!this.expected || (!inFlight && first)) return true;
            // What lenses really cost, as soon as one says.
            const each = this.max || this.expected;
            return headroom - inFlight * each >= each * checks;
        }
        return headroom - inFlight * this.mean >= this.p80 * checks;
    }
}
