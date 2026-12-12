import { reconcile } from '../../../../scripts/analytics/reconcile-kodus-credits';

const statement = [{ upstream: 'silk', usd: 0.3 }];
const charge = {
    receipt: { upstream: 'silk' },
    amountUsd: 0.1,
    status: 'debited',
};

it('matches the invoice and debits at journal precision', async () => {
    expect(
        await reconcile(statement, [charge, { ...charge, amountUsd: 0.2 }]),
    ).toEqual([
        {
            upstream: 'silk',
            invoice: 300000,
            journal: 300000,
            debited: 300000,
            unsettled: 0,
            matched: true,
        },
    ]);
});
it('flags differences, pending debits and missing statements', async () => {
    const rows = await reconcile(statement, [
        { ...charge, amountUsd: 0.3, status: 'pending' },
        { ...charge, receipt: undefined, status: 'unpriced' },
    ]);
    expect(rows.map((r) => r.matched)).toEqual([false, false]);
    expect((await reconcile(statement, [charge]))[0].matched).toBe(false);
});
it('rejects duplicate suppliers and invalid amounts', async () => {
    await expect(reconcile([...statement, ...statement], [])).rejects.toThrow();
    await expect(
        reconcile([{ upstream: 'silk', usd: -1 }], []),
    ).rejects.toThrow();
});

it('attributes receiptless legacy Fireworks usage by its stored model ID', async () => {
    const rows = await reconcile(
        [{ upstream: 'fireworks', usd: 0.1 }],
        [
            {
                ...charge,
                receipt: undefined,
                modelId: 'fireworks/accounts/fireworks/models/glm-5p3',
            },
        ],
    );
    expect(rows).toEqual([
        {
            upstream: 'fireworks',
            invoice: 100000,
            journal: 100000,
            debited: 100000,
            unsettled: 0,
            matched: true,
        },
    ]);
});

it('flags itemized supplier differences even when the total matches', async () => {
    const zero = { tokens: 0, usd: 0 };
    const breakdown = {
        input: { tokens: 100000, usd: 0.1 },
        cacheRead: zero,
        cacheWrite: zero,
        output: zero,
    };
    const charges = [
        {
            ...charge,
            tokens: { input: 100000, cacheRead: 0, cacheWrite: 0, output: 0 },
            receipt: {
                upstream: 'silk',
                pricing: { inputPerMillion: 1, outputPerMillion: 2 },
            },
        },
    ];
    const run = () =>
        reconcile([{ upstream: 'silk', usd: 0.1, breakdown }], charges);
    expect((await run())[0].matched).toBe(true);
    breakdown.input.tokens++;
    expect((await run())[0]).toEqual({
        upstream: 'silk',
        invoice: 100000,
        journal: 100000,
        debited: 100000,
        unsettled: 0,
        matched: false,
        differences: ['input'],
    });
});
