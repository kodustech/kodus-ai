import { notBootedServiceOf, type SetupService } from '@libs/runtime/run/service-attribution';
import { classifyBlocker, type BlockerInput } from '@libs/runtime/blockers/catalog';
import { BLOCKER_KINDS, type BlockerKind } from '@libs/runtime/contracts/enums';
import { type CannotProveCause, lineCovers, type UnreachableTarget, validUnreachableTargets } from '@libs/runtime/contracts/run-plan';
import { REPOSITORY_ALIAS_PATTERN } from '@libs/runtime/contracts/workspace';
import type { GateStep } from '@libs/runtime/gate';
import { PIXEL_CHANGE_THRESHOLD } from '@libs/runtime/gate/probe-fields';
import { handlerNotReachedStatus } from '@libs/runtime/gate/gate';
import { claimsNoAuth, INTENT_AUTH_REFUSED } from '@libs/runtime/gate/stated-intent';
import { BROWSER_STEP_KINDS } from '@libs/runtime/probe/probe.schema';
import { CHANGE_INTENT_MAX } from '@libs/runtime/contracts/run-plan';
import { clipChars } from '@libs/runtime/redaction';
import { isSuiteFinding, reportProofOf, sealProbe } from '@libs/runtime/run';
import type { Observed, ProbeVerdict, ReproducibleProbe, ReportBrowserStep, ReportPath, RunState, RuntimeRunReport, RuntimeRunRequested, Uncovered, VerdictState } from '@libs/runtime/run';
import { validationOnly } from '@libs/runtime/run/run-state';
import type { RunBootFailure } from '@libs/runtime/run/boot-failure';
import { prEgressDeniedOf } from '@libs/runtime/run/run-diagnosis';
import { filesByEnvironment, FILES_OF_OTHERS_SHOWN, type FileOfOtherEnvironment } from '@libs/runtime/contracts/other-environments';
import { isKeptCheckNotRun, KEPT_CHECK_SOURCE, type KeptCheckOutcome, MAX_KEPT_CHECKS_PER_REPOSITORY } from '@libs/runtime/contracts/kept-check';
import { BOOT_BLOCKER_CAUSES, type BootBlockerCause, INTENT_PROBE_SOURCE, type NoProbeCause, PROBE_NOT_SENT_MAX_CHARS, REPORT_ALSO_VIA_MAX, type ReportIntent } from '@libs/runtime/run/run-report';
import type { RuntimeRunProjection } from '@libs/runtime/run/run-projection';

// The structured result the product renders into the comment, the replies and
// the check. Only fields the gate and the replay produced: verdicts,
// entry points, probe ids, HTTP status or exit code per side. Never the body
// of a response, the agent's prose or a test's output.

/** What an intended change rests on: the diff's own lines, a sentence of the PR's text, a server error of main that is gone, else a test that existed on main. */
const intendedByOf = (p: Pick<ProbeVerdict, 'intendedChange' | 'intendedQuote' | 'recovered'>) => {
    if (p.intendedChange?.length) return 'diff' as const;
    if (p.intendedQuote) return 'text' as const;
    return p.recovered ? ('recovered' as const) : ('test' as const);
};

/** What one side answered on its first round: the normalized status, the exit code, or a browser probe's steps passed. */
/** A finding's leaves as the report keeps them: at most 5 undescribed, the rest counted (ReportLeafChangesSchema). */
export function leafChangesReportOf(p: ProbeVerdict): { leafChanges?: NonNullable<ReportPath['leafChanges']> } {
    const set = p.leafChanges;
    if (p.verdict !== 'finding' || !set?.undescribed.length) return {};
    return {
        leafChanges: {
            undescribed: set.undescribed.slice(0, 5).map((l) => ({
                path: clipChars(l.path, 256),
                kind: l.kind,
                ...(l.base !== undefined ? { base: clipChars(l.base, 200) } : {}),
                ...(l.pr !== undefined ? { pr: clipChars(l.pr, 200) } : {}),
            })),
            ...(set.described.length
                ? {
                      described: set.described.slice(0, 5).map((l) => ({
                          path: clipChars(l.path, 256),
                          kind: l.kind,
                          ...(l.base !== undefined ? { base: clipChars(l.base, 200) } : {}),
                          ...(l.pr !== undefined ? { pr: clipChars(l.pr, 200) } : {}),
                          by: l.by ?? ('description' as const),
                      })),
                  }
                : {}),
            undescribedCount: set.undescribed.length,
            describedCount: set.described.length,
            mentions: set.mentions.slice(0, 5).map((m) => clipChars(m, 256)),
        },
    };
}

/** A finding's scenario: the planner's purpose on one line, cut to the report's 160 characters; nothing when it has none. */
export function scenarioOf(scenarios: ReadonlyMap<string, string> | undefined, probeId: string | undefined): { scenario?: string } {
    const text = probeId ? scenarios?.get(probeId)?.replace(/\s+/g, ' ').trim() : undefined;
    return text ? { scenario: clipChars(text, 160) } : {};
}

const REPLAY_GIVEN_KEPT = 3;
const REPLAY_BODY_CHARS = 500;

/**
 * The requests that replay one finding, from its reproduction (already redacted): the
 * last setup requests, then the probe's own. Nothing for a browser or SQL probe.
 */
export function replayOf(p: Pick<ReproducibleProbe, 'spec' | 'given'>): ReportPath['replay'] | undefined {
    if (p.spec.kind !== 'http') return undefined;
    const one = (r: { method: string; path: string; body?: string }) => ({
        method: r.method,
        path: clipChars(r.path, 1_024),
        ...(r.body ? { body: clipChars(r.body, REPLAY_BODY_CHARS) } : {}),
    });
    return { requests: [...(p.given ?? []).slice(-REPLAY_GIVEN_KEPT).map(one), one(p.spec)] };
}

