import { SuiteCatalogUseCases } from '../application/use-cases/suite-catalog.use-cases';
const user = { uuid: 'owner', organization: { uuid: 'org' } } as never;
const env = {
    organizationId: 'org',
    environmentId: 'env',
    repositoryId: 'repo',
};
const create = jest.fn();
const catalog = new SuiteCatalogUseCases(
    { get: async () => env } as never,
    { ensure: jest.fn() } as never,
    undefined as never,
    {
        specVersion: async () => ({ version: 0 }),
        testVersion: async () => ({ version: 0, replayed: false }),
        quarantinePolicy: async () => ({
            version: 0,
            autoEntry: true,
            entryFlakyCount: 1,
            recoveryTarget: 3,
        }),
        flowVersion: async () => 2,
    } as never,
    { create } as never,
    {
        getDefaultBranchHead: async () => ({ status: 'ok', sha: 'abc' }),
        readFileAtCommit: async () => null,
        listFilesAtCommit: async () => ['tests/e2e/cart/test_login.py', 'tests/unit/test_cart.py'],
    } as never,
    { get: async () => null } as never,
);
const input = {
    repositoryId: 'repo',
    spec: 'checkout',
    requestId: 'b121c8e7-ead2-40f4-a8e1-b949e89866a0',
    state: 'quarantined',
    expectedVersion: 0,
    reason: 'unstable',
};
it('queues a toggle under the authenticated actor', async () => {
    await catalog.change(user, 'env', 'toggle', input);
    expect(create.mock.calls[0][0].payload.payload).toMatchObject({
        actor: 'owner',
        organizationId: 'org',
        environmentId: 'env',
        requestId: input.requestId,
        mutation: { kind: 'toggle', expectedVersion: 0 },
    });
});
it('queues test-scoped and environment policy updates with the authenticated actor', async () => {
    await catalog.change(user, 'env', 'toggleTest', {
        ...input,
        title: 'coupon',
        signature: 'known',
    });
    expect(create.mock.lastCall[0].payload.payload).toMatchObject({
        actor: 'owner',
        mutation: { kind: 'toggleTest', title: 'coupon', signature: 'known' },
    });
    await catalog.change(user, 'env', 'testPolicy', {
        repositoryId: 'repo',
        spec: 'checkout',
        title: 'coupon',
        version: 0,
        policy: 'never',
        reason: 'must block',
        requestId: input.requestId,
    });
    expect(create.mock.lastCall[0].payload.payload.mutation).toMatchObject({
        kind: 'testPolicy',
        policy: 'never',
    });
    await catalog.change(user, 'env', 'quarantinePolicy', {
        version: 0,
        autoEntry: false,
        entryFlakyCount: 2,
        recoveryTarget: 4,
        reason: 'controlled rollout',
        requestId: input.requestId,
    });
    expect(create.mock.lastCall[0].payload.payload.mutation).toMatchObject({
        kind: 'quarantinePolicy',
        entryFlakyCount: 2,
        recoveryTarget: 4,
    });
});
it('rejects attempts to quarantine a Mocha hook before enqueueing', async () => {
    const calls = create.mock.calls.length;
    await expect(catalog.change(user, 'env', 'toggleTest', {
        ...input, title: 'cart "before each" hook for "coupon"', signature: 'known',
    })).rejects.toThrow(/^Quarantine requires a test title, not a hook$/);
    expect(create).toHaveBeenCalledTimes(calls);
});
it('requires a known signature for a manual test quarantine', async () => {
    await expect(
        catalog.change(user, 'env', 'toggleTest', {
            ...input,
            title: 'coupon',
        }),
    ).rejects.toMatchObject({ status: 400 });
});
it('rejects a supplied actor, another repository and a foreign environment', async () => {
    await expect(
        catalog.change(user, 'env', 'toggle', { ...input, actor: 'other' }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
        catalog.change(user, 'env', 'toggle', {
            ...input,
            repositoryId: 'other',
        }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
        catalog.list(
            { organization: { uuid: 'other' } } as never,
            'env',
            'flows',
            {},
        ),
    ).rejects.toMatchObject({ status: 404 });
});

it('reports an already stale version before queuing the change', async () => {
    await expect(
        catalog.change(user, 'env', 'delete', { version: 1 }, input.requestId),
    ).rejects.toMatchObject({ status: 409 });
});

it('queues discovered specs and flows at the default branch commit', async () => {
    const result = await catalog.sync(user, 'env');
    expect(result).toMatchObject({
        state: 'requested',
        discoveredSpecs: 1,
        discoveredFlows: 1,
    });
    const path = 'tests/e2e/cart/test_login.py';
    expect(create.mock.lastCall[0].payload.payload.mutation).toEqual({
        kind: 'sync',
        repositoryId: 'repo',
        sha: 'abc',
        specs: [path],
        flows: [{ name: 'Cart', specs: [path] }],
    });
});
