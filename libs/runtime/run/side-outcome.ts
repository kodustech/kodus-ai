import { z } from 'zod';

import type { ProbeSide, Verdict } from '@libs/runtime/contracts/enums';
import { concretePin, type GateStep, healthyStep, machineLostStep } from '@libs/runtime/gate/gate';

// What a Run actually observed on each side, as records (ADR-052: a consistency check, not authentication). A verdict that
// says "regression" or "no regressions" is decisive only when both sides were really observed and the pair of outcomes is one
// the table below allows; every other verdict sinks to inconclusive (sealProbeVerdict, run-state.ts). Pure: the constructors
// read GateStep fields and facts the worker already computed from records, never a verdict's reason, the PR's text, a
// blocker's message or a log line.

/** What one side of a probe or of the boot turned out to be. Closed: adding a kind is a compile error until SIDE_PAIR_RULES classifies it. */
export const SIDE_OUTCOME_KINDS = [
    'answered',
    'app_crashed',
    'machine_lost',
    'booted_cold_in_time',
    'booted',
    'boot_failed',
    'not_run',
    'infra_boot_failed',
    'boot_timeout_only',
    'egress_denied',
    'image_mismatch',
    'stopped',
] as const;
export type SideOutcomeKind = (typeof SIDE_OUTCOME_KINDS)[number];

/** Why a side is not proved: a closed set, so the phrase a check shows never carries free text. */
export const UNPROVED_WHY = [
    'no_proof',
    'no_steps',
    'steps_of_other_claim',
    'image_not_pinned',
    'all_rounds_unhealthy',
    'app_death_not_recorded',
    'app_exited',
    'boot_not_attributed',
    'boot_time_only',
    'boot_egress_denied',
    'boot_not_observed',
    'pair_not_decisive',
] as const;
export type UnprovedWhy = (typeof UNPROVED_WHY)[number];

const id = z.string().max(128);
const count = z.number().int().min(0).max(100_000);

/** The record behind one proved side: which claim, which image, how many rounds and how many of them healthy. */
export const SideProofSchema = z.strictObject({
    side: z.enum(['base', 'pr']),
    kind: z.enum(SIDE_OUTCOME_KINDS),
    claimId: id,
    imageId: id,
    rounds: count,
    healthyRounds: count,
});
export type SideProof = z.infer<typeof SideProofSchema>;

export type SideOutcome = { proved: true; proof: SideProof } | { proved: false; kind: SideOutcomeKind; why: UnprovedWhy };

export const proved = (proof: SideProof): SideOutcome => ({ proved: true, proof });
export const unproved = (kind: SideOutcomeKind, why: UnprovedWhy): SideOutcome => ({ proved: false, kind, why });
export const kindOf = (o: SideOutcome): SideOutcomeKind => ('proof' in o ? o.proof.kind : o.kind);

/** Both sides of one probe or of the boot. */
export interface ProbeProof {
    base: SideOutcome;
    pr: SideOutcome;
}

/**
 * `may_regress`: the pair can back a regression, and also a pass (a pair that observed both sides settles either way).
 * `regress_only`: it can back a regression and never a pass (a PR whose app crashed answered nothing to compare).
 * `may_pass`: it can back "same on both sides", never a regression. `never_decisive`: whatever the verdict says, it is inconclusive.
 */
export type PairClass = 'may_regress' | 'regress_only' | 'may_pass' | 'never_decisive';

const row = (overrides: Partial<Record<SideOutcomeKind, PairClass>>): Record<SideOutcomeKind, PairClass> =>
    Object.fromEntries(SIDE_OUTCOME_KINDS.map((k) => [k, overrides[k] ?? 'never_decisive'])) as Record<SideOutcomeKind, PairClass>;

/**
 * The one table both the Runtime (sealProbeVerdict) and the publisher (isProvedFinding) read. A kind added to SIDE_OUTCOME_KINDS
 * without a row is a compile error. machine_lost is never decisive: a lost machine cannot back a finding. A round can carry the
 * cell's read of the service that exited (GateStep.exited: exit code, log tail), which names the cause (`app_exited`) but does not
 * make the side decisive: an exit 137 is as much the host's memory as the PR's. Only a PR whose app exited by itself with an
 * application error code in every round (`app_crashed`, at least two rounds) is decisive, and only next to a main that answered.
 * A base that booted and a PR that did not are decisive only because proveBoot gives boot_failed to a PR only when a base
 * built the same way (cold, from the recipe) booted: a base from prepared images never ran the build or the cold start the PR did.
 */
export const SIDE_PAIR_RULES: Record<SideOutcomeKind, Record<SideOutcomeKind, PairClass>> = {
    // A PR whose app exits with an error every round, next to a main that answered the same requests, is the PR's crash.
    answered: row({ answered: 'may_regress', app_crashed: 'regress_only' }),
    app_crashed: row({}),
    machine_lost: row({}),
    booted_cold_in_time: row({ boot_failed: 'may_regress' }),
    booted: row({ boot_failed: 'may_regress' }),
    boot_failed: row({}),
    not_run: row({}),
    infra_boot_failed: row({}),
    boot_timeout_only: row({}),
    egress_denied: row({}),
    image_mismatch: row({}),
    stopped: row({}),
};