export function observedOf(steps: GateStep[], stepIds: string[] | undefined): Observed | undefined {
    const step = steps.find((s) => stepIds?.includes(s.stepId));
    if (!step) return undefined;
    if (step.transport === 'lost') return { transport: 'lost' };
    const status = Number(step.fields.status);
    if (Number.isInteger(status) && status >= 100 && status <= 599) return { status };
    const exit = Number(step.fields.exitCode ?? step.fields.exit_code);
    if (Number.isInteger(exit) && exit >= -1 && exit <= 255) return { exitCode: exit };
    const browser = browserStepsOf(step.fields.steps);
    if (browser) return { browser };
    return undefined;
}

/** The `steps` field of a browser round (gate/probe-fields.ts: `ok` or `fail:<why>` per step, comma-joined) as steps passed of total. */
function browserStepsOf(field: string | undefined): Observed['browser'] {
    if (!field) return undefined;
    const tokens = field.split(',');
    if (tokens.length > 100 || !tokens.every((t) => t === 'ok' || /^fail:[a-z_]+$/.test(t))) return undefined;
    return { passed: tokens.filter((t) => t === 'ok').length, total: tokens.length };
}

/**
 * A browser probe's finding in the report's own terms, from the
 * verdict's lanes: the first step the gate's difference rests on (its
 * outcome when the gate differs in `steps`, its value when it differs in
 * `step.N.value`), named by the probe's step, never by what the page held;
 * and the largest pixel change of the PR's screenshots against main's. The
 * values the steps read only decide which step it is; none reaches the report.
 */
export function browserFindingOf(p: Pick<ProbeVerdict, 'lanes' | 'differingFields'>): Pick<ReportPath, 'browserStep' | 'pixelDiffPercent'> {
    const base = p.lanes?.base.browser;
    const pr = p.lanes?.pr.browser;
    if (!base || !pr) return {};
    const differing = new Set(p.differingFields ?? []);
    let browserStep: ReportBrowserStep | undefined;
    for (let i = 0; i < Math.max(base.steps.length, pr.steps.length) && !browserStep; i++) {
        const a = base.steps[i];
        const b = pr.steps[i];
        const at = (b ?? a)!;
        const index = at.index;
        const outcomeDiffers = !a || !b || a.ok !== b.ok || (a.error ?? '') !== (b.error ?? '');
        const valueDiffers = !!a && !!b && a.ok && b.ok && (a.value ?? '') !== (b.value ?? '');
        let outcome: ReportBrowserStep['outcome'] | undefined;
        if (outcomeDiffers && differing.has('steps')) outcome = a?.ok ? 'fails_on_pr' : b?.ok ? 'fails_on_main' : 'fails_differently';
        else if (valueDiffers && differing.has(`step.${index}.value`)) outcome = 'value_differs';
        if (!outcome || !Number.isInteger(index) || index < 0 || index > 99 || !(BROWSER_STEP_KINDS as readonly string[]).includes(at.kind)) continue;
        const target = (b?.target ?? a?.target)?.slice(0, 128);
        browserStep = { index, kind: at.kind, ...(target ? { target } : {}), outcome };
    }
    const ratio = Math.max(0, ...pr.steps.map((s) => (typeof s.ratio === 'number' && Number.isFinite(s.ratio) ? s.ratio : 0)));
    const pixelDiffPercent = ratio > PIXEL_CHANGE_THRESHOLD ? Math.min(100, Math.round(ratio * 1000) / 10) : undefined;
    return { ...(browserStep ? { browserStep } : {}), ...(pixelDiffPercent !== undefined ? { pixelDiffPercent } : {}) };
}

const UNCOVERED_FROM_VERDICT: Partial<Record<ProbeVerdict['verdict'], Uncovered['reason']>> = {
    inconclusive: 'inconclusive',
    blocker: 'blocker',
    unverified: 'unverified',
};

/** The report's kept checks: how many were played and failed, and each one that could not run as kept. */
function keptChecksOf(outcomes: KeptCheckOutcome[]): NonNullable<RuntimeRunReport['keptChecks']> {
    const list = outcomes.slice(0, MAX_KEPT_CHECKS_PER_REPOSITORY);
    return {
        played: list.filter((o) => o.probeId).length,
        failed: list.filter((o) => o.outcome === 'failed').length,
        notRun: list.filter(isKeptCheckNotRun),
    };
}

