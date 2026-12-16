import { fullyQuarantined, transitionQuarantine, type QuarantineHealth } from './quarantine';

const active: QuarantineHealth = {
    state: 'active',
    reason: null,
    version: 0,
    greenStreak: 0,
    changedAt: 0,
    verificationSha: null,
};
const run = { currentSha: 'a', sha: 'a', runId: 'r', observedAt: 1 };
it.each(['flaky'] as const)(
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
                prSignature: 'known',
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
            signature: 'known',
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
it('does not enter quarantine for pre-existing failures or failures without a signature', () => {
    const test = {
        spec: 'spec',
        title: 'title',
        class: 'pre_existing' as const,
        baseDrift: 0,
        blocks: false,
        finding: false,
        prSignature: 'known',
    };
    expect(transitionQuarantine(active, {
        ...run, kind: 'classification', test: { ...test, class: 'flaky', flakyOnMain: true },
    })).toBeUndefined();
    expect(
        transitionQuarantine(active, { ...run, kind: 'classification', test }),
    ).toBeUndefined();
    expect(
        transitionQuarantine(active, {
            ...run,
            kind: 'classification',
            test: { ...test, class: 'flaky', prSignature: undefined },
        }),
    ).toBeUndefined();
});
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
it('supports an environment entry threshold and recovery target', () => {
    const policy = { autoEntry: true, entryFlakyCount: 2, recoveryTarget: 2 };
    const observation = {
        ...run,
        kind: 'classification' as const,
        test: {
            spec: 'spec',
            title: 'coupon',
            class: 'flaky' as const,
            prSignature: 'known',
            baseDrift: 0,
            blocks: false,
            finding: false,
        },
    };
    const first = transitionQuarantine(active, observation, policy)!;
    expect(first).toMatchObject({ state: 'active', flakyObservations: 1 });
    expect(transitionQuarantine(first, { ...observation, observedAt: 2 }, policy)).toBeUndefined();
    let health = transitionQuarantine(
        first,
        { ...observation, sha: 'b', currentSha: 'b', observedAt: 2 },
        policy,
    )!;
    expect(health).toMatchObject({ state: 'quarantined', signature: 'known' });
    health = transitionQuarantine(
        health,
        { ...run, kind: 'main', cleanFullSpec: true, observedAt: 3 },
        policy,
    )!;
    expect(health.state).toBe('quarantined');
    health = transitionQuarantine(
        health,
        { ...run, kind: 'main', cleanFullSpec: true, observedAt: 4 },
        policy,
    )!;
    expect(health.state).toBe('active');
});
it('never enters automatically when disabled or forbidden, and always requires manual release', () => {
    const observation = {
        ...run,
        kind: 'classification' as const,
        test: {
            spec: 'spec',
            title: 'coupon',
            class: 'flaky' as const,
            prSignature: 'known',
            baseDrift: 0,
            blocks: false,
            finding: false,
        },
    };
    expect(
        transitionQuarantine(active, observation, {
            autoEntry: false,
            entryFlakyCount: 1,
            recoveryTarget: 3,
        }),
    ).toBeUndefined();
    expect(
        transitionQuarantine({ ...active, policy: 'never' }, observation),
    ).toBeUndefined();
    expect(
        transitionQuarantine(
            {
                ...active,
                state: 'quarantined',
                policy: 'always',
                signature: 'known',
            },
            { ...run, kind: 'main', cleanFullSpec: true },
        ),
    ).toBeUndefined();
    expect(
        transitionQuarantine(active, {
            kind: 'manual',
            expectedVersion: 0,
            state: 'quarantined',
            actor: 'owner',
            reason: 'investigating',
            observedAt: 1,
        }),
    ).toMatchObject({ state: 'quarantined', signature: null });
});

it('requires a failed assertion to exempt a failed spec', () => {
    const known = [{ title: 'pay', signature: 'timeout message', version: 1, reason: 'manual' }];
    expect(fullyQuarantined([], known)).toBe(false);
    expect(fullyQuarantined([{ title: 'pay', status: 'passed', attempts: [] }], known)).toBe(false);
    expect(fullyQuarantined([{ title: 'pay', status: 'skipped', attempts: [] }], undefined)).toBe(false);
});

it('never enrolls or exempts a failed Mocha hook even when it passes on retry', () => {
    const title = 'checkout "before each" hook for "pay"';
    const test = { spec: 'checkout', title, class: 'flaky' as const,
        prSignature: 'known', blocks: false, finding: false, baseDrift: 0 };
    expect(transitionQuarantine(active, { ...run, kind: 'classification', test })).toBeUndefined();
    expect(fullyQuarantined([{ title, status: 'failed', attempts: [{ status: 'failed', error: 'known' }] }],
        [{ title, signature: 'known' }])).toBe(false);
});
