import { TokensByDeveloperUseCase } from './tokens-developer.use-case';

it('sums all PR debits by developer separately from customer-key usage', async () => {
    const tier = {
        input: 10,
        output: 1,
        total: 11,
        cacheRead: 2,
        cacheWrite: 1,
        outputReasoning: 0,
    };
    const base = { ...tier, model: 'kimi-k3.1-pro', byTier: [tier] };
    const rows = [1, 2, 3].map((prNumber) => ({
        ...base,
        prNumber,
        kodusCost: {
            input: 0.5,
            output: 0,
            total: 0.5,
            cacheRead: 0,
            cacheWrite: 0,
        },
        kodusRates: [
            { inputPerMillion: prNumber === 1 ? 1 : 2, outputPerMillion: 4 },
        ],
        kodusCacheSavings: 0.1,
    }));
    const service = new TokensByDeveloperUseCase(
        {
            getUsageByPr: async () => [...rows, { ...base, prNumber: 4 }],
        } as any,
        {
            findManyByNumbers: async () =>
                [1, 2, 3, 4].map((number) => ({
                    number,
                    user: { username: 'dev' },
                })),
        } as any,
        { getFromCache: async () => null, addToCache: async () => {} } as any,
    );
    const result = await service.execute(
        {
            organizationId: 'org',
            start: new Date(0),
            end: new Date(),
            byok: true,
        },
        false,
    );
    expect(
        result.map((r) => [
            r.developer,
            r.input,
            r.cacheRead,
            r.cacheWrite,
            r.byTier?.[0].total,
            r.kodusCost?.total,
        ]),
    ).toEqual([
        ['dev', 30, 6, 3, 33, 1.5],
        ['dev', 10, 2, 1, 11, undefined],
    ]);
    expect(result[0].kodusCacheSavings).toBeCloseTo(0.3);
    expect(result[0].kodusRates).toEqual([
        { inputPerMillion: 1, outputPerMillion: 4 },
        { inputPerMillion: 2, outputPerMillion: 4 },
    ]);
    expect(rows[0].kodusCost.total).toBe(0.5);
});

it('reuses a developer report only for the same set of gateway credentials', async () => {
    const cache = new Map<string, unknown>();
    const getUsageByPr = jest.fn().mockResolvedValue([]);
    const service = new TokensByDeveloperUseCase(
        { getUsageByPr } as any,
        {} as any,
        {
            getFromCache: async (key: string) => cache.get(key),
            addToCache: async (key: string, value: unknown) =>
                cache.set(key, value),
        } as any,
    );
    const query = {
        organizationId: 'org',
        start: new Date(0),
        end: new Date(1000),
        byok: true,
    };
    for (const gatewayIds of [['a', 'b'], ['b', 'a'], ['b'], []])
        await service.execute({ ...query, gatewayIds }, false);
    expect(getUsageByPr.mock.calls).toEqual(
        [['a', 'b'], ['b'], []].map((gatewayIds) => [{ ...query, gatewayIds }]),
    );
});