export function buildReport(args: {
    req: Pick<RuntimeRunRequested, 'requestedAt' | 'trigger'> & { headSha: string };
    state: RunState;
    verdictState?: VerdictState;
    probes: ProbeVerdict[];
    steps: GateStep[];
    uncovered: string[];
    blockedOutbound?: Array<{ host: string; port?: number }>;
    dependencyChangeUntested?: boolean;
    /** The gate found that only changes no request reaches are left untested (VerdictOutcome.unreachableOnly). */
    unreachableOnly?: boolean;
    /** The gate left only changes a person confirms (VerdictOutcome.intendedOnly). */
    intendedOnly?: boolean;
    bootMs?: number;
    commands?: number;
    cellOwner?: 'kodus' | 'customer';
    securityEvent?: boolean;
    securityViolation?: { side: 'base' | 'pr'; signature: string };
    /** The Run stopped early (halted): what has no verdict was not reached. */
    stoppedEarly?: boolean;
    /** Recipe files the PR changes; the comment says the base's recipe ran. */
    recipeChangedInPr?: RuntimeRunReport['recipeChangedInPr'];
    /** The member repository the PR is in, when its `.kodus/` changes were not applied. */
    recipeChangedInMember?: string;
    /** The projection's `uncovered`, when the Run wrote it: used as is instead of recomputing from the probes. */
    uncoveredDetail?: Uncovered[];
    /** The projection's boot failure: only its error line reaches the report. */
    bootFailure?: RunBootFailure;
    /** nothing_to_test: the files judged to change nothing that runs. */
    noRuntimeEffect?: { file: string }[];
    /** The projection's coldBuild: a side that built with no cache because the cell had evicted the environment's state. */
    coldBuild?: RuntimeRunReport['coldBuild'];
    /** The projection's undeliveredAccounts. */
    undeliveredAccounts?: string[];
    /** The projection's filesOfOtherEnvironments. */
    filesOfOtherEnvironments?: FileOfOtherEnvironment[];
    /** The projection's budgetCause: the LLM budget that stopped an errored Run. */
    budgetCause?: RuntimeRunReport['budgetCause'];
    /** The projection's providerQuota: the organization's model provider ran out of quota. */
    providerQuota?: RuntimeRunReport['providerQuota'];
    /** The projection's timeoutCause: a timed_out Run that waited for capacity or ran too long. */
    timeoutCause?: RuntimeRunReport['timeoutCause'];
    /** The projection's exercised: which changed lines the PR side ran (claim.exercised). */
    exercised?: RuntimeRunReport['exercised'];
    /** The projection's keptChecks: what the Run made of each kept check it carried. */
    keptChecks?: KeptCheckOutcome[];
    /** The request's partlyTestedCheck: the org's choice for a partly tested Run with something left to decide. */
    partlyTestedCheck?: RuntimeRunReport['partlyTestedCheck'];
    /** The projection's intentChecks: what the intent oracle did (docs/runtime/intent-oracle.md). */
    intentChecks?: RuntimeRunProjection['intentChecks'];
    /** The Run's diagnosis (libs/runtime/run/run-diagnosis.ts), computed by the publish step. */
    diagnosis?: RuntimeRunReport['diagnosis'];
    /** The plan block's changeIntent: what the planner understood the PR to change. */
    changeIntent?: string;
    /** Each finding's probe purpose (the projection's reproduction), by probe id: the comment names the scenario with it. */
    scenarios?: ReadonlyMap<string, string>;
    /** Each finding's replay (replayOf over the projection's reproduction), by probe id. */
    replays?: ReadonlyMap<string, NonNullable<ReportPath['replay']>>;
}): RuntimeRunReport {
    // A report built now seals every probe by its own proof: a decisive verdict no pair of observed sides backs is inconclusive here.
    // A stored report without `proof` on its paths is a legacy one and renders as stored (libs/runtime-publish).
    const sealedProbes = args.probes.map(sealProbe);
    const paths = sealedProbes.slice(0, 100).map((p) => ({
        entryPoint: clipChars(p.entryPoint || 'unknown', 512),
        probeId: clipChars(p.probeId || 'probe', 128),
        ...(p.exercised ? { exercised: clipChars(p.exercised, 256) } : {}),
        ...(p.via ? { via: clipChars(p.via, 512) } : {}),
        ...(p.alsoVia?.length ? { alsoVia: p.alsoVia.slice(0, REPORT_ALSO_VIA_MAX).map((f) => clipChars(f, 512)) } : {}),
        ...scenarioOf(args.scenarios, p.probeId),
        ...(p.probeId && args.replays?.get(p.probeId) ? { replay: args.replays.get(p.probeId) } : {}),
        verdict: p.verdict,
        ...(p.findingKind ? { findingKind: p.findingKind } : {}),
        ...(p.intent ? { intent: p.intent } : {}),
        ...(p.verdict === 'finding' && p.intent === 'intended' ? { intendedBy: intendedByOf(p), ...(p.intendedQuote ? { intendedQuote: { source: clipChars(p.intendedQuote.source, 300), quote: clipChars(p.intendedQuote.quote, 500) } } : {}) } : {}),
        ...withSide('base', observedOf(args.steps, p.baseStepIds)),
        ...withSide('pr', observedOf(args.steps, p.prStepIds)),
        ...(p.differingFields?.length ? { differingFields: p.differingFields.slice(0, 5).map((f) => clipChars(f, 128)) } : {}),
        ...(p.coldStart?.length ? { coldStart: p.coldStart.slice(0, 2).map((c) => ({ side: c.side, round: c.round })) } : {}),
        ...leafChangesReportOf(p),
        ...browserFindingOf(p),
        ...(p.suggestionId && SUGGESTION_ID.test(p.suggestionId) ? { suggestionId: p.suggestionId } : {}),
        ...(p.source === KEPT_CHECK_SOURCE && p.keptCheckId ? { source: KEPT_CHECK_SOURCE, keptCheckId: p.keptCheckId } : {}),
        ...(p.source === INTENT_PROBE_SOURCE ? { source: INTENT_PROBE_SOURCE } : {}),
        // The proved sides only; absent for the suite's findings, which the suite's gate owns.
        ...(isSuiteFinding(p) ? {} : { proof: reportProofOf(p.proof) }),
    }));
    // The projection's own list when the Run wrote one (a boot blocker names its cause there), so the comment and the page agree.
    const uncovered = args.uncoveredDetail?.length ? args.uncoveredDetail.slice(0, 100) : uncoveredOf(sealedProbes, args.uncovered, args.stoppedEarly);
    return {
        state: args.state,
        ...(args.verdictState ? { verdictState: args.verdictState } : {}),
        headSha: args.req.headSha,
        requestedAt: args.req.requestedAt,
        ...(args.req.trigger ? { trigger: args.req.trigger } : {}),
        ...(args.bootMs !== undefined ? { bootMs: Math.max(0, Math.round(args.bootMs)) } : {}),
        paths,
        uncovered,
        blockedOutbound: (args.blockedOutbound ?? []).slice(0, 20).map((h) => ({ host: clipChars(h.host, 253), ...(h.port ? { port: h.port } : {}) })),
        ...(args.dependencyChangeUntested ? { dependencyChangeUntested: true } : {}),
        ...(args.unreachableOnly && args.state === 'partly_tested' ? { unreachableOnly: true as const } : {}),
        ...(args.intendedOnly && args.state === 'partly_tested' ? { intendedOnly: true as const } : {}),
        ...(args.commands !== undefined ? { commands: args.commands } : {}),
        ...(args.cellOwner ? { cellOwner: args.cellOwner } : {}),
        ...(args.securityEvent ? { securityEvent: true } : {}),
        ...(args.securityViolation ? { securityViolation: args.securityViolation } : {}),
        ...(args.recipeChangedInPr?.length ? { recipeChangedInPr: args.recipeChangedInPr } : {}),
        ...(args.recipeChangedInPr?.length && args.recipeChangedInMember && REPOSITORY_ALIAS_PATTERN.test(args.recipeChangedInMember) ? { recipeChangedInMember: args.recipeChangedInMember } : {}),
        ...bootFailureOf(args.state, uncovered, args.bootFailure),
        ...bootErrorOf(args.bootFailure),
        ...(args.coldBuild && !Number.isNaN(Date.parse(args.coldBuild.evictedAt))
            ? { coldBuild: { side: args.coldBuild.side, cause: 'build_state_evicted' as const, evictedAt: new Date(args.coldBuild.evictedAt).toISOString() } }
            : {}),
        ...(args.state === 'errored' && args.budgetCause ? { budgetCause: args.budgetCause } : {}),
        ...(args.state === 'errored' && args.providerQuota ? { providerQuota: args.providerQuota } : {}),
        ...(args.state === 'timed_out' && args.timeoutCause ? { timeoutCause: args.timeoutCause } : {}),
        ...(args.exercised ? { exercised: args.exercised } : {}),
        ...(args.keptChecks?.length ? { keptChecks: keptChecksOf(args.keptChecks) } : {}),
        ...(args.state === 'nothing_to_test' && args.noRuntimeEffect?.length ? { noRuntimeEffect: args.noRuntimeEffect.slice(0, 20).map((f) => clipChars(f.file, 512)) } : {}),
        ...(args.partlyTestedCheck ? { partlyTestedCheck: args.partlyTestedCheck } : {}),
        ...reportPrEgressDeniedOf(args.state, args.bootFailure),
        ...(args.intentChecks ? { intent: intentOf(args.intentChecks.state, args.probes) } : {}),
        ...undeliveredAccountsOf(args.undeliveredAccounts),
        ...(args.filesOfOtherEnvironments?.length ? { filesOfOtherEnvironments: filesByEnvironment(args.filesOfOtherEnvironments).slice(0, FILES_OF_OTHERS_SHOWN) } : {}),
        ...(args.diagnosis ? { diagnosis: args.diagnosis } : {}),
        ...(args.changeIntent ? { changeIntent: clipChars(args.changeIntent, CHANGE_INTENT_MAX) } : {}),
    };
}

