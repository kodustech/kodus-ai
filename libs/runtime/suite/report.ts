import type { QuarantineDecision } from './quarantine';
import type { Classification, ClassifiedTest, SuiteDiagnosis } from './classifier';
import type { NotRunCause } from './not-run-cause';
import type { FullReason } from './select';
import { errorSignature } from './error-signature';
import type { TestResult } from './types';
import { isInfraRed, neutralReasonOf, neutralReasonOfUnavailable, type SuiteNeutralReason } from './verdict';

// What the suite's check says (docs/runtime/e2e-suites.md section 10.1), as structured fields: the product renders them,
// the Runtime never writes the sentence. Pure: the run's stored state, its first-pass results and the classification in.

/** `runtime_suite_runs.state`. */
export const SUITE_REPORT_STATES = ['requested', 'running', 'passed', 'failed', 'neutral', 'timed_out', 'cancelled', 'errored'] as const;
export type SuiteReportState = (typeof SUITE_REPORT_STATES)[number];

/** Why a run ended before it ran anything. */
export const SUITE_UNAVAILABLE_REASONS = ['template_missing', 'no_host', 'list_failed', 'no_repository', 'no_specs'] as const;
export type SuiteUnavailableReason = (typeof SUITE_UNAVAILABLE_REASONS)[number];

export type SuiteCheckConclusion = 'success' | 'failure' | 'neutral' | 'timed_out' | 'cancelled';

/** GitHub takes at most this many annotations in one request; more go in follow-up updates of the same check run. */
export const ANNOTATION_PAGE = 50;
/** What one check keeps: the rest is counted, and the check says how many it does not show. */
export const ANNOTATIONS_MAX = 200;
export const ANNOTATION_MESSAGE_MAX = 400;
export const ANNOTATION_TITLE_MAX = 255;
/** The infra failure's spec list the check names. */
export const INFRA_SPECS_SHOWN = 5;
/** The bounds of a diagnosis's no-host code and words: the builder clips to them, the publish schema holds them. */
export const DIAGNOSIS_CODE_MAX = 128;
export const DIAGNOSIS_DETAIL_MAX = 400;

/**
 * D4, with `neutral` never meaning pass (GitHub counts it as passing): a regression and an infra red fail, flaky and
 * pre-existing never do, `errored` fails. `neutral` stays neutral only for the two reasons the report builder recomputes
 * (`neutralReason`: no spec reached, or the lenient gate over unproven reds); any other neutral fails.
 */
export function suiteConclusionOf(state: SuiteReportState, neutralReason?: SuiteNeutralReason): SuiteCheckConclusion {
    switch (state) {
        case 'passed':
            return 'success';
        case 'failed':
        case 'errored':
            return 'failure';
        case 'timed_out':
            return 'timed_out';
        case 'cancelled':
            return 'cancelled';
        case 'neutral':
            return neutralReason ? 'neutral' : 'failure';
        default:
            return 'neutral';
    }
}

/** The failing line of a test: the line of the spec in the error's stack, when the stack names the spec. */
export function failingLineOf(error: string | undefined, spec: string): number | undefined {
    if (!error) return undefined;
    const escaped = spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp(`(?:^|[\\s(/])${escaped}:(\\d{1,7})(?::\\d+)?`).exec(error);
    return m ? Number(m[1]) : undefined;
}

export interface SuiteAnnotation {
    path: string;
    line: number;
    level: 'failure' | 'warning';
    title: string;
    message: string;
}

export interface SuiteSelectionReport {
    /** `full`: the whole suite ran (with `reason`); `selected`: the specs the change can reach; `none`: nothing was reached. */
    mode: 'full' | 'selected' | 'none';
    reason?: FullReason;
    selected?: number;
    total: number;
    /** Set while main is ahead of the merge base and no coverage map could say which specs the diff reaches: why, so the check can. */
    reachUnknown?: FullReason;
    /** For a `selected` run: per changed file, the specs it reaches (bounded, `REACHED_BY_LIMITS`); absent on a re-push, which selects over the new commits and what was red before. */
    reachedBy?: Record<string, string[]>;
    /** `pr_selection`: the recipe's `suite.pr_selection` chose the specs (the product's `prSelection`), not the coverage map. Absent on older rows. */
    by?: 'pr_selection';
    /** With `by`: the always rule as `@<tag> <value>`, when the recipe has one. */
    always?: string;
    /** With `by`: the areas the change touched. */
    areas?: string[];
}

