import { coverageOf, diffRefOf } from '@libs/runtime/entry-points';
import { isTestFile } from '@libs/runtime/entry-points/no-effect';
import { exercisedOf } from '@libs/runtime/probe/exercised';
import {
    baseUnstableFields,
    browserStepKindsOf,
    decideIntendedChange,
    leafSpelledByDiff,
    decideNewEndpoint,
    decideNewQueryParam,
    decideDescribedAcceptance,
    decideDescribedAdditions,
    decideDescribedRefusal,
    browserIntentChecksFor,
    clearsServerError,
    decideBrowserIntent,
    readsOfPage,
    decideStatedIntent,
    refusedForAnotherReason,
    leavesOfFinding,
    ownIntentCheckFor,
    routeFailedFor,
    sameHttpRequest,
    statedIntentChecksFor,
    NORMALIZER_VERSION,
    probeKeyOf,
    StabilityRecord,
    stabilityPolicyFor,
    type StatedIntentCheck,
    type StatedIntentResult,
} from '@libs/runtime/gate';
import type { IntentProbe } from '@libs/runtime/contracts/run-plan';
import type { Probe } from '@libs/runtime/probe';
import { kindOf, ProbeVerdict } from '@libs/runtime/run';
import type { LeafChangeSet } from '@libs/runtime/run/leaf-changes';
import { redactPatterns } from '@libs/runtime/redaction';

import { redactCanaries } from '../canary/canary';
import type { StabilityOutcome } from './ports';
import { browserRefusalOf } from './probe-fields';
import { probeProofOf } from './probe-proof';
import { exitedNoteOf } from './unreachable';
import { replayProbe, replaySequence, type RoundOut } from './replay';
import {
    givenWithRunIdentity,
    skewedByIdentity,
    usesRunIdentity,
    withRunIdentity,
} from './run-identity';
import { playKeptChecks } from './kept-checks';
import { entryPointsWithRoutes } from './report';
import { phase, routeFilesOf, runEvidence } from './run-helpers';
import type { ReadySides, RunScope, TestedRun } from './run-orchestrator';

// The replay of a Run's probes, moved out of run-orchestrator.ts without a change: the planned probes, the repository's
// kept checks and the intent probes. Step names and their order are the replay's identity (DBOS). The unreachable cutoff adds the step
// `uncovered:unreachable` (run-orchestrator.ts) and makes a Run's later steps depend on it, so this release needs a new RUNTIME_RELEASE_VERSION
// (docs/runtime/run-path.md, section 5).

/** An undecided probe says which side's service exited after its reset, with its code (unreachable.ts); a decided one says what it decided. */
const reasonNamingExit = (reason: string, verdict: string, steps: Parameters<typeof exitedNoteOf>[0], clean: (text: string) => string): string => {
    const note = verdict === 'inconclusive' ? exitedNoteOf(steps, clean) : undefined;
    return note ? `${note}; ${reason}` : reason;
};

/**
 * The intent a finding starts with. Every one starts unintended; only the diff that spells it out, a server error of main
 * that is gone, or the intent classifier later on can downgrade it.
 */
function firstIntentOf(decision: { verdict: string; intendedChange?: unknown }, steps: Parameters<typeof clearsServerError>[0]): Pick<ProbeVerdict, 'intent' | 'recovered'> {
    if (decision.verdict !== 'finding') return { intent: undefined };
    if (clearsServerError(steps)) return { intent: 'intended', recovered: true };
    return { intent: decision.intendedChange ? 'intended' : 'unintended' };
}

const withFirstBaseRound = (out: RoundOut | undefined) => (out ? { firstBaseRound: out } : {});

/** A probe's first base round played ahead, when it ran on the claim, image and snapshot the replay uses. */
function firstBaseRoundOf(run: RunScope, ready: ReadySides, index: number): RoundOut | undefined {
    const ahead = run.firstBaseRounds;
    if (!ahead || ahead.claimId !== ready.base.claimId || ahead.imageId !== ready.pinnedImageId || ahead.roundSnapshotId !== ready.rounds.base) return undefined;
    return ahead.rounds[index];
}