const INTENT_SOURCE = /^(description|kody-summary|task:\S{1,256})$/;
const nonEmpty = (s: string | undefined, max: number, fallback: string) => clipChars(s?.trim() ? s : fallback, max);

/**
 * The intent oracle on the PR (docs/runtime/intent-oracle.md): each stated
 * intent that failed (its first failed assertion), the assertions that held
 * of all checked, and each described change with its sentence. A rule-only
 * intent's lent assertions were never played: its described change is listed,
 * its assertions are not counted.
 */
/** The gate set the probe aside because the app answered 401/403: the intent oracle's own reason, or both sides refused it. */
const refusedByAuth = (p: ProbeVerdict) => p.verdict === 'inconclusive' && (p.reason === INTENT_AUTH_REFUSED || ['401', '403'].includes(handlerNotReachedStatus(p.reason) ?? ''));

function intentOf(state: ReportIntent['state'], probes: ProbeVerdict[]): ReportIntent {
    const mismatches: ReportIntent['mismatches'] = [];
    const described: ReportIntent['described'] = [];
    let assertions = 0;
    let held = 0;
    let authBlocked = 0;
    for (const p of probes) {
        for (const s of p.statedIntents ?? []) {
            if (!INTENT_SOURCE.test(s.source)) continue;
            if (!s.ruleOnly) {
                // A claim the app refused with 401/403 was not checked where the probe itself was set aside for that
                // refusal: it is counted apart, never as one that did not hold. Where the probe kept a verdict of its own
                // (main served the request: the PR's 401/403 is a regression), it stays among the claims checked.
                const blocked = s.authBlocked && refusedByAuth(p) ? s.authBlocked : 0;
                assertions += s.assertions - blocked;
                held += s.held;
                // Counted on the intent probe's own run only: a planned twin reads the same claim again.
                if (p.source === 'intent') authBlocked += blocked;
            }
            const failed = s.failures[0];
            const base = { probeId: clipChars(p.probeId || 'probe', 128), quote: nonEmpty(s.quote, 500, 'quoted sentence'), source: s.source };
            if (failed) {
                mismatches.push({
                    ...base,
                    request: nonEmpty(s.request ?? p.exercised ?? p.entryPoint, 256, 'request'),
                    assertion: nonEmpty(failed.assertion, 200, 'assertion'),
                    expected: nonEmpty(failed.expected, 200, 'expected'),
                    received: nonEmpty(failed.received, 200, 'received'),
                });
            } else if (p.verdict === 'described_change') {
                described.push({ ...base, entryPoint: clipChars(p.entryPoint || 'unknown', 512) });
            }
        }
    }
    return { state, assertions: Math.min(assertions, 1_000), held: Math.min(held, 1_000), ...(authBlocked ? { authBlocked: Math.min(authBlocked, 1_000) } : {}), mismatches: mismatches.slice(0, 20), described: described.slice(0, 20) };
}

