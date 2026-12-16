import type { NotRunCause } from './not-run-cause';
// The re-run classifier (docs/runtime/e2e-suites.md section 9): given what failed
// in the first pass on the PR and what the re-runs said, whose fault is each red
// test. Pure and table-driven: every branch is a row of 9.2 to 9.5. It never
// reads error text beyond comparing `errorSignature`s (the infra signals are the
// closed list the engine reports, never a guess from a message).

// ---- inputs -----------------------------------------------------------------

/** One failed test of the PR's first pass. */
export interface SuiteFailure {
    spec: string;
    title: string;
    /** `infra` only by the closed list of 9.2 (host lost, crash without result, browser crash, services unhealthy); else `test`. */
    kind: 'test' | 'infra';
    /** The spec timeout tripped. */
    timedOut: boolean;
    errorSignature: string;
}

/** What a re-run of one test said. */
export type Rerun =
    | { result: 'passed'; quarantineMismatch?: boolean }
    | { result: 'failed'; errorSignature: string; timedOut: boolean; quarantineMismatch?: boolean }
    | { result: 'infra' }
    /** A finished report without this title is distinct from a re-run that never completed. */
    | { result: 'not_run'; missingTitle?: true };

/** The baseline of the PR's merge base, as 7.1 stores it, with how fresh it is. */
export interface BaselineEvidence {
    sha: string;
    /** The baseline is of the PR's exact merge base. */
    exactMergeBase: boolean;
    /** Main commits since that sha. */
    commitsBehindMain: number;
    /** Its `suite_digest` equals the current one. */
    digestMatches: boolean;
    specs: Readonly<Record<string, { status: 'passed' | 'failed'; errorSignature?: string }>>;
}

export type MainSide =
    /** The re-run on a template host happened; a test with no entry did not finish. */
    | { state: 'ran'; results: Readonly<Record<string, Rerun>> }
    /** No ready template: main is not waited for (9.5). */
    | { state: 'template_missing' }
    /** No main host in 2 attempts (9.5). */
    | { state: 'no_host' };

export interface ClassifyInput {
    failures: readonly SuiteFailure[];
    plan: RerunPlan;
    /** The PR re-run per test (`testKey`). */
    prRerun: Readonly<Record<string, Rerun>>;
    /** The fresh-host retry of a first-pass infra failure, per test. */
    infraRerun: Readonly<Record<string, Rerun>>;
    main: MainSide;
    /** Main commits the template is ahead of the PR's merge base (8.2). */
    baseDrift: number;
    /** Specs the PR's diff reaches (entry points, the coverage map): a regression on main-ahead needs it. */
    diffReachedSpecs: readonly string[];
    baseline?: BaselineEvidence;
    /** Specs a shard never ran and that were still unfinished after one re-queue. */
    notRunSpecs: readonly string[];
    /** Why those specs never ran, when the engine knows (a PR image that never came); carried on each of them. */
    notRunCause?: NotRunCause;
    /** A cause of its own for some specs (`spec_timeout`); it wins over `notRunCause` for them. */
    notRunCauseBySpec?: Readonly<Record<string, NotRunCause>>;
    /**
     * What main's history says per spec (`mainSpecHistory`): a spec that gave different outcomes on one main commit is flaky there, so a PR
     * failure with a signature main's failures also had is that flake, not a regression.
     */
    mainHistory?: Readonly<Record<string, { flaky: boolean; failureSignatures: readonly string[] }>>;
}

// ---- the plan before the re-runs -------------------------------------------

/** Section 9.4. */
export const RERUN_BUDGET = 40;
export const MASS_FAILURE_RATIO = 0.25;
/** Section 9.5: a baseline older than this many main commits is history, not evidence. */
export const BASELINE_MAX_COMMITS_BEHIND = 20;

export const testKey = (spec: string, title: string) => `${spec}\u0000${title}`;

