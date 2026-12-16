import type { ClassifiedTest } from './classifier';

export interface QuarantineHealth {
    state: 'active' | 'quarantined';
    version: number;
    reason: string | null;
    greenStreak: number;
    verificationSha: string | null;
    changedAt: number;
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
}

export function transitionQuarantine(
    current: QuarantineHealth,
    o: QuarantineObservation,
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
        return { ...reset, state: o.state, reason: o.reason };
    }
    if (
        o.sha !== o.currentSha ||
        (current.version > 0 && o.observedAt <= current.changedAt)
    )
        return;
    if (o.kind === 'classification') {
        if (
            current.state === 'active' &&
            (o.test.class === 'flaky' || o.test.class === 'pre_existing')
        ) {
            return { ...reset, state: 'quarantined', reason: o.test.class };
        }
        return;
    }
    if (current.state !== 'quarantined') return;
    const greenStreak = o.cleanFullSpec
        ? 1 + (current.verificationSha === o.sha ? current.greenStreak : 0)
        : 0;
    if (greenStreak >= 3)
        return { ...reset, state: 'active', reason: 'verified_on_main' };
    return { ...reset, verificationSha: o.sha, greenStreak };
}

export function suppressibleAssertion(
    test: ClassifiedTest,
    status?: string,
): boolean {
    return (
        status === 'failed' &&
        !!test.title &&
        test.class !== 'infra' &&
        test.reason !== 'infra' &&
        test.reason !== 'timeout' &&
        test.reason !== 'missing_on_main' &&
        test.reason !== 'missing_on_rerun' &&
        test.reason !== 'not_run'
    );
}