/**
 * Each planned probe on both sides, in plan order: its gate decision, and what it covered from the observer's request log.
 * `keptChecks`: how many of the repository's kept checks play after them; the phase event carries it so the Run page counts
 * every check the test plans to send, not the plan's alone.
 */
export async function replayProbes(run: RunScope, ready: ReadySides, t: TestedRun, behavior: TestedRun['entryPoints'], securityOf: (claimId: string) => Promise<string | undefined>, keptChecks = 0): Promise<void> {
    const { deps, req, canaries, ctx } = run;
    const { plan } = t;
    await phase(deps, req, 'replay', {
        probes: plan.probes.length,
        keptChecks,
        explored: plan.explored,
        exploreFailed: run.tally.exploreFailed,
        viaRoutes: plan.probes.filter((p) => p.via).length,
        cannotProve: plan.cannotProve.length,
    });
    ctx.steps = t.allSteps;
    // A changed file with no route of its own is tested through the route the agent says reaches it.
    t.verdictEntryPoints = entryPointsWithRoutes(behavior.map((e) => e.id), plan.probes);
    const diffRefFor = (entryPoint: string, via: string | undefined): Pick<ProbeVerdict, 'diffRef'> => {
        const diffRef = diffRefOf({ entryPoint, via, entryPoints: t.entryPoints, files: req.diff });
        return diffRef ? { diffRef } : {};
    };
    // The probes' stability history (ADR-050): read once, in one step, before the first replay.
    const scope = { orgId: req.organizationId, environmentId: req.environment.environmentId };
    const keys = plan.probes.map((p) => probeKeyOf(p.probe.spec, p.given));
    const wanted = [...new Set(keys.filter((k): k is string => !!k))].sort();
    const stability = deps.stability;
    const history: Record<string, StabilityRecord[]> = stability && wanted.length ? await deps.step('stability:read', () => stability.read(scope, wanted)) : {};
    const outcomes: StabilityOutcome[] = [];
    const policies = plan.probes.map((_, index) => stabilityPolicyFor(keys[index] ? (history[keys[index]!] ?? []) : []));
    // In plan order, each probe decided on its own rounds as before; a side the current probe no longer needs starts the
    // next probe's rounds meanwhile (replay.ts replaySequence). Its span is the wait for each probe's result, which can
    // include rounds of the next probe: named apart from runtime.run.replay (one probe's own replay, kept checks and intent).
    const replays = replaySequence(
        plan.probes.map((planned, index) => ({
            run: { runId: req.runId, attempt: req.attempt },
            index,
            // As the first base round played it: the base claim's identity, the same probe on both sides (S-36).
            probe: withRunIdentity(planned.probe, ready.base.identity),
            assertions: planned.assertions,
            ...(planned.given ? { given: givenWithRunIdentity(planned.given, ready.base.identity) } : {}),
            securityOf,
            claims: { base: ready.base.claimId, pr: ready.pr.claimId },
            pinnedImageId: ready.pinnedImageId,
            readyAt: ready.readyAt,
            rounds: ready.rounds,
            env: deps.env,
            step: deps.step,
            ...(deps.cancellationSignal ? { cancellation: deps.cancellationSignal } : {}),
            ...(deps.sleep ? { sleep: deps.sleep } : {}),
            ...(run.deadlineAt !== undefined ? { deadlineAt: run.deadlineAt, now: () => deps.now().getTime() } : {}),
            canaries,
            ...(run.roles ? { roles: run.roles } : {}),
            ...(req.environment.ready ? { ready: req.environment.ready } : {}),
            ...(deps.evidence ? { evidence: runEvidence(deps, req, 'probe') } : {}),
            ...withFirstBaseRound(firstBaseRoundOf(run, ready, index)),
            stability: policies[index],
        })),
        { prior: [...t.allSteps] },
    );
    for (const [index, planned] of plan.probes.entries()) {
        const key = keys[index];
        const policy = policies[index];
        const read = await run.span('runtime.run.replay.sequence')(() => replays.next());
        const replayed = read.done ? undefined : read.value;
        if (!replayed) break;
        const { steps, lanes, responseDiff, statusChange, sameClientError } = replayed;
        // A side that never answered after its resets: no verdict of this probe, none of the next ones; the Run says which side.
        if (replayed.unreachable) {
            t.allSteps.push(...steps);
            t.unreachable = replayed.unreachable;
            break;
        }
        // A probe sent the base's drawn identity on a Run whose sides do not share one: its result never enters the history.
        const skewed = !!ready.identityMismatch && usesRunIdentity(planned.probe);
        // One settled by an earlier probe's rounds played none of its own: nothing to learn about its stability.
        if (key && !skewed && steps.length > 0) {
            outcomes.push({
                probeKey: key,
                probeIndex: index,
                normalizerVersion: NORMALIZER_VERSION,
                unstableFields: baseUnstableFields(steps),
                verdict: replayed.decision.verdict,
                baseRounds: steps.filter((x) => x.side === 'base').length,
                prRounds: steps.filter((x) => x.side === 'pr').length,
            });
        }
        t.allSteps.push(...steps);
        // What the probe covered comes from the observer's request log on both
        // sides, never from the label the agent wrote.
        const proof = probeProofOf(steps, planned.probe.id, ready);
        const entryPoint = coverageOf(planned.entryPoint, t.verdictEntryPoints, steps, replayed.decision.verdict, { prCrashed: kindOf(proof.pr) === 'app_crashed' });
        // A route the diff adds that main answers as absent is new behavior, not a regression (decideNewEndpoint).
        const addedByDiff = t.entryPoints.some((e) => e.id === entryPoint && e.added === true);
        const added = decideNewEndpoint(replayed.decision, steps, { addedByDiff });
        // A difference the diff's own lines spell out is the PR's intended change, never a regression (decideIntendedChange):
        // only lines of the file the covered route is declared in, never the agent's mapping (via) nor any other file.
        const spelled = decideIntendedChange(added, steps, {
            diff: req.diff,
            reachableFiles: routeFilesOf(t.entryPoints, entryPoint),
            ...(planned.probe.spec.kind === 'browser' ? { browserStepKinds: browserStepKindsOf(planned.probe.spec.steps) } : {}),
        });
        // Rules that need the PR's description beside its diff (they never lean on the intent author's turn, which may fail):
        // a query parameter main never read (decideNewQueryParam), a refusal the diff spells and the text states
        // (decideDescribedRefusal), an answer that only gains what the diff adds and the text names (decideDescribedAdditions),
        // a request main refused that the PR serves for the `key: value` the text names (decideDescribedAcceptance).
        const description = [req.pullRequest.title, req.pullRequest.description].filter(Boolean).join('\n');
        const reachableFiles = routeFilesOf(t.entryPoints, entryPoint);
        const intended =
            planned.probe.spec.kind === 'http'
                ? decideDescribedAcceptance(
                      decideDescribedAdditions(
                          decideDescribedRefusal(
                              decideNewQueryParam(spelled, steps, { diff: req.diff, reachableFiles, request: planned.probe.spec.path, description }),
                              steps,
                              { diff: req.diff, reachableFiles, description },
                          ),
                          steps,
                          { diff: req.diff, description },
                      ),
                      steps,
                      { diff: req.diff, description, request: { path: planned.probe.spec.path, body: planned.probe.spec.body } },
                  )
                : spelled;
        const decision = skewedByIdentity(intended, planned.probe, ready.identityMismatch);
        const intendedChange = decision.intendedChange?.map((c) => ({ ...c, base: redactPatterns(c.base).text, pr: redactPatterns(c.pr).text }));
        // What was sent, from the typed spec: shown on the comment and the page, never coverage.
        const exercised = exercisedOf(planned.probe.spec);
        t.verdicts.push({
            probeId: planned.probe.id,
            entryPoint,
            ...(exercised ? { exercised } : {}),
            ...(planned.via && entryPoint === planned.entryPoint ? { via: planned.via, ...(planned.alsoVia?.length ? { alsoVia: planned.alsoVia } : {}) } : {}),
            verdict: decision.verdict,
            findingKind: decision.findingKind,
            ...firstIntentOf(decision, steps),
            reason: reasonNamingExit(intendedChange ? redactPatterns(decision.reason).text : decision.reason, decision.verdict, steps, (text) => redactCanaries(redactPatterns(text).text, canaries)),
            ...(intendedChange ? { intendedChange } : {}),
            differingFields: decision.differingFields,
            ...(decision.coldStart?.length ? { coldStart: decision.coldStart } : {}),
            ...(browserRefusalOf(steps) ? { browserRefusal: browserRefusalOf(steps) } : {}),
            normalizerVersion: NORMALIZER_VERSION,
            stabilityPolicy: policy.snapshot,
            baseStepIds: steps.filter((x) => x.side === 'base').map((x) => x.stepId),
            prStepIds: steps.filter((x) => x.side === 'pr').map((x) => x.stepId),
            proof,
            ...(lanes ? { lanes } : {}),
            ...(responseDiff ? { responseDiff } : {}),
            ...(statusChange ? { statusChange } : {}),
            ...(sameClientError ? { sameClientError } : {}),
            ...leafChangesOf(
                leavesOfFinding(decision, steps, (text) => redactCanaries(redactPatterns(text).text, canaries), leafSpelledByDiff({ diff: req.diff, reachableFiles: routeFilesOf(t.entryPoints, entryPoint) })),
            ),
            ...diffRefFor(entryPoint, planned.via && entryPoint === planned.entryPoint ? planned.via : undefined),
        });
        deps.metrics.recordVerdict(decision.verdict, { orgId: req.organizationId });
    }
    // Nothing is running between two results: this only closes the sequence.
    await replays.return(undefined);
    if (stability && outcomes.length) await deps.step('stability:record', () => stability.record({ ...scope, runId: req.runId }, outcomes));
}