export interface RerunPlan {
    /** More than 25% of the specs failed: nothing is re-run, everything is unclassified. */
    massFailure: boolean;
    /** Specs to re-run on the PR and on main (one entry per spec, at most 40). */
    rerunSpecs: string[];
    overBudgetSpecs: string[];
    /** Specs with an infra failure: one retry on a fresh host, outside the rules. */
    infraRetrySpecs: string[];
    /**
     * Specs a usable baseline records as failed on main with the error each of their failed tests shows on the PR: red on main
     * the same way, so `pre_existing` with no re-run on either side. Absent: none.
     */
    redOnMainSpecs?: string[];
}

/**
 * `failingOnMain`: the specs a usable baseline records as failed on main. They are main's failures, not this PR's, so
 * they do not count toward a mass failure (they are still re-run and classified, pre_existing by the baseline).
 */
export function planReruns(i: { specsRun: number; failures: readonly SuiteFailure[]; budget?: number; fullyQuarantinedSpecs?: ReadonlySet<string>; confirmedOnMain?: ReadonlySet<string>; failingOnMain?: ReadonlySet<string>; mainSignatures?: Readonly<Record<string, string>> }): RerunPlan {
    const failedSpecs = new Set(i.failures.map((f) => f.spec).filter((s) => !i.failingOnMain?.has(s) && !i.fullyQuarantinedSpecs?.has(s)));
    if (i.specsRun > 0 && failedSpecs.size / i.specsRun > MASS_FAILURE_RATIO) {
        return { massFailure: true, rerunSpecs: [], overBudgetSpecs: [], infraRetrySpecs: [] };
    }
    const infra = new Set(i.failures.filter((f) => f.kind === 'infra').map((f) => f.spec));
    const bySpec = new Map<string, SuiteFailure[]>();
    for (const failure of i.failures) {
        if (failure.kind !== 'test' || infra.has(failure.spec)) continue;
        const group = bySpec.get(failure.spec);
        if (group) group.push(failure);
        else bySpec.set(failure.spec, [failure]);
    }
    const failed = [...bySpec.keys()];
    const red = new Set(failed.filter((spec) => i.confirmedOnMain?.has(spec) || redOnMain(spec, bySpec.get(spec)!, i.failingOnMain, i.mainSignatures)));
    const wanted = failed.filter((spec) => !red.has(spec));
    // Reserve retry capacity for active failures before diagnosing known ones.
    if (i.fullyQuarantinedSpecs?.size) wanted.sort((a, b) => Number(i.fullyQuarantinedSpecs!.has(a)) - Number(i.fullyQuarantinedSpecs!.has(b)));
    const budget = i.budget ?? RERUN_BUDGET;
    return { massFailure: false, rerunSpecs: wanted.slice(0, budget), overBudgetSpecs: wanted.slice(budget), infraRetrySpecs: [...infra], ...(red.size > 0 ? { redOnMainSpecs: [...red] } : {}) };
}

/**
 * A failed spec whose every failed test shows the error the usable baseline recorded for it on main. Re-running it would only say
 * again that both sides fail the same way (dev 2026-12-09: 15 such specs held a full suite 8.6 min on the PR side). A test whose
 * error differs, or a spec main passed, is re-run as before.
 */
function redOnMain(spec: string, failures: readonly SuiteFailure[], failingOnMain: ReadonlySet<string> | undefined, mainSignatures: Readonly<Record<string, string>> | undefined): boolean {
    const main = mainSignatures?.[spec];
    if (!main || !failingOnMain?.has(spec)) return false;
    return failures.length > 0 && failures.every((f) => f.kind === 'test' && !f.timedOut && f.errorSignature === main);
}

/**
 * 8.2: a test that failed in the exact merge base's baseline with the same
 * signature as its PR re-run is red everywhere; it needs no main re-run.
 */
