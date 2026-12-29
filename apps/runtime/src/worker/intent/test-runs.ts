import { plannedTestCommandProblem } from '@libs/runtime/contracts/run-plan';
import { EnvironmentRuntime, isEnvError } from '@libs/runtime/environment';
import type { EvidenceRef } from '@libs/runtime/probe';

import type { PlannedTest } from '../agent/runtime-agent';
import { Canary, CanaryLeakError, containsCanary } from '../canary/canary';
import { checkClaimLease, type ClaimLeaseFailed, throwClaimLeaseFailure } from '../env/claim-liveness';
import { throwIfStopped } from '../../shared/errors';
import type { StepRunner } from '../run/ports';
import { untilDeadline } from '../run/run-deadline';
import { checkUploadedRefs, evidenceRequestOf, type RunEvidence } from '../run/run-evidence';
import { isSecurityViolation, SecurityViolationError } from '../run/security-violation';
import { stableStepId } from '../run/step-id';

// The repository tests the agent named, run inside the VM on base and PR
// (exit 0 = pass). They are internal evidence (ADR-053): they never decide a
// verdict, they only feed the intent classifier, which can only downgrade.

export type TestOutcome = 'pass' | 'fail' | 'not_run';

export interface TestRun {
    testId: string;
    path: string;
    entryPoint: string;
    base: TestOutcome;
    pr: TestOutcome;
    /** Each side's exec step: its cast, when the cell recorded one, is at {orgId}/{runId}/{side}/{stepId}/cast. */
    stepIds?: { base: string; pr: string };
    /** The casts the cells uploaded and the worker read back (ADR-043), by side; absent: not recorded. */
    casts?: Partial<Record<'base' | 'pr', EvidenceRef>>;
}

export const TEST_TIMEOUT_MS = 300_000;
/** A test ends this long before the Run's time to test is up, so its output is still read for canaries and its cast checked. */
export const TEST_END_MARGIN_MS = 5_000;

type Played = ClaimLeaseFailed | { outcome: TestOutcome; leaked: boolean; violation?: string; cast?: EvidenceRef };