/**
 * The repository's kept checks (docs/runtime/kept-checks.md), after the plan's
 * probes and before intent: the same replay as a planned probe, at the indexes
 * after the plan's, so their rounds have step ids of their own. Their findings
 * go through intent like any other.
 */
export async function replayKeptChecks(run: RunScope, ready: ReadySides, t: TestedRun, securityOf: (claimId: string) => Promise<string | undefined>): Promise<void> {
    const { deps, req, canaries } = run;
    await playKeptChecks({
        req,
        deps,
        base: ready.base,
        ...(ready.identityMismatch ? { identityMismatch: ready.identityMismatch } : {}),
        firstIndex: t.plan.probes.length,
        verdictEntryPoints: t.verdictEntryPoints,
        reachableFilesOf: (entryPoint: string) => routeFilesOf(t.entryPoints, entryPoint),
        proofOf: (steps, probeId) => probeProofOf(steps, probeId, ready),
        played: t.kept,
        replay: (probe, index, o) =>
            run.span('runtime.run.replay')(() =>
                replayProbe({
                    run: { runId: req.runId, attempt: req.attempt },
                    index,
                    probe,
                    ...(o.assertions ? { assertions: o.assertions } : {}),
                    ...(o.given ? { given: o.given } : {}),
                    securityOf,
                    claims: { base: ready.base.claimId, pr: ready.pr.claimId },
                    pinnedImageId: ready.pinnedImageId,
                    readyAt: ready.readyAt,
                    rounds: ready.rounds,
                    env: deps.env,
                    step: deps.step,
                    ...(deps.cancellationSignal ? { cancellation: deps.cancellationSignal } : {}),
                ...(deps.sleep ? { sleep: deps.sleep } : {}),
                ...(run.deadlineAt !== undefined ? { deadlineAt: run.deadlineAt, now: () => deps.now().getTime() } : {}),
                    canaries,
                    ...(run.roles ? { roles: run.roles } : {}),
                    ...(req.environment.ready ? { ready: req.environment.ready } : {}),
                    ...(deps.evidence ? { evidence: runEvidence(deps, req, 'probe') } : {}),
                    prior: [...t.allSteps],
                    stability: o.stability,
                }),
            ),
        onUnreachable: (u, steps) => {
            t.allSteps.push(...steps);
            t.unreachable = u;
        },
        onVerdict: (verdict, steps) => {
            t.allSteps.push(...steps);
            t.verdicts.push(verdict);
            deps.metrics.recordVerdict(verdict.verdict, { orgId: req.organizationId });
        },
    });
}