/** The names the report's schema takes: one it refuses would lose the whole report. */
function undeliveredAccountsOf(names: string[] | undefined): Pick<RuntimeRunReport, 'undeliveredAccounts'> {
    const kept = (names ?? []).filter((n) => /^[a-z][a-z0-9_-]{0,31}$/.test(n)).slice(0, 64);
    return kept.length ? { undeliveredAccounts: kept } : {};
}

/** A PR boot the egress proxy stopped (bootFailure.deniedHosts): the hosts the check asks to approve. Never on a regression. */
function reportPrEgressDeniedOf(state: RunState, f: RunBootFailure | undefined): Pick<RuntimeRunReport, 'prEgressDenied'> {
    const denied = prEgressDeniedOf(state, f);
    return denied ? { prEgressDenied: denied } : {};
}

/** The boot failure's error line as the report carries it: one line, at most 300 characters. */
function bootErrorOf(f: RunBootFailure | undefined): Pick<RuntimeRunReport, 'bootError'> {
    const line = f?.errorLine?.replace(/[\r\n]+/g, ' ').trim().slice(0, 300);
    return f && line ? { bootError: { side: f.side, line } } : {};
}

/**
 * The entry points a Run decides on: the diff's, with each `unmapped:<file>`
 * the agent reached through a route (`via`) replaced by that route. The route
 * is then covered, or not, by the observer's log like any other; a file
 * the agent found no route for stays unmapped and uncovered.
 */
export function entryPointsWithRoutes(entryPoints: string[], planned: { entryPoint: string; via?: string; alsoVia?: string[] }[]): string[] {
    const routesOf = new Map<string, string[]>();
    for (const p of planned) {
        for (const file of p.via ? [p.via, ...(p.alsoVia ?? [])] : []) {
            const routes = routesOf.get(`unmapped:${file}`) ?? [];
            if (!routes.includes(p.entryPoint)) routes.push(p.entryPoint);
            routesOf.set(`unmapped:${file}`, routes);
        }
    }
    const out: string[] = [];
    for (const e of entryPoints) for (const id of routesOf.get(e) ?? [e]) if (!out.includes(id)) out.push(id);
    return out;
}

/**
 * Why each entry point could not be cleared: an undecided comparison or an
 * existing failure, else not reached (the Run stopped early) or no probe.
 * The report and the Run projection both carry it, so the PR comment and the
 * Run page say the same thing.
 */
export function uncoveredOf(
    probes: ProbeVerdict[],
    entryPoints: string[],
    stoppedEarly?: boolean,
    noProbeCause?: (entryPoint: string) => NoProbeCause | undefined,
    /** The checked service and port the planner said serves this entry point and no target covers (unreachableTargetOf). */
    unreachableTarget?: (entryPoint: string) => { service: string; port: number } | undefined,
    /** What the worker could not prepare of the probe planned for this entry point, so it never sent it (probeNotSentOf). */
    probeNotSent?: (entryPoint: string) => string | undefined,
    /** The probe role a planned probe carried (its spec's `role`), by probe id: the name only, never a value. */
    roleOf?: (probeId: string) => string | undefined,
    /** The planner's closed cause for declining this entry point (declinedCauseOf), carried only with planner_declined. */
    declinedCause?: (entryPoint: string) => CannotProveCause | undefined,
): Uncovered[] {
    return entryPoints.slice(0, 100).map((entryPoint) => {
        const probe = probes.find((p) => p.entryPoint === entryPoint && UNCOVERED_FROM_VERDICT[p.verdict]);
        const preExisting = probes.some((p) => p.entryPoint === entryPoint && p.verdict === 'pre_existing');
        // A probe planned for it that was never sent (main could not prepare it) is an undecided comparison with that cause, not "no probe".
        const notSent = !probe && !preExisting && !stoppedEarly ? probeNotSent?.(entryPoint)?.trim().slice(0, PROBE_NOT_SENT_MAX_CHARS) : undefined;
        const reason: Uncovered['reason'] = probe ? UNCOVERED_FROM_VERDICT[probe.verdict]! : preExisting ? 'pre_existing' : stoppedEarly ? 'not_reached' : notSent ? 'inconclusive' : 'no_probe';
        const blocker = reason === 'blocker' ? validBlocker(probe?.blocker) : undefined;
        const refusedOnly = reason === 'no_probe' && probes.some((p) => p.entryPoint === entryPoint && validationOnly(p));
        const declined = refusedOnly ? undefined : reason === 'no_probe' ? noProbeCause?.(entryPoint) : undefined;
        const unreachable = declined === 'planner_declined' ? unreachableTarget?.(entryPoint) : undefined;
        const cause = refusedOnly ? ('validation_only' as const) : unreachable ? ('target_not_exposed' as const) : declined;
        // Only with planner_declined: any other cause has its own words, and the planner's cause says nothing about it.
        const declinedWhy = cause === 'planner_declined' ? declinedCause?.(entryPoint) : undefined;
        // The gate's own refusal reason (a closed string it writes), never the planner's text: the status both sides refused with.
        const refused = reason === 'inconclusive' && probe ? handlerNotReachedStatus(probe.reason) : undefined;
        // 401 or 403 on every round of both sides.
        // Or an intent probe the PR's authentication refused before what its text describes (stated-intent.ts).
        // Never where the PR says the route needs no login and that claim failed: a role is not what is missing there.
        const noAuthClaimFailed = probes.some((p) => p.entryPoint === entryPoint && (p.statedIntents ?? []).some((s) => s.failures.length > 0 && claimsNoAuth(s.quote)));
        const unauthenticated = !noAuthClaimFailed && (refused === '401' || refused === '403' || (reason === 'inconclusive' && probe?.reason === INTENT_AUTH_REFUSED));
        // It carried a role: the credential was sent and refused, so the account is what to check.
        const refusedRole = unauthenticated && probe ? roleOf?.(probe.probeId) : undefined;
        // 404 or 405: the booted app does not serve a route the changed code declares.
        const notServed = refused === '404' || refused === '405';
        // The cell's own word for a browser round it could not play (a closed category, never the page's URL).
        const notPlayed = reason === 'inconclusive' && !refused ? probe?.browserRefusal : undefined;
        return { entryPoint: clipChars(entryPoint, 512), reason, ...(cause ? { noProbeCause: cause } : {}), ...(declinedWhy ? { declinedCause: declinedWhy } : {}), ...(unreachable ? { unreachableTarget: { service: unreachable.service, port: unreachable.port } } : {}), ...(unauthenticated ? { inconclusiveCause: 'not_authenticated' as const, ...(refusedRole && /^[a-z][a-z0-9_-]{0,31}$/.test(refusedRole) ? { refusedRole } : {}) } : {}), ...(notServed ? { inconclusiveCause: 'route_not_served' as const } : {}), ...(notPlayed ? { inconclusiveCause: 'browser_not_played' as const, browserRefusal: notPlayed } : {}), ...(notSent ? { inconclusiveCause: 'probe_not_sent' as const, probeNotSent: notSent } : {}), ...(blocker ? { blocker } : {}) };
    });
}

