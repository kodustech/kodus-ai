import { type ProbeProof, proved, type SideOutcomeKind, type SideProof } from '../side-outcome';
import { decideRunVerdict, type ProbeVerdict, type VerdictInput, type VerdictOutcome } from '../run-state';

// Spec helpers: a probe verdict with the proof a fully observed pair carries, so a spec about the verdict table is not
// also a spec about the seal. The seal has its own specs (side-outcome.spec.ts, verdict-seal.spec.ts).

const side = (side: 'base' | 'pr', kind: SideOutcomeKind): SideProof => ({ side, kind, claimId: `claim-${side}`, imageId: 'img-1', rounds: 2, healthyRounds: 2 });

/** Both sides answered on the pinned image: the pair that may regress or pass. */
export const provedPair = (base: SideOutcomeKind = 'answered', pr: SideOutcomeKind = 'answered'): ProbeProof => ({ base: proved(side('base', base)), pr: proved(side('pr', pr)) });

/** The probe with a fully observed pair, unless it carries a proof already. */
export const withProvedPair = <P extends Pick<ProbeVerdict, 'proof'>>(p: P): P => (p.proof ? p : { ...p, proof: provedPair() });

/** decideRunVerdict over probes that were all observed on both sides. */
export const decideProved = (input: VerdictInput): VerdictOutcome => decideRunVerdict({ ...input, probes: input.probes.map(withProvedPair) });