export async function runPlannedTests(args: {
    run: { runId: string; attempt: number };
    tests: PlannedTest[];
    claims: { base: string; pr: string };
    env: EnvironmentRuntime;
    /** The concrete image shared by the Run's acquired claims. */
    pinnedImageId?: string;
    /** Each side's round snapshot: a test's reset restores it instead of the compose volumes. */
    rounds?: { base?: string; pr?: string };
    step: StepRunner;
    securityOf?: (claimId: string) => Promise<string | undefined>;
    /** The Run's canaries: one in a test's output stops the Run (ADR-043). */
    canaries?: Canary[];
    /**
     * Where the cell uploads each test's output as a cast (execCast), with one
     * grant per step. Absent: nothing is recorded.
     */
    evidence?: RunEvidence;
    /**
     * A fork's or a bot's PR (run-orchestrator.ts unreviewedPullRequest): the plan, and so each test's command, is
     * steered by its diff, and the base machine holds the org's secrets and approved egress. The base side is not_run.
     */
    unreviewed?: boolean;
    /** The Run's roles: a reset drops the cell's login sessions of the claim, so the worker's cache of them goes too. */
    roles?: { invalidateSessions(claimId: string): void };
    /** When the Run's time to test is up (epoch ms): a test that has not ended by then is not_run. */
    deadlineAt?: number;
    now?: () => number;
}): Promise<TestRun[]> {
    const { run, env, step } = args;
    const out: TestRun[] = [];
    for (const [i, t] of args.tests.entries()) {
        // The planned-test shape is held here too: a plan reused from an earlier Run was checked by an older
        // planner (S1-02). A command outside it never runs; the others keep the index the plan gave them.
        if (plannedTestCommandProblem(t)) continue;
        const stepIds = { base: stableStepId(run.runId, run.attempt, `test:${i}:${t.id}:base`), pr: stableStepId(run.runId, run.attempt, `test:${i}:${t.id}:pr`) };
        const casts: Partial<Record<'base' | 'pr', EvidenceRef>> = {};
        const side = async (s: 'base' | 'pr'): Promise<TestOutcome> => {
            // Before any step: no reset and no exec reaches the base claim, as the planner runs no command there either.
            if (s === 'base' && args.unreviewed) return 'not_run';
            const name = `test:${i}:${t.id}:${s}`;
            const stepId = stepIds[s];
            // Only the outcome (and the cast's ref) is checkpointed; the output never leaves the step.
            const play = async (stopped?: () => AbortSignal | undefined): Promise<Played> => {
                const claimFailure = await checkClaimLease(env, args.claims[s], 'runtime', { side: s, securityOf: args.securityOf });
                if (claimFailure) return { claimFailure };
                // Same start state on both sides, like a probe round.
                const snapshotId = args.rounds?.[s];
                args.roles?.invalidateSessions(args.claims[s]);
                const reset = await (snapshotId ? env.reset(args.claims[s], args.pinnedImageId, snapshotId) : env.reset(args.claims[s], args.pinnedImageId));
                if (isSecurityViolation(reset)) return { outcome: 'not_run', leaked: false, violation: reset.signature };
                if (reset && 'code' in reset) return { outcome: 'not_run', leaked: false };
                // The Run's time ended during the reset: its machines are being given back.
                throwIfStopped(stopped);
                const timeoutMs = args.deadlineAt === undefined ? TEST_TIMEOUT_MS : Math.min(TEST_TIMEOUT_MS, args.deadlineAt - TEST_END_MARGIN_MS - (args.now ?? Date.now)());
                if (timeoutMs < 1_000) return { outcome: 'not_run', leaked: false };
                // The grant is signed right before the exec, so it lives the test's timeout and not the reset's.
                const at = { runId: run.runId, side: s, stepId };
                const evidence = args.evidence ? evidenceRequestOf(args.evidence, at, ['cast'], timeoutMs) : undefined;
                const res = await env.exec(args.claims[s], { stepId, command: t.command, timeoutMs, ...(evidence ? { evidence } : {}) });
                if (isSecurityViolation(res)) return { outcome: 'not_run', leaked: false, violation: res.signature };
                if (isEnvError(res)) return { outcome: 'not_run', leaked: false };
                let leaked = !!args.canaries?.length && containsCanary(`${res.stdout}\n${res.stderr}`, args.canaries);
                // The cast is read back for canaries before anyone can open it, as a probe round's artifacts are.
                const checked = await checkUploadedRefs(args.evidence, at, res.refs, args.canaries);
                leaked ||= checked.leaked;
                const cast = checked.refs.find((ref) => ref.type === 'cast');
                if (res.transport !== 'ok') return { outcome: 'not_run', leaked, ...(cast ? { cast } : {}) };
                // Cut by the Run's time and not by its own: it did not fail, nobody saw it end.
                const cut = res.exitCode !== 0 && timeoutMs < TEST_TIMEOUT_MS && res.durationMs >= timeoutMs;
                return { outcome: cut ? 'not_run' : res.exitCode === 0 ? 'pass' : 'fail', leaked, ...(cast ? { cast } : {}) };
            };
            const r = await step(name, () => untilDeadline<Played>(args, play, () => ({ outcome: 'not_run', leaked: false }), (r) => 'leaked' in r && (r.leaked || r.violation !== undefined)));
            if ('claimFailure' in r) throwClaimLeaseFailure(r.claimFailure);
            if (r.cast) casts[s] = r.cast;
            if (r.violation) throw new SecurityViolationError(s, r.violation);
            if (r.leaked) throw new CanaryLeakError('exec_output');
            return r.outcome;
        };
        const base = await side('base');
        const pr = await side('pr');
        out.push({ testId: t.id, path: t.path, entryPoint: t.entryPoint, base, pr, stepIds, ...(casts.base || casts.pr ? { casts } : {}) });
    }
    return out;
}