/**
 * The entry points of the PR this Run answers for, and the changed files another environment of the repository tests
 * (RuntimeRunRequested.environment.filesOfOtherEnvironments) that no check of this one touched. A file a planned probe
 * names stays here, whatever became of the probe, as does a route: two files can declare one. When nothing else is
 * left every file stays: a Run never ends with no path of its own because of a scope. `untestedDependencies` are the changed
 * lockfiles and Dockerfiles no check touched, which are no entry point: they follow the same rule and are named with the rest.
 */
export function ownEntryPoints(
    entryPoints: string[],
    probed: ReadonlySet<string>,
    others: readonly FileOfOtherEnvironment[] | undefined,
    untestedDependencies: readonly string[] = [],
): { own: string[]; ofOthers: FileOfOtherEnvironment[] } {
    const owner = new Map((others ?? []).map((f) => [`unmapped:${f.path}`, f]));
    const own = entryPoints.filter((e) => probed.has(e) || !owner.has(e));
    if (!own.length) return { own: entryPoints, ofOthers: [] };
    const left = [...entryPoints.filter((e) => !probed.has(e)), ...untestedDependencies.map((file) => `unmapped:${file}`)];
    return { own, ofOthers: [...new Set(left)].filter((e) => owner.has(e)).map((e) => owner.get(e)!) };
}

/**
 * The changed files no probe covers (`unmapped:<file>`, no_probe) that belong to a compose service this environment did not
 * boot: the cause is the service, not the planner. Longest source root wins and a booted service sharing it means no claim
 * (notBootedServiceOf). Applied after the verdict, so it never changes what the gate decided. Without the setup's services
 * (an older record) nothing changes.
 */
export function attributeToNotBootedServices(uncovered: Uncovered[], services: readonly SetupService[] | undefined, booted: readonly string[]): Uncovered[] {
    if (!services?.length) return uncovered;
    return uncovered.map((u) => {
        if (u.reason !== 'no_probe' || !u.entryPoint.startsWith('unmapped:')) return u;
        if (u.noProbeCause === 'validation_only' || u.noProbeCause === 'target_not_exposed') return u;
        const service = notBootedServiceOf(u.entryPoint.slice('unmapped:'.length), services, booted);
        if (!service) return u;
        // The service is the cause now: the planner's cause for declining it no longer applies.
        const { declinedCause: _declined, ...rest } = u;
        return { ...rest, noProbeCause: 'service_not_booted' as const, notBootedService: service };
    });
}

/**
 * Why the probe planned for `entryPoint` (the planner's label) was never sent: main's round could not prepare it (a role or
 * the recipe's login the worker could not read, a given request that did not answer 2xx), as the replay recorded it on the
 * gate step (`given`). The gate leaves such a probe inconclusive, and its coverage `unmapped` since no request was observed,
 * so without this its entry point would read as one no probe was planned for. A PR-only failure is the gate's to decide.
 * The text is the worker's own (probe-roles.ts, given.ts): it names a field, a variable or a request, never a value.
 */
export function probeNotSentOf(planned: readonly { entryPoint: string; probe: { id: string } }[], steps: readonly Pick<GateStep, 'probeId' | 'side' | 'given'>[], entryPoint: string): string | undefined {
    for (const p of planned) {
        if (p.entryPoint !== entryPoint) continue;
        const failed = steps.find((s) => s.probeId === p.probe.id && s.side === 'base' && s.given)?.given?.trim();
        if (failed) return clipChars(failed, PROBE_NOT_SENT_MAX_CHARS);
    }
    return undefined;
}