export interface SuiteReport {
    quarantineDecisions?: Array<Omit<QuarantineDecision, 'suppressed'>>;
    state: SuiteReportState;
    mode: 'run' | 'ci';
    mainSha: string;
    prSha?: string;
    baseline?: { sha: string };
    /** Main commits ahead of the PR's merge base (8.2). */
    baseDrift?: number;
    selection: SuiteSelectionReport;
    /** Specs by what the first pass ended as; `notRun` holds the infra and the not run. */
    totals: { passed: number; failed: number; skipped: number; notRun: number };
    /** Red tests by class (9.3): `unclassified` holds every class that is not confirmed. */
    classes: { regression: number; preExisting: number; flaky: number; unclassified: number; infra: number };
    durationMs?: number;
    annotations: SuiteAnnotation[];
    annotationsOmitted: number;
    unavailable?: SuiteUnavailableReason;
    /** Why a `neutral` run is allowed to stay neutral; absent on any other state, and on a message built before this field existed. */
    neutralReason?: SuiteNeutralReason;
    /** Infrastructure reds no fresh host recovered: how many tests, the first specs, and the runner's error signature when it had one. */
    infraFailures?: { count: number; specs: string[]; errorSignature?: string };
    /** Specs no shard ran, and what kept them from running when the engine knew (a PR image that never came), as a code. Not failures. */
    notRun?: { count: number; cause?: NotRunCause };
    /** Why specs did not run (the shard cap, no host, the wait for hosts); the check says it plainly. */
    diagnosis?: SuiteDiagnosis;
    /** The suite block came from the recipe the environment booted, not one committed in the repository: the check says so. */
    source?: 'environment';
    requestedAt: string;
}

export interface SuiteReportInput {
    quarantineDecisions?: QuarantineDecision[];
    run: { state: SuiteReportState; mode: 'run' | 'ci'; mainSha: string; prSha?: string; mergeBase?: string; requestedAt: string; finishedAt?: string };
    /** The suite directory: an annotation's path is the repository's. */
    cwd?: string;
    /** The run's stored result rows; the first pass (`shard`) is what the totals and the annotations read. */
    results: ReadonlyArray<{ phase: string; spec: string; status: string; tests: unknown[] }>;
    classification?: Classification;
    selection: SuiteSelectionReport;
    baseline?: { sha: string };
    baseDrift?: number;
    unavailable?: SuiteUnavailableReason;
    /** `suite.gate` of the run's recipe; absent is the lenient default. */
    gate?: 'default' | 'strict';
}

const CONFIRMED_NOT: ReadonlySet<ClassifiedTest['class']> = new Set(['unclassified', 'failed_unconfirmed', 'regression_unconfirmed', 'regression_probable']);

/** A spec no shard ran: no test of it failed, so it is reported as not run, never as a failure. */
const isNotRun = (t: Pick<ClassifiedTest, 'class' | 'reason'>) => t.class === 'unclassified' && t.reason === 'not_run';

const lastError = (tests: unknown[], title: string): string | undefined => {
    const t = (tests as TestResult[]).find((x) => x?.title === title && x.status === 'failed');
    return [...(t?.attempts ?? [])].reverse().find((a) => a.status === 'failed')?.error;
};