export const pairClassOfKinds = (base: SideOutcomeKind, pr: SideOutcomeKind): PairClass => SIDE_PAIR_RULES[base]?.[pr] ?? 'never_decisive';

/** The verdicts a proof must back: a regression, or a pass of any kind. */
export const PROOF_BACKED_VERDICTS: ReadonlySet<Verdict> = new Set<Verdict>(['finding', 'not_reproduced', 'pre_existing', 'new_endpoint', 'described_change']);

/** Whether a pair of kinds allows a verdict to stand: a finding needs may_regress, a pass needs may_pass or may_regress. */
export function pairAllows(cls: PairClass, verdict: Verdict): boolean {
    if (!PROOF_BACKED_VERDICTS.has(verdict)) return true;
    if (verdict === 'finding') return cls === 'may_regress' || cls === 'regress_only';
    return cls === 'may_regress' || cls === 'may_pass';
}

/**
 * A round whose app the cell read as exited by itself with an application error code, the machine not out of memory, after
 * the probe was sent: an app the ready check already found dead (exitedBeforeProbe) never got this request, and a sidecar's
 * exit (not the service the probe calls) is never the app's.
 */
const crashedOnItsOwn = (s: GateStep) =>
    !!s.exited && s.exited.public === true && s.exited.exitCode >= 1 && s.exited.exitCode <= 125 && s.vmHealth !== 'oom' && !s.timedOut && !s.exitedBeforeProbe;

/**
 * One side of a probe from the observer's steps. `steps` are the probe's steps of both sides (the pin of `latest` is the first
 * healthy step's image, as in the gate); `claim` names the probe the steps must belong to and the host claim that played them.
 * answered: at least one healthy observer round on the pinned image. A machine that was lost is never proved here.
 */
export function proveSideFromSteps(side: ProbeSide, steps: GateStep[], claim: { claimId: string; probeId: string }, pinnedImageId: string): SideOutcome {
    if (side !== 'base' && side !== 'pr') return unproved('not_run', 'no_steps');
    const observer = steps.filter((s) => s.executor === 'observer');
    if (observer.some((s) => s.probeId !== claim.probeId)) return unproved('not_run', 'steps_of_other_claim');
    const mine = observer.filter((s) => s.side === side);
    if (mine.length === 0) return unproved('not_run', 'no_steps');
    if (!pinnedImageId) return unproved('image_mismatch', 'image_not_pinned');
    const pin = concretePin(pinnedImageId, observer);
    const healthy = mine.filter(healthyStep);
    if (healthy.length === 0) {
        // Every round, the app exited on its own with an error code (1-125: its own exit, not a kill signal such as 137 for memory,
        // and no OOM read): the PR's app crashed, a record the pair table can stand behind (QA 2026-12-13: exit 1 after GET /orders).
        if (mine.every(crashedOnItsOwn) && mine.length >= 2) {
            const pin = concretePin(pinnedImageId, observer);
            // A crashed round carries no image unless the cell named one: one that names another image is not this PR's.
            if (mine.some((s) => s.imageId && s.imageId !== pin)) return unproved('image_mismatch', 'image_not_pinned');
            return proved({ side, kind: 'app_crashed', claimId: claim.claimId.slice(0, 128), imageId: pin.slice(0, 128), rounds: mine.length, healthyRounds: 0 });
        }
        // The cell read a service that exited after the reset: the app's death is on record, so it is said, never "not recorded".
        if (mine.some((s) => s.exited)) return unproved('machine_lost', 'app_exited');
        return mine.every(machineLostStep) ? unproved('machine_lost', 'app_death_not_recorded') : unproved('stopped', 'all_rounds_unhealthy');
    }
    if (healthy.some((s) => s.imageId !== pin)) return unproved('image_mismatch', 'image_not_pinned');
    return proved({ side, kind: 'answered', claimId: claim.claimId.slice(0, 128), imageId: pin.slice(0, 128), rounds: mine.length, healthyRounds: healthy.length });
}

/** What settleBoot already computed from the claim's records for one side. */
export interface BootFacts {
    claimId: string;
    imageId: string;
    /** The cell or the hub declared a fault of its own about this side (report.ts infraBootBlocker). */
    infra: boolean;
    /** Every blocker of the side is the hub's boot timeout (a fact about time only). */
    timedOutOnly: boolean;
    /** The egress proxy's own record shows it denied this side a host. */
    deniedEgress: boolean;
    /** A base built cold from the recipe: `boots` booted in time, `fails` did not, `unknown` nothing was learned, `none` not asked. */
    coldBase: 'boots' | 'fails' | 'unknown' | 'none';
}

