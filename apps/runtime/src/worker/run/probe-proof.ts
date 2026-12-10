import type { GateStep } from '@libs/runtime/gate/gate';
import { type BootFacts, proveBoot, type ProbeProof, proveSideFromSteps } from '@libs/runtime/run';

// The proof a probe's verdict is sealed with (libs/runtime/run/side-outcome.ts), built from records only: the observer's
// steps of the probe, the claims that played them and the image the Run pinned. Never the verdict's reason or any text.

export interface ProofSides {
    pinnedImageId: string;
    base: { claimId: string };
    pr: { claimId: string };
}

/** Both sides of one probe from the Run's steps. `steps` may hold other probes' steps: those are refused (steps_of_other_claim). */
export function probeProofOf(steps: GateStep[], probeId: string, sides: ProofSides): ProbeProof {
    return {
        base: proveSideFromSteps('base', steps, { claimId: sides.base.claimId, probeId }, sides.pinnedImageId),
        pr: proveSideFromSteps('pr', steps, { claimId: sides.pr.claimId, probeId }, sides.pinnedImageId),
    };
}

/** The boot's two sides from what settleBoot computed: the base booted, the PR did not. */
export function bootProofOf(base: BootFacts, pr: BootFacts): ProbeProof {
    return { base: proveBoot('base', 'booted', base), pr: proveBoot('pr', 'blocked', pr) };
}