/** The request an intent probe sent, as the comment names it: method, path and body, redacted and cut. */
function intentRequestOf(p: Probe): string {
    if (p.spec.kind === 'browser') {
        const first = p.spec.steps[0];
        return first && 'goto' in first ? `page ${redactPatterns(first.goto.split(/[?#]/)[0]).text.slice(0, 250)}` : p.id;
    }
    if (p.spec.kind !== 'http') return p.id;
    const text = `${p.spec.method} ${p.spec.path}${p.spec.body ? ` ${p.spec.body}` : ''}`;
    const clean = redactPatterns(text).text.replace(/\s+/g, ' ');
    return clean.length > 256 ? `${clean.slice(0, 255)}…` : clean;
}

const cleanStatedIntents = (results: StatedIntentResult[], request: string) =>
    results.map(({ rounds: _rounds, ...r }) => ({
        ...r,
        quote: redactPatterns(r.quote).text,
        request,
        failures: r.failures.map((f) => ({ assertion: redactPatterns(f.assertion).text, expected: redactPatterns(f.expected).text, received: redactPatterns(f.received).text })),
    }));

const checkOf = (p: IntentProbe): StatedIntentCheck => ({ probeId: p.probe.id, intent: p.intent, assertions: p.intentAssertions });

/** A header that carries a credential (a bearer, a cookie, an API key or token). */
const CREDENTIAL_HEADER = /^(?:authorization|proxy-authorization|cookie)$|token|api[-_]?key|auth/i;