export function buildSuiteReport(i: SuiteReportInput): SuiteReport {
    const suppressed = new Set(
        (i.quarantineDecisions ?? []).flatMap((d) =>
            (d.suppressed ?? []).map(
                (t) => `${d.spec}\0${t.title}\0${t.signature}`,
            ),
        ),
    );
    const isSuppressed = (t: ClassifiedTest) =>
        !!t.prSignature &&
        suppressed.has(`${t.spec}\0${t.title}\0${t.prSignature}`);
    const first = new Map(i.results.filter((r) => r.phase === 'shard').map((r) => [r.spec, r]));
    const totals = { passed: 0, failed: 0, skipped: 0, notRun: 0 };
    for (const r of first.values()) {
        if (r.status === 'passed') totals.passed++;
        else if (r.status === 'failed') totals.failed++;
        else if (r.status === 'skipped') totals.skipped++;
        else totals.notRun++;
    }
    const tests = i.classification?.tests ?? [];
    const classes = { regression: 0, preExisting: 0, flaky: 0, unclassified: 0, infra: 0 };
    for (const t of tests) {
        if (t.class === 'regression') classes.regression++;
        else if (t.class === 'pre_existing' || t.class === 'pre_existing_changed') classes.preExisting++;
        else if (t.class === 'flaky') classes.flaky++;
        else if (t.class === 'infra') classes.infra++;
        else if (isNotRun(t)) continue;
        else if (CONFIRMED_NOT.has(t.class)) classes.unclassified++;
    }
    // Regressions first: they are what the author must read, and what survives the cap.
    const annotated = [
        ...tests.filter((t) => t.class === 'regression' && !isSuppressed(t)),
        ...tests.filter((t) => t.class === 'regression' && isSuppressed(t)),
        ...tests.filter(
            (t) =>
                t.class !== 'regression' &&
                CONFIRMED_NOT.has(t.class) &&
                t.title !== '',
        ),
    ];
    const all = annotated.map((t): SuiteAnnotation => {
        const error = lastError(first.get(t.spec)?.tests ?? [], t.title);
        return {
            path: i.cwd ? `${i.cwd.replace(/\/$/, '')}/${t.spec}` : t.spec,
            line: failingLineOf(error, t.spec) ?? 1,
            level:
                t.class === 'regression' && !isSuppressed(t)
                    ? 'failure'
                    : 'warning',
            title: t.title.slice(0, ANNOTATION_TITLE_MAX),
            message: (error ?? '').slice(0, ANNOTATION_MESSAGE_MAX),
        };
    });
    const notRunTests = tests.filter(isNotRun);
    const notRunCause = notRunTests.find((t) => t.causeCode)?.causeCode;
    const infraTests = tests.filter(isInfraRed);
    const infraSpecs = [...new Set(infraTests.map((t) => t.spec))];
    const infraSignature = infraSpecs.map((spec) => infraTests.filter((t) => t.spec === spec).map((t) => errorSignature(lastError(first.get(spec)?.tests ?? [], t.title))).find((x) => !!x)).find((x) => !!x);
    const neutralReason = i.unavailable ? neutralReasonOfUnavailable(i.run.state, i.unavailable) : neutralReasonOf({ state: i.run.state, ...(i.classification ? { classification: i.classification } : {}), ...(i.gate ? { gate: i.gate } : {}), selectionMode: i.selection.mode });
    const finished = i.run.finishedAt ? Date.parse(i.run.finishedAt) - Date.parse(i.run.requestedAt) : undefined;
    return {
        // The worker uses signatures to classify annotations. Older consumers accept only these fields.
        ...(i.quarantineDecisions ? {
            quarantineDecisions: i.quarantineDecisions.map(({ spec, version, reason, executed, suppressedTitles, newTitles }) => ({
                spec, version, reason, executed, suppressedTitles, newTitles,
            })),
        } : {}),
        state: i.run.state,
        mode: i.run.mode,
        mainSha: i.run.mainSha,
        ...(i.run.prSha ? { prSha: i.run.prSha } : {}),
        ...(i.baseline ? { baseline: i.baseline } : {}),
        ...(i.baseDrift !== undefined ? { baseDrift: i.baseDrift } : {}),
        // `reachedBy` is for the run's page (read from the stored row), never the check: the publish schema does not carry it.
        selection: (({ reachedBy: _reachedBy, ...published }) => published)(i.selection),
        totals,
        classes,
        ...(finished !== undefined && Number.isFinite(finished) && finished >= 0 ? { durationMs: finished } : {}),
        annotations: all.slice(0, ANNOTATIONS_MAX),
        annotationsOmitted: Math.max(0, all.length - ANNOTATIONS_MAX),
        ...(i.unavailable ? { unavailable: i.unavailable } : {}),
        ...(neutralReason ? { neutralReason } : {}),
        ...(notRunTests.length > 0 ? { notRun: { count: notRunTests.length, ...(notRunCause ? { cause: notRunCause } : {}) } } : {}),
        ...(infraTests.length > 0 ? { infraFailures: { count: infraTests.length, specs: infraSpecs.slice(0, INFRA_SPECS_SHOWN), ...(infraSignature ? { errorSignature: infraSignature } : {}) } } : {}),
        ...(i.classification?.diagnosis ? { diagnosis: clipDiagnosis(i.classification.diagnosis) } : {}),
        requestedAt: i.run.requestedAt,
    };
}

/** The annotations in the requests GitHub accepts: at most `size` each, and always one page, so the check closes even with none. */
export function pageAnnotations<T>(items: readonly T[], size = ANNOTATION_PAGE): T[][] {
    if (items.length === 0) return [[]];
    const pages: T[][] = [];
    for (let i = 0; i < items.length; i += size) pages.push(items.slice(i, i + size));
    return pages;
}

function clipDiagnosis(d: SuiteDiagnosis): SuiteDiagnosis {
    return d.noHost ? { ...d, noHost: { code: d.noHost.code.slice(0, DIAGNOSIS_CODE_MAX), detail: d.noHost.detail.slice(0, DIAGNOSIS_DETAIL_MAX) } } : d;
}
