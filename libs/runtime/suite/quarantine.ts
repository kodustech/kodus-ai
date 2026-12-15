import type { ClassifiedTest } from './classifier';

export interface QuarantineHealth {
    state: 'active' | 'quarantined';
    version: number;
    reason: string | null;
    greenStreak: number;
    verificationSha: string | null;
    changedAt: number;
    /** A quarantine only covers this known failure of this test. */
    signature?: string | null;
    policy?: 'automatic' | 'always' | 'never';
    flakyObservations?: number;
}

export interface QuarantinePolicy {
    autoEntry: boolean;
    recoveryTarget: number;
    entryFlakyCount: number;
}
export const DEFAULT_QUARANTINE_POLICY: QuarantinePolicy = {
    autoEntry: true,
    recoveryTarget: 3,
    entryFlakyCount: 1,
};
export interface QuarantinedTest {
    title: string;
    signature: string;
    version: number;
    reason: string | null;
}

type Execution = {
    sha: string;
    currentSha: string | null;
    runId: string;
    observedAt: number;
};

export type QuarantineObservation =
    | {
          kind: 'manual';
          expectedVersion: number;
          state: QuarantineHealth['state'];
          actor: string;
          reason: string;
          observedAt: number;
          signature?: string;
      }
    | (Execution & {
          kind: 'classification';
          test: ClassifiedTest;
          expectedTitles?: string[];
          failingTitles?: string[];
      })
    | (Execution & { kind: 'main'; cleanFullSpec: boolean });

export interface QuarantineDecision {
    spec: string;
    version: number;
    reason: string | null;
    executed: boolean;
    suppressedTitles: string[];
    newTitles: string[];
    suppressed?: Array<{ title: string; signature: string }>;
}

export function transitionQuarantine(
    current: QuarantineHealth,
    o: QuarantineObservation,
    policy: QuarantinePolicy = DEFAULT_QUARANTINE_POLICY,
): QuarantineHealth | undefined {
    const reset = {
        ...current,
        version: current.version + 1,
        greenStreak: 0,
        verificationSha: null,
        changedAt: o.observedAt,
    };
    if (o.kind === 'manual') {
        if (current.version !== o.expectedVersion)
            throw new Error('Quarantine version conflict');
        return {
            ...reset,
            state: o.state,
            reason: o.reason,
            signature: o.state === 'quarantined' ? (o.signature ?? null) : null,
            flakyObservations: 0,
        };
    }
    if (
        o.sha !== o.currentSha ||
        (current.version > 0 && o.observedAt <= current.changedAt)
    )
        return;
    if (o.kind === 'classification') {
        if (
            current.state === 'active' &&
            policy.autoEntry &&
            current.policy !== 'never' &&
            o.test.class === 'flaky' &&
            !!o.test.title &&
            !!o.test.prSignature
        ) {
            const flakyObservations = (current.flakyObservations ?? 0) + 1;
            if (flakyObservations < policy.entryFlakyCount)
                return {
                    ...current,
                    flakyObservations,
                    version: current.version + 1,
                    changedAt: o.observedAt,
                };
            return {
                ...reset,
                state: 'quarantined',
                reason: o.test.class,
                signature: o.test.prSignature,
                flakyObservations: 0,
            };
        }
        return;
    }
    if (current.state !== 'quarantined' || current.policy === 'always') return;
    const greenStreak = o.cleanFullSpec
        ? 1 + (current.verificationSha === o.sha ? current.greenStreak : 0)
        : 0;
    if (greenStreak >= policy.recoveryTarget)
        return {
            ...reset,
            state: 'active',
            reason: 'verified_on_main',
            signature: null,
        };
    return { ...reset, verificationSha: o.sha, greenStreak };
}

export function suppressibleAssertion(
    test: ClassifiedTest,
    status?: string,
    known?: Pick<QuarantinedTest, 'title' | 'signature'>,
): boolean {
    return (
        status === 'failed' &&
        !!test.title &&
        !!known &&
        test.title === known.title &&
        !!known.signature &&
        test.prSignature === known.signature &&
        test.class !== 'infra' &&
        test.reason !== 'infra' &&
        test.reason !== 'timeout' &&
        test.reason !== 'missing_on_main' &&
        test.reason !== 'missing_on_rerun' &&
        test.reason !== 'not_run' &&
        !test.timedOut
    );
}