/**
 * The probe was sent with a declared role or a credential header: a 401/403 to it is the app refusing that credential
 * (stated-intent.ts). Read for an intent probe only: a planned twin pairs with one whatever its role, and a failure
 * there would list a mismatch beside the intent probe's not tested.
 */
export const carriesCredential = (p: Probe): boolean =>
    p.spec.kind === 'http' && (p.spec.role !== undefined || Object.keys(p.spec.headers ?? {}).some((name) => CREDENTIAL_HEADER.test(name)));

/**
 * The intent probes (docs/runtime/intent-oracle.md), after the plan's probes
 * and the kept checks. One whose request a planned probe already sent is not
 * played again: its assertions are read on that probe's PR rounds and may
 * only explain its difference (a `described_change`), never hide its
 * regression. Every other one is replayed like a planned probe, at the indexes
 * after the plan's and the kept checks', with the default stability policy
 * and never written to the history; a failed assertion makes it an
 * `intent_mismatch`, which never fails the check. A rule-only intent (its
 * request needs data made first) is never played: it only lends its
 * assertions to the planned probes of its route, below.
 */
export async function replayIntentProbes(run: RunScope, ready: ReadySides, t: TestedRun, securityOf: (claimId: string) => Promise<string | undefined>): Promise<void> {
    const { deps, req, canaries } = run;
    if (!t.intentProbes.length && !t.intentRules.length && !t.browserIntents.length) return;
    if (t.intentProbes.length) await phase(deps, req, 'intent_probes', { probes: t.intentProbes.length });
    const firstIndex = t.plan.probes.length + (req.keptChecks?.length ?? 0);
    const policy = stabilityPolicyFor([]);
    const reworded: Array<{ at: number; read: (failed: ReadonlySet<string>, unplayed: ReadonlySet<string>) => void }> = [];
    // Counted once, with the verdict it ends on.
    const count = (at: number) => deps.metrics.recordVerdict(t.verdicts[at].verdict, { orgId: req.organizationId });
    // An intent probe whose assertions failed on its own request: its route lends no value-dependent refusal (kr-shop #44).
    const failedSoFar = () => new Set(t.verdicts.filter((v) => v.source === 'intent' && v.statedIntents?.some((r) => r.failures.length > 0)).map((v) => v.probeId));
    /** The probe the Run stopped at and the ones after it: sentences it never checked. */
    const fromHere = (i: number): ReadonlySet<string> => new Set(t.intentProbes.slice(i).map((p) => p.probe.id));
    let unplayed: ReadonlySet<string> = new Set();
    const readAgain = (unplayed: ReadonlySet<string>) => {
        const failed = failedSoFar();
        for (const { at, read } of reworded) {
            read(failed, unplayed);
            count(at);
        }
        return failed;
    };
    // What this PR answered to the requests played before these ones, by route: it tells a wrong request from a promise not kept.
    const answeredOnRoute = new Map<string, Array<{ base: number; pr: number }>>();
    for (const { entryPoint, statusChange } of t.verdicts) if (statusChange) answeredOnRoute.set(entryPoint, [...(answeredOnRoute.get(entryPoint) ?? []), statusChange]);
    for (const [i, ip] of t.intentProbes.entries()) {
        // A request the plan already sent is read on that probe's rounds (below), not played again.
        if (t.plan.probes.some((p) => sameHttpRequest(p.probe, ip.probe))) continue;
        const check = checkOf(ip);
        const probe = withRunIdentity(ip.probe, ready.base.identity);
        const replayed = await run.span('runtime.run.replay')(() =>
            replayProbe({
                run: { runId: req.runId, attempt: req.attempt },
                index: firstIndex + i,
                probe,
                // The sign-in or the data its planned request was sent with (planner/intent-author.ts servedRoutesOf).
                ...(ip.given ? { given: givenWithRunIdentity(ip.given, ready.base.identity) } : {}),
                intent: [check],
                securityOf,
                claims: { base: ready.base.claimId, pr: ready.pr.claimId },
                pinnedImageId: ready.pinnedImageId,
                readyAt: ready.readyAt,
                rounds: ready.rounds,
                env: deps.env,
                step: deps.step,
                ...(deps.cancellationSignal ? { cancellation: deps.cancellationSignal } : {}),
                ...(deps.sleep ? { sleep: deps.sleep } : {}),
                ...(run.deadlineAt !== undefined ? { deadlineAt: run.deadlineAt, now: () => deps.now().getTime() } : {}),
                canaries,
                ...(run.roles ? { roles: run.roles } : {}),
                ...(req.environment.ready ? { ready: req.environment.ready } : {}),
                ...(deps.evidence ? { evidence: runEvidence(deps, req, 'probe') } : {}),
                prior: [...t.allSteps],
                stability: policy,
            }),
        ).catch((e: unknown) => {
            // The Run stops here (its time ended) and ends with what was decided: what waits is read again now. A sentence
            // never checked may have failed, so on its route a reworded message is neither explained nor a regression.
            readAgain(fromHere(i));
            throw e;
        });
        const { steps, lanes, responseDiff, statusChange } = replayed;
        t.allSteps.push(...steps);
        // A side that never answered after its resets: no verdict of this probe, none of the next ones.
        if (replayed.unreachable) {
            t.unreachable = replayed.unreachable;
            unplayed = fromHere(i);
            break;
        }
        const proof = probeProofOf(steps, ip.probe.id, ready);
        const entryPoint = coverageOf(ip.entryPoint, t.verdictEntryPoints, steps, replayed.decision.verdict, { prCrashed: kindOf(proof.pr) === 'app_crashed' });
        const addedByDiff = t.entryPoints.some((e) => e.id === entryPoint && e.added === true);
        const added = decideNewEndpoint(replayed.decision, steps, { addedByDiff });
        const intended = decideIntendedChange(added, steps, { diff: req.diff, reachableFiles: routeFilesOf(t.entryPoints, entryPoint) });
        const skewed = skewedByIdentity(intended, ip.probe, ready.identityMismatch);
        const cleanLeaf = (text: string) => redactCanaries(redactPatterns(text).text, canaries);
        const reading = {
            mismatch: true,
            entryPoint,
            addedByDiff,
            credentialed: carriesCredential(ip.probe),
            pinnedImageId: ready.pinnedImageId,
            readyAt: ready.readyAt,
            clean: cleanLeaf,
            spelled: leafSpelledByDiff({ diff: req.diff, reachableFiles: routeFilesOf(t.entryPoints, entryPoint) }),
            ...(probe.spec.kind === 'http' && probe.spec.body ? { requestBody: probe.spec.body } : {}),
        };
        const read = decideStatedIntent(skewed, steps, [check], reading);
        const elsewhere = read.decision.verdict === 'intent_mismatch' && !skewed.differingFields?.length && entryPoint !== 'unmapped'
            ? refusedForAnotherReason(ip.intentAssertions, steps, answeredOnRoute.get(entryPoint) ?? [])
            : undefined;
        const { decision, statedIntents, leaves } = elsewhere ? { ...read, decision: { ...read.decision, verdict: 'inconclusive' as const, reason: elsewhere }, statedIntents: [] } : read;
        const intendedChange = decision.intendedChange?.map((c) => ({ ...c, base: redactPatterns(c.base).text, pr: redactPatterns(c.pr).text }));
        const exercised = exercisedOf(ip.probe.spec);
        t.verdicts.push({
            probeId: ip.probe.id,
            entryPoint,
            ...(exercised ? { exercised } : {}),
            verdict: decision.verdict,
            findingKind: decision.findingKind,
            ...firstIntentOf(decision, steps),
            reason: intendedChange ? redactPatterns(decision.reason).text : decision.reason,
            ...(intendedChange ? { intendedChange } : {}),
            differingFields: decision.differingFields,
            ...(decision.coldStart?.length ? { coldStart: decision.coldStart } : {}),
            ...(browserRefusalOf(steps) ? { browserRefusal: browserRefusalOf(steps) } : {}),
            normalizerVersion: NORMALIZER_VERSION,
            stabilityPolicy: policy.snapshot,
            baseStepIds: steps.filter((x) => x.side === 'base').map((x) => x.stepId),
            prStepIds: steps.filter((x) => x.side === 'pr').map((x) => x.stepId),
            proof,
            ...(lanes ? { lanes } : {}),
            ...(responseDiff ? { responseDiff } : {}),
            ...(statusChange ? { statusChange } : {}),
            ...leafChangesOf(leaves ?? leavesOfFinding(decision, steps, cleanLeaf, leafSpelledByDiff({ diff: req.diff, reachableFiles: routeFilesOf(t.entryPoints, entryPoint) }))),
            source: 'intent',
            ...(statedIntents.length ? { statedIntents: cleanStatedIntents(statedIntents, intentRequestOf(ip.probe)) } : {}),
        });
        // Read again below, once the other intent probes were played: a message it says is reworded may explain it.
        const own = ownIntentCheckFor(ip);
        if (decision.verdict === 'finding' && own.rewordings) {
            const at = t.verdicts.length - 1;
            reworded.push({ at, read: (failed, unplayed) => {
                const again = routeFailedFor({ probe: ip.probe, entryPoint }, t.intentProbes, failed) ? undefined : decideStatedIntent(skewed, steps, [own], reading);
                if (again?.decision.verdict === 'described_change') {
                    const stated = cleanStatedIntents(again.statedIntents, intentRequestOf(ip.probe));
                    t.verdicts[at] = routeFailedFor({ probe: ip.probe, entryPoint }, t.intentProbes, unplayed)
                        ? withoutFinding(t.verdicts[at], 'inconclusive', ROUTE_NOT_ALL_CHECKED, stated)
                        : withoutFinding(t.verdicts[at], 'described_change', again.decision.reason, stated);
                }
            } });
        } else count(t.verdicts.length - 1);
    }
    // The planned probes: the plan's verdicts come first, in plan order. Each gets the checks of an intent probe of
    // its request, else the rules over response fields of those of its route, which only ever explain (kr-shop #12).
    const failedIntents = readAgain(unplayed);
    for (const [index, planned] of t.plan.probes.entries()) {
        const v = t.verdicts[index];
        if (!v || v.probeId !== planned.probe.id) continue;
        if (planned.probe.spec.kind === 'browser') {
            readBrowserIntents(run, ready, t, index, planned.probe);
            continue;
        }
        const { checks, explainOnly } = statedIntentChecksFor({ probe: planned.probe, entryPoint: v.entryPoint }, t.intentProbes, failedIntents, t.intentRules);
        if (!checks.length) continue;
        const ids = new Set([...(v.baseStepIds ?? []), ...(v.prStepIds ?? [])]);
        const steps = t.allSteps.filter((s) => ids.has(s.stepId));
        const { decision, statedIntents, leaves } = decideStatedIntent(v, steps, checks, {
            mismatch: false,
            entryPoint: v.entryPoint,
            addedByDiff: t.entryPoints.some((e) => e.id === v.entryPoint && e.added === true),
            pinnedImageId: ready.pinnedImageId,
            clean: (text) => redactCanaries(redactPatterns(text).text, canaries),
            spelled: leafSpelledByDiff({ diff: req.diff, reachableFiles: routeFilesOf(t.entryPoints, v.entryPoint) }),
            ...(planned.probe.spec.kind === 'http' && planned.probe.spec.body ? { requestBody: planned.probe.spec.body } : {}),
        });
        const explained = decision.verdict === 'described_change';
        // A success whose body its text does not prove: not proven, so neither the finding nor a described change (unprovenSuccess).
        const unproven = decision.verdict === 'inconclusive' && v.verdict !== 'inconclusive';
        if (explainOnly && !explained && !unproven) continue;
        const { intendedChange: _ic, findingKind: _fk, intent: _in, leafChanges: _lc, ...rest } = v;
        t.verdicts[index] = {
            ...(explained || unproven ? rest : v),
            verdict: decision.verdict,
            reason: decision.reason,
            ...(leaves ? { leafChanges: leaves } : {}),
            ...(statedIntents.length ? { statedIntents: cleanStatedIntents(statedIntents, intentRequestOf(planned.probe)) } : {}),
        };
        if (explained || unproven) deps.metrics.recordVerdict(decision.verdict, { orgId: req.organizationId });
    }
}