/**
 * Why the plan left `entryPoint` (an entry point id or `unmapped:<file>`) with no probe: the planner's own
 * "<file>: <why>" line in cannotProve (it declined), else no valid plan, else exploring that ended with no probe,
 * else a plan with none. Never the planner's text: the report carries only the closed cause.
 */
export function noProbeCauseOf(plan: { probes: unknown[]; rejected: { reason: string }[]; cannotProve: string[]; explored: number }, entryPoint: string): NoProbeCause | undefined {
    if (plan.probes.length) return undefined;
    if (plan.cannotProve.some((line) => lineCovers(line, entryPoint))) return 'planner_declined';
    if (plan.rejected.some((r) => r.reason.startsWith('plan: the agent submitted no valid plan'))) return 'plan_failed';
    return plan.explored > 0 ? 'explored_no_probe' : 'no_probe_submitted';
}

/**
 * The service and port the plan says serve `entryPoint` where no target reaches, when the Run's own facts back it up:
 * the service is one of the machines' booted compose services and the recipe does not already expose that port.
 * The planner's text about it is never read.
 */
export function unreachableTargetOf(
    plan: { unreachable?: UnreachableTarget[] },
    entryPoint: string,
    env: { booted: readonly string[]; exposed: readonly { service: string; port: number }[] },
): { service: string; port: number } | undefined {
    const mine = (plan.unreachable ?? []).filter((u) => u.entryPoint === entryPoint);
    const kept = validUnreachableTargets(mine, env)[0];
    return kept ? { service: kept.service, port: kept.port } : undefined;
}

/** What the comment and the page may name: a variable name only, never a value (run-report.ts UncoveredSchema). */
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const SUGGESTION_ID = /^[A-Za-z0-9_-]{1,128}$/;

function validBlocker(b: (ProbeVerdict['blocker'] & { cause?: string }) | undefined): Uncovered['blocker'] {
    if (!b || !(BLOCKER_KINDS as readonly string[]).includes(b.kind)) return undefined;
    const cause = (BOOT_BLOCKER_CAUSES as readonly string[]).includes(b.cause ?? '') ? (b.cause as BootBlockerCause) : undefined;
    return { kind: b.kind, ...(b.kind === 'missing_env' && b.name && ENV_NAME.test(b.name) ? { name: b.name } : {}), ...(cause ? { cause } : {}) };
}

/**
 * The structured cause of a boot the cell reported blocked: the first blocker
 * the catalog classifies (deterministic rules), as a report kind and,
 * for missing_env, the variable it names. The catalog's own kinds that the
 * report does not know (not_ready) read as unknown.
 */
export function bootBlockerOf(blockers: BlockerInput[], buildStateEvictedAt?: string, coldBuildTimedOut?: boolean): { kind: BlockerKind; name?: string; cause?: BootBlockerCause } | undefined {
    const first = blockers[0];
    if (!first) return undefined;
    const c = classifyBlocker({ kind: first.kind, signature: first.signature, message: first.message, ...(first.bundle ? { bundle: first.bundle } : {}) });
    const kind: BlockerKind = (BLOCKER_KINDS as readonly string[]).includes(c.kind) ? (c.kind as BlockerKind) : 'unknown';
    const name = kind === 'missing_env' ? c.signature.replace(/^missing_env:/, '') : undefined;
    // A boot that outlived its wait is no machine out of resources (demo-calcom#2 said so); one whose build
    // ran cold because the cell had evicted the environment's build state says that instead.
    const timedOut = first.signature === 'boot_timeout';
    const cause: BootBlockerCause | undefined = timedOut ? (buildStateEvictedAt ? 'build_state_evicted' : coldBuildTimedOut ? 'pr_build_cold_timeout' : 'boot_timeout') : undefined;
    return { kind, ...(name && ENV_NAME.test(name) ? { name } : {}), ...(cause ? { cause } : {}) };
}

/**
 * The signatures the cell or the hub sets about itself: a Kodus step of the
 * claim, the cell or its connection gone, the cell's own disk watchdog, the
 * builder dying outside the build's steps, or no room or size to place the
 * claim. The PR's code cannot produce any of them; it can write any log line,
 * exit with any code, use any memory or disk and take any time.
 */
const CELL_FAULT_SIGNATURES: ReadonlySet<string> = new Set([
    // Kodus's own steps of a claim (blockers/rules/declared.ts PLATFORM_STEPS), and the cell's agent.
    'org_key',
    'claim_keys',
    'claim_network',
    'create_workload',
    'create_observer',
    'restore_workload',
    'repo_source',
    'repo_fetch',
    'repo_upload',
    // A submodule the recipe lists: its download (an unreachable URL or a pin the forge does not serve says so in the
    // message), the token the product could not mint for it, a cell too old to fetch it. Never a regression (dev 2026-12-17:
    // a 404 on the PR's submodule was published as "1 regression").
    'submodule_fetch',
    'submodule_unavailable',
    'submodules_unsupported',
    // A cell too old for the commits of a SHA-256 repository: nothing was sent to it.
    'sha256_commits_unsupported',
    // The worker's staging of a repository the hub serves (an org's personal token stays in the product): its ticket expired, or the product, the forge or the store failed.
    'source_unavailable',
    'source_expired',
    'workdir',
    'egress_policy',
    'guest_agent',
    'claim_ready_refused',
    'resource_cleanup_pending',
    'resource_enforcement_unavailable',
    'sql_provision_failed',
    // The image the cell builds and loads: a builder that ended with no step failed, a load the host refused.
    'builder_failed',
    'image_load',
    // The cell itself: lost, unavailable, its disk under the floor for every claim.
    'cell_lost',
    'cell_unavailable',
    'cell_disk_full',
    // The hub's placement and admission: no cell, no room, no size, no minutes.
    'no_capacity',
    'org_capacity',
    'machine_minutes_exhausted',
    'size_unavailable',
    'memory_unavailable',
    'isolation_unavailable',
    'backend_unavailable',
    'host_unavailable',
    'admission_deadline',
    'environment_not_prepared',
    'build_state_evicted',
]);

