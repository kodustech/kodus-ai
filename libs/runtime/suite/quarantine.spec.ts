import { transitionQuarantine, type QuarantineHealth } from './quarantine';

const active: QuarantineHealth = {
    state: 'active',
    reason: null,
    version: 0,
    greenStreak: 0,
    changedAt: 0,
    verificationSha: null,
};
const run = { currentSha: 'a', sha: 'a', runId: 'r', observedAt: 1 };
it.each(['flaky', 'pre_existing'] as const)(
    'quarantines a current %s observation and ignores stale evidence',
    (cls) => {
        const o = {
            ...run,
            kind: 'classification' as const,
            test: {
                spec: 'spec',
                title: 'title',
                class: cls,
                baseDrift: 0,
                blocks: false,
                finding: false,
            },
        };
        expect(
            transitionQuarantine(active, { ...o, currentSha: 'b' }),
        ).toBeUndefined();
        const quarantined = transitionQuarantine(active, o)!;
        const manual = {
            kind: 'manual' as const,
            expectedVersion: 1,
            state: 'active' as const,
            actor: 'owner',
            reason: 'fixed',
            observedAt: 2,
        };
        expect(() =>
            transitionQuarantine(quarantined, {
                ...manual,
                expectedVersion: 0,
            }),
        ).toThrow('version conflict');
        expect(
            transitionQuarantine(transitionQuarantine(quarantined, manual)!, o),
        ).toBeUndefined();
    },
);
it('requires three consecutive complete clean observations on the same current SHA', () => {
    let health: QuarantineHealth = { ...active, state: 'quarantined' };
    for (const [i, [sha, cleanFullSpec]] of (
        [
            ['a', true],
            ['a', false],
            ['a', true],
            ['b', true],
            ['b', true],
            ['b', true],
        ] as const
    ).entries()) {
        health = transitionQuarantine(health, {
            ...run,
            kind: 'main',
            sha,
            currentSha: sha,
            cleanFullSpec,
            observedAt: i + 1,
        })!;
        expect(health.state).toBe(i === 5 ? 'active' : 'quarantined');
    }
});