const ROUTE_NOT_ALL_CHECKED = "the PR's text says this message changes, but the Run stopped before its other sentences about this route were checked";

/** A finding its own sentence explains (a described change, or inconclusive when the Run could not check the rest), with nothing of the finding left on it. */
function withoutFinding(v: TestedRun['verdicts'][number], verdict: 'described_change' | 'inconclusive', reason: string, statedIntents: TestedRun['verdicts'][number]['statedIntents']): TestedRun['verdicts'][number] {
    const { intendedChange: _ic, findingKind: _fk, intent: _in, leafChanges: _lc, ...rest } = v;
    return { ...rest, verdict, reason, statedIntents };
}

/**
 * The browser intent checks of a planned browser probe's page, read on its PR
 * rounds (docs/runtime/intent-oracle.md "Browser intent checks"). A failed
 * assertion is recorded beside the verdict, which keeps its regression; a
 * difference every differing step of which the sentence covers becomes a
 * described change.
 */
function readBrowserIntents(run: RunScope, ready: ReadySides, t: TestedRun, index: number, probe: Probe): void {
    const checks = browserIntentChecksFor(probe, t.browserIntents);
    const v = t.verdicts[index];
    if (!checks.length || !v) return;
    const ids = new Set([...(v.baseStepIds ?? []), ...(v.prStepIds ?? [])]);
    const steps = t.allSteps.filter((s) => ids.has(s.stepId));
    const reads = readsOfPage(probe, t.plan.probes.map((p) => p.probe), t.allSteps, ready.pinnedImageId);
    const { decision, statedIntents } = decideBrowserIntent(v, steps, probe, checks, { pinnedImageId: ready.pinnedImageId, files: run.req.diff.filter((f) => !isTestFile(f.path)), reads });
    if (!statedIntents.length) return;
    const explained = decision.verdict === 'described_change';
    const { intendedChange: _ic, findingKind: _fk, intent: _in, leafChanges: _lc, ...rest } = v;
    t.verdicts[index] = {
        ...(explained ? rest : v),
        verdict: decision.verdict,
        reason: decision.reason,
        statedIntents: cleanStatedIntents(statedIntents, intentRequestOf(probe)),
    };
    if (explained) run.deps.metrics.recordVerdict(decision.verdict, { orgId: run.req.organizationId });
}

/** A verdict's leaves, when it has any (values were redacted by the gate's `clean`, the Run's canaries included). */
const leafChangesOf = (set: LeafChangeSet | undefined) => (set ? { leafChanges: set } : {});
