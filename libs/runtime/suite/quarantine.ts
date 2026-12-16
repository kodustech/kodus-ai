import type { ClassifiedTest } from './classifier';
import { errorSignature } from './error-signature';

/** Native runner retries belong to the same result. Every failed attempt must match. */
export function quarantineSignature(attempts: readonly unknown[]): string | undefined {
    let signature: string | undefined;
    for (const attempt of attempts) {
        if (!attempt || typeof attempt !== 'object' || !('status' in attempt)) return;
        if (attempt.status !== 'failed') continue;
        const next = errorSignature('error' in attempt && typeof attempt.error === 'string' ? attempt.error : undefined);
        if (!next || (signature && signature !== next)) return;
        signature = next;
    }
    return signature;
}

export const MOCHA_HOOK_TITLE = /"(?:before|after) (?:each|all)" hook/;

export function eligibleTitle(title: string): boolean {
    return !!title && title === title.trim() && title.length <= 500 &&
        !title.includes('\0') && !MOCHA_HOOK_TITLE.test(title);
}

type KnownFailure = Pick<QuarantinedTest, 'title' | 'signature'>;

export function byTestTitle<T extends KnownFailure>(tests: readonly T[]): Map<string, T> {
    return new Map(tests.map((test) => [test.title, test]));
}

/** Accept stored JSON as well as live results. A failed spec needs at least one matching failure. */
export function fullyQuarantined(tests: readonly unknown[], known: readonly KnownFailure[] | undefined): boolean {
    if (!known?.length) return false;
    const indexed = byTestTitle(known);
    const seen = new Set<string>();
    let failed = false;
    for (const test of tests) {
        if (!test || typeof test !== 'object' || !('status' in test) ||
            !('title' in test) || typeof test.title !== 'string') return false;
        if (seen.has(test.title) && indexed.has(test.title)) return false;
        seen.add(test.title);
        if (test.status !== 'failed') continue;
        failed = true;
        const signature = indexed.get(test.title)?.signature;
        if (!eligibleTitle(test.title) || !signature || ('quarantineIneligible' in test && test.quarantineIneligible) ||
            !('attempts' in test) || !Array.isArray(test.attempts) ||
            signature !== quarantineSignature(test.attempts)) return false;
    }
    return failed;
}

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
    pendingShas?: readonly string[];
    pendingSignature?: string | null;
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
        pendingShas: [],
        pendingSignature: null,
    };
    if (o.kind === 'manual') {
        if (current.version !== o.expectedVersion)
            throw new Error('Quarantine version conflict');
        return {
            ...reset,
            state: o.state,
            // A deliberate manual override cancels only the conflicting policy.
            policy: (o.state === 'active' && current.policy === 'always') ||
                (o.state === 'quarantined' && current.policy === 'never')
                ? 'automatic' : current.policy,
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
            !o.test.flakyOnMain &&
            !o.test.quarantineMismatch &&
            !o.test.timedOut &&
            eligibleTitle(o.test.title) &&
            !!o.test.prSignature
        ) {
            // Bounded by the entry threshold (at most 20). A-B-A is two heads.
            const previous = current.pendingSignature === o.test.prSignature ? current.pendingShas ?? [] : [];
            if (previous.includes(o.sha)) return;
            const pendingShas = [...previous, o.sha];
            const flakyObservations = pendingShas.length;
            if (flakyObservations < policy.entryFlakyCount)
                return {
                    ...current,
                    flakyObservations,
                    pendingShas,
                    pendingSignature: o.test.prSignature,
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
        eligibleTitle(test.title) &&
        !test.quarantineMismatch &&
        !!known &&
        test.title === known.title &&
        !!known.signature &&
        test.prSignature === known.signature &&
        test.class !== 'regression' &&
        test.class !== 'infra' &&
        test.reason !== 'infra' &&
        test.reason !== 'timeout' &&
        test.reason !== 'missing_on_main' &&
        test.reason !== 'missing_on_rerun' &&
        test.reason !== 'not_run' &&
        !test.timedOut
    );
}