/** One side of the boot, from records only. A blocked base is never proved (the Run could not boot, it has no probe verdict). */
export function proveBoot(side: ProbeSide, outcome: 'booted' | 'blocked', facts: BootFacts): SideOutcome {
    if (side !== 'base' && side !== 'pr') return unproved('not_run', 'no_steps');
    const record = { side, claimId: facts.claimId.slice(0, 128), imageId: facts.imageId.slice(0, 128), rounds: 1 };
    if (outcome === 'booted') return proved({ ...record, kind: side === 'base' && facts.coldBase === 'boots' ? 'booted_cold_in_time' : 'booted', healthyRounds: 1 });
    if (side === 'base') return unproved('boot_failed', 'boot_not_observed');
    if (facts.infra) return unproved('infra_boot_failed', 'boot_not_attributed');
    if (facts.deniedEgress) return unproved('egress_denied', 'boot_egress_denied');
    // A base built cold from the recipe failed too: the PR's failure is the environment's, not the PR's.
    if (facts.coldBase === 'fails') return unproved('boot_failed', 'boot_not_attributed');
    // A side that only ran out of time says how long a build took, not what the PR broke, unless a base built the same way booted in time.
    if (facts.timedOutOnly && facts.coldBase !== 'boots') return unproved('boot_timeout_only', 'boot_time_only');
    // Any other failure is the PR's only next to a base built the same way that booted. Without one the PR's failure has
    // nothing to be compared with: a cold start that only a fresh build pays (an emulator's load timeout on a cold disk)
    // fails the PR and never the base from prepared images (dev 2026-11-30: published as "1 regression").
    if (facts.coldBase !== 'boots') return unproved('boot_failed', 'boot_not_attributed');
    return proved({ ...record, kind: 'boot_failed', healthyRounds: 0 });
}

/** The side and why of the first side that is not proved, or of the pair; undefined when the pair allows the verdict. */
export function whyNotDecisive(proof: ProbeProof | undefined, verdict: Verdict): { side: 'base' | 'pr' | 'pair'; why: UnprovedWhy } | undefined {
    // A proof that arrives as stored JSON may be any shape: a malformed one is no proof, and this never throws.
    const sideOf = (o: unknown): SideOutcome | undefined => (o && typeof o === 'object' && typeof (o as { proved?: unknown }).proved === 'boolean' ? (o as SideOutcome) : undefined);
    const base = sideOf(proof?.base);
    const pr = sideOf(proof?.pr);
    if (!base || !pr) return { side: 'pair', why: 'no_proof' };
    if (!('proof' in base)) return { side: 'base', why: UNPROVED_WHY.includes(base.why) ? base.why : 'no_proof' };
    if (!('proof' in pr)) return { side: 'pr', why: UNPROVED_WHY.includes(pr.why) ? pr.why : 'no_proof' };
    return base.proof?.side === 'base' && pr.proof?.side === 'pr' && pairAllows(pairClassOfKinds(base.proof.kind, pr.proof.kind), verdict) ? undefined : { side: 'pair', why: 'pair_not_decisive' };
}

/** The reason an unproven verdict carries: a closed phrase, never free text. */
export const unprovenReason = (side: 'base' | 'pr' | 'pair', why: UnprovedWhy): string => `unproven: ${side} ${why}`;

/**
 * A verdict stays only if records back it. finding, not_reproduced, pre_existing, new_endpoint and described_change whose
 * pair is not decisive (or that has no proof) become inconclusive with a closed reason; blocker, unverified, inconclusive and
 * intent_mismatch pass through. Returns the same object when nothing changes.
 */
export function sealProbeVerdict<P extends { verdict: Verdict; reason: string; findingKind?: unknown; intent?: unknown; intendedChange?: unknown; intendedQuote?: unknown; recovered?: unknown; leafChanges?: unknown }>(
    p: P,
    proof: ProbeProof | undefined,
): P {
    if (!PROOF_BACKED_VERDICTS.has(p.verdict)) return p;
    const why = whyNotDecisive(proof, p.verdict);
    if (!why) return p;
    const { findingKind: _kind, intent: _intent, intendedChange: _changes, intendedQuote: _quote, recovered: _recovered, leafChanges: _leaves, ...rest } = p;
    return { ...rest, verdict: 'inconclusive', reason: unprovenReason(why.side, why.why) } as unknown as P;
}

/** A report path's proof: the proved sides only. */
export const ReportProofSchema = z.strictObject({ base: SideProofSchema.optional(), pr: SideProofSchema.optional() });
export type ReportProof = z.infer<typeof ReportProofSchema>;

export const reportProofOf = (proof: ProbeProof | undefined): ReportProof => ({
    ...(proof?.base && 'proof' in proof.base ? { base: proof.base.proof } : {}),
    ...(proof?.pr && 'proof' in proof.pr ? { pr: proof.pr.proof } : {}),
});

/** Whether a stored path's proof backs a finding: the same table as sealProbeVerdict. */
export function isProvedRegression(proof: ReportProof | undefined): boolean {
    return proof?.base?.side === 'base' && proof.pr?.side === 'pr' && pairAllows(pairClassOfKinds(proof.base.kind, proof.pr.kind), 'finding');
}