export function needsMainRerun(f: SuiteFailure, prRerun: Rerun, baseline: BaselineEvidence | undefined): boolean {
    if (prRerun.result !== 'failed' || !usable(baseline)) return true;
    const b = baseline.specs[f.spec];
    return !(b?.status === 'failed' && b.errorSignature !== undefined && b.errorSignature === f.errorSignature && b.errorSignature === prRerun.errorSignature);
}

// ---- outputs ----------------------------------------------------------------

export type FailureClass =
    | 'flaky'
    | 'regression'
    /** Main passed but is ahead of the merge base and the diff does not reach the spec (D2). */
    | 'regression_unconfirmed'
    /** No main host; the exact baseline passed the spec (9.5). */
    | 'regression_probable'
    | 'pre_existing'
    | 'pre_existing_changed'
    | 'failed_unconfirmed'
    | 'infra'
    | 'unclassified';

export type UnclassifiedReason = 'infra' | 'budget' | 'mass_failure' | 'timeout' | 'not_run' | 'missing_on_main' | 'missing_on_rerun';

export interface ClassifiedTest {
    spec: string;
    title: string;
    class: FailureClass;
    reason?: UnclassifiedReason;
    /** Only a `regression` blocks. */
    blocks: boolean;
    /** Only a `regression` becomes a Kody finding. */
    finding: boolean;
    prSignature?: string;
    /** Missing, ambiguous or conflicting first-pass and retry evidence. */
    quarantineMismatch?: boolean;
    timedOut?: boolean;
    mainSignature?: string;
    baseDrift: number;
    /** Only on `unclassified/not_run`: what kept the spec from running, as a code (a PR image that never came). */
    causeCode?: NotRunCause;
    /** Class `flaky` because main itself is flaky on this failure (its history), not because the PR re-run passed. */
    flakyOnMain?: true;
}

/**
 * Why specs did not run, in numbers and codes (never the cell's text): kept on the classification so the run and its check say it.
 * The selection mode and reason ride on the report's own `selection`.
 */
export interface SuiteDiagnosis {
    specsTotal: number;
    specsRan: number;
    /** The shard time cap that stopped a shard with specs left, in ms. */
    shardCapMs?: number;
    /** No host came: which wait ended and why (a short code and words, e.g. `host_wait_timeout`). */
    noHost?: { code: string; detail: string };
    /** How long the first pass waited for hosts, in ms. */
    hostWaitMs: number;
}

export interface Classification {
    /** Why specs did not run, when some did not. */
    diagnosis?: SuiteDiagnosis;
    tests: ClassifiedTest[];
    massFailure: boolean;
    /** The main re-run could not be had because there is no template: ask for a build for the next run. */
    requestTemplateBuild: boolean;
}

// ---- the rules ---------------------------------------------------------------

function usable(b: BaselineEvidence | undefined): b is BaselineEvidence {
    return !!b && b.exactMergeBase && b.digestMatches && b.commitsBehindMain <= BASELINE_MAX_COMMITS_BEHIND;
}