/** One blocker the cell or the hub declared about itself: its signature alone, never the text it carries. */
const isCellFault = (b: BlockerInput, buildStateEvictedAt: string | undefined) =>
    CELL_FAULT_SIGNATURES.has(b.signature) ||
    // A boot that outlived its wait while building cold, because the cell had evicted the environment's build state.
    (b.signature === 'boot_timeout' && !!buildStateEvictedAt);

/**
 * A PR side that did not boot, while the base did, for a cause outside the
 * PR's control: every blocker of the side is one the cell or the hub declared
 * about itself (CELL_FAULT_SIGNATURES), or a boot that timed out building
 * cold on a build state the cell evicted. Such a boot is never a finding
 * against the PR; its paths stay untested with that cause.
 *
 * Anything else is the PR's (pr_destabilizes_machine): the PR's build and
 * service output, the reason the cell quotes from it, an exit code, memory or
 * disk the workload used at the machine size the base booted with, and the
 * time it took. The PR writes or drives all of those, so a line such as
 * "JavaScript heap out of memory" or "ECONNREFUSED" never excuses it
 * (s1-security-crosscut S1-01).
 */
export function infraBootBlocker(side: { blockers: BlockerInput[]; buildStateEvictedAt?: string }): boolean {
    return side.blockers.length > 0 && side.blockers.every((b) => isCellFault(b, side.buildStateEvictedAt));
}

/**
 * A PR side whose boot outlived its wait while its images were still building,
 * when the base started from prepared images (the environment's template, no
 * build): the sides did not do comparable work, so the elapsed time measures
 * Kody's build cache, not the pull request. Decided only by records the cell,
 * the hub and the worker keep: the blocker is a boot_timeout (every blocker of
 * the side), the cell's claim.progress said a build step was running when the
 * wait ran out (`buildingAtTimeout`), and the base ran no build (`baseBuilt`
 * false). A PR that finished building and then hung, or never became healthy,
 * or whose base built as well, stays the PR's; and no text the PR wrote (a log
 * line, an exit message) enters: only a signature and two flags (S1-01).
 */
export function coldBuildTimeout(side: { blockers: BlockerInput[]; buildingAtTimeout?: boolean }, opts: { baseBuilt: boolean }): boolean {
    return (
        !opts.baseBuilt &&
        side.buildingAtTimeout === true &&
        side.blockers.length > 0 &&
        side.blockers.every((b) => b.signature === 'boot_timeout')
    );
}

/**
 * could_not_boot is written only when the base's boot is blocked (run-orchestrator.ts): its cause is the uncovered paths'
 * blocker, else the boot failure's own kind (a PR with no behavior entry point, such as a dependency-only change, has no
 * uncovered path to carry it). The blocker's cause comes from the same source as its kind: a boot that outlived its wait
 * is kind resources, and without its cause the comment said the machine ran out of resources (bootBlockerOf).
 */
function bootFailureOf(state: RunState, uncovered: Uncovered[], boot?: RunBootFailure): Pick<RuntimeRunReport, 'bootFailure'> {
    const blocker = uncovered.find((u) => u.reason === 'blocker' && u.blocker)?.blocker;
    const kind = blocker?.kind ?? boot?.kind;
    if (state !== 'could_not_boot' || !kind) return {};
    const cause: BootBlockerCause | undefined = blocker ? blocker.cause : boot?.signature === 'boot_timeout' ? 'boot_timeout' : undefined;
    // Both sides came up; the cell had no prepared image of the environment (run-orchestrator.ts).
    if (boot?.signature === 'environment_not_prepared') return { bootFailure: { failsOnBase: false, kind, needsSetup: true } };
    return { bootFailure: { failsOnBase: true, kind, ...(cause ? { cause } : {}), ...(boot?.alias ? { alias: boot.alias } : {}), ...(boot?.phases?.length ? { phases: boot.phases.slice(0, 8) } : {}) } };
}

/** Every entry point of a member's PR the recipe does not boot: not tested, and never matched against another service. */
export function uncoveredByMemberNotBooted(entryPoints: string[], alias: string): Uncovered[] {
    return entryPoints.slice(0, 100).map((entryPoint) => ({ entryPoint: clipChars(entryPoint, 512), reason: 'blocker' as const, blocker: { kind: 'other_repo' as const, alias } }));
}

/** Every entry point of a Run whose base could not boot: not tested, because of that blocker. */
export function uncoveredByBoot(entryPoints: string[], blocker: { kind: BlockerKind; name?: string; cause?: BootBlockerCause } | undefined): Uncovered[] {
    return entryPoints.slice(0, 100).map((entryPoint) => ({ entryPoint: clipChars(entryPoint, 512), reason: 'blocker' as const, ...(validBlocker(blocker) ? { blocker: validBlocker(blocker)! } : {}) }));
}

/** Every entry point inconclusive with no cause the developer can act on: nothing was compared (the sides ran on different cell bases). */
export function uncoveredNotCompared(entryPoints: string[]): Uncovered[] {
    return entryPoints.slice(0, 100).map((entryPoint) => ({ entryPoint: clipChars(entryPoint, 512), reason: 'inconclusive' as const }));
}

const withSide = (side: 'base' | 'pr', o: Observed | undefined) => (o ? { [side]: o } : {});