export function classifyFailures(i: ClassifyInput): Classification {
    const over = new Set(i.plan.overBudgetSpecs);
    const reached = new Set(i.diffReachedSpecs);

    const ambiguousRetry = (spec: string, title: string) => {
        const key = testKey(spec, title);
        const retry = i.prRerun[key];
        const main = i.main.state === 'ran' ? i.main.results[key] : undefined;
        return (retry && 'quarantineMismatch' in retry && retry.quarantineMismatch) ||
            (retry?.result === 'failed' && main && 'quarantineMismatch' in main && main.quarantineMismatch);
    };
    const make = (
        f: { spec: string; title: string; timedOut?: boolean },
        cls: FailureClass,
        extra: Partial<ClassifiedTest> = {},
    ): ClassifiedTest => ({
        spec: f.spec,
        title: f.title,
        class: cls,
        blocks: cls === 'regression',
        finding: cls === 'regression',
        baseDrift: i.baseDrift,
        ...(f.timedOut ? { timedOut: true } : {}),
        ...(ambiguousRetry(f.spec, f.title) ? { quarantineMismatch: true } : {}),
        ...extra,
    });
    const unclassified = (f: { spec: string; title: string }, reason: UnclassifiedReason): ClassifiedTest => make(f, 'unclassified', { reason });

    // 9.5 when main's re-run cannot decide: the exact, fresh baseline, else nothing.
    const fromBaseline = (f: SuiteFailure, pr: string): ClassifiedTest => {
        const b = usable(i.baseline) ? i.baseline.specs[f.spec] : undefined;
        if (!b) return make(f, 'failed_unconfirmed', { prSignature: pr });
        if (b.status === 'failed') return make(f, 'pre_existing', { prSignature: pr, ...(b.errorSignature ? { mainSignature: b.errorSignature } : {}) });
        return make(f, 'regression_probable', { prSignature: pr });
    };

    const redOnMainSpecs = new Set(i.plan.redOnMainSpecs ?? []);
    let requestTemplateBuild = false;
    const tests: ClassifiedTest[] = i.failures.map((f) => {
        const key = testKey(f.spec, f.title);
        if (i.plan.massFailure) return unclassified(f, 'mass_failure');
        if (redOnMainSpecs.has(f.spec)) return make(f, 'pre_existing', { prSignature: f.errorSignature, mainSignature: f.errorSignature });

        if (f.kind === 'infra') {
            const retry = i.infraRerun[key];
            if (retry?.result === 'passed') return make(f, 'infra');
            if (retry?.result === 'not_run' && retry.missingTitle) return unclassified(f, 'missing_on_rerun');
            return unclassified(f, retry?.result === 'not_run' ? 'timeout' : 'infra');
        }

        if (over.has(f.spec)) return unclassified(f, 'budget');

        const pr = i.prRerun[key] ?? { result: 'not_run' as const };
        if (pr.result === 'passed') return make(f, 'flaky');
        if (pr.result === 'not_run') return unclassified(f, pr.missingTitle ? 'missing_on_rerun' : 'timeout');
        if (pr.result === 'infra') return unclassified(f, 'infra');

        if (i.main.state === 'template_missing') {
            requestTemplateBuild = true;
            return make(f, 'failed_unconfirmed', { prSignature: pr.errorSignature });
        }
        const main: Rerun = i.main.state === 'ran' ? (i.main.results[key] ?? { result: 'infra' }) : { result: 'infra' };
        if (main.result === 'not_run') return unclassified(f, main.missingTitle ? 'missing_on_main' : 'timeout');
        if (main.result === 'infra') return fromBaseline(f, pr.errorSignature);
        if (main.result === 'passed') {
            const hist = i.mainHistory?.[f.spec];
            if (hist?.flaky && hist.failureSignatures.includes(pr.errorSignature)) return make(f, 'flaky', { prSignature: pr.errorSignature, flakyOnMain: true });
            if (i.baseDrift > 0 && !reached.has(f.spec)) return make(f, 'regression_unconfirmed', { prSignature: pr.errorSignature });
            return make(f, 'regression', { prSignature: pr.errorSignature });
        }
        const sides = { prSignature: pr.errorSignature, mainSignature: main.errorSignature };
        if (pr.timedOut && main.timedOut) return make(f, 'pre_existing', sides);
        return make(f, pr.errorSignature === main.errorSignature ? 'pre_existing' : 'pre_existing_changed', sides);
    });

    for (const spec of i.notRunSpecs) tests.push(make({ spec, title: '' }, 'unclassified', { reason: 'not_run', ...((i.notRunCauseBySpec?.[spec] ?? i.notRunCause) ? { causeCode: (i.notRunCauseBySpec?.[spec] ?? i.notRunCause)! } : {}) }));
    return { tests, massFailure: i.plan.massFailure, requestTemplateBuild };
}
