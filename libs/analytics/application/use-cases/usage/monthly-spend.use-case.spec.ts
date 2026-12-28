import { ModelCostCalculator } from './model-cost-calculator';
import { MonthlySpendUseCase } from './monthly-spend.use-case';

describe('MonthlySpendUseCase', () => {
    let useCase: MonthlySpendUseCase;
    let tokenUsageService: {
        getDailyUsage: jest.Mock;
    };
    let modelCostCalculator: { spendByModel: jest.Mock };

    // Mid-month, mid-day UTC — keeps the "month-to-date" window unambiguous.
    const NOW = new Date(Date.UTC(2026, 5, 15, 12, 30, 0)); // 2026-06-15

    it.each([
        ['openai_compatible', 'own', undefined],
        ['kodus', 'gateway', 14],
        ['kodus', 'own', undefined],
        ['kodus', null, 14],
    ] as const)(
        'uses %s config and recorded credential %s for legacy Fireworks',
        async (provider, stamp, expected) => {
            const model = 'fireworks/accounts/fireworks/models/glm-5p3';
            const config = {
                version: 2,
                credentials: [
                    { id: 'gateway', provider: 'kodus' },
                    { id: 'own', provider: 'openai_compatible' },
                ],
                models: [
                    {
                        model,
                        credentialId: provider === 'kodus' ? 'gateway' : 'own',
                    },
                ],
            };
            tokenUsageService.getDailyUsage.mockResolvedValue([
                {
                    model,
                    credentialId: stamp ?? undefined,
                    input: 10000000,
                    output: 0,
                    total: 10000000,
                    outputReasoning: 0,
                },
            ]);
            const calculator = new ModelCostCalculator({
                resolve: jest.fn().mockResolvedValue({
                    rates: {
                        input: { default: 1.4e-6 },
                        output: { default: 0 },
                        cacheRead: { default: 0 },
                        cacheWrite: { default: 0 },
                    },
                }),
            } as any);
            const result = await new MonthlySpendUseCase(
                tokenUsageService as any,
                calculator,
            ).getMonthToDateSpend('org-1', NOW, undefined, config as any);
            expect(result.byModel[0].spentUsd).toBe(14);
            expect(result.byModel[0].kodusSpentUsd).toBe(expected);
        },
    );

    it('recognizes a retired Kodus credential from its own receipt after reconnection', async () => {
        const model = 'fireworks/accounts/fireworks/models/glm-5p3-flash';
        const old = {
            credentialId: 'deleted',
            model,
            input: 60000000,
            output: 0,
            total: 60000000,
            outputReasoning: 0,
        };
        const charged = {
            ...old,
            input: 10000000,
            total: 10000000,
            kodusCost: {
                input: 1.5,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 1.5,
            },
        };
        tokenUsageService.getDailyUsage.mockResolvedValue([
            old,
            charged,
            { ...charged, credentialId: 'new' },
        ]);
        const zero = { default: 0 };
        const calc = new ModelCostCalculator({
            resolve: jest.fn().mockResolvedValue({
                rates: {
                    input: { default: 0.15 / 1e6 },
                    output: zero,
                    cacheRead: zero,
                    cacheWrite: zero,
                },
            }),
        } as any);
        const result = await new MonthlySpendUseCase(
            tokenUsageService as any,
            calc,
        ).getMonthToDateSpend('org-1', NOW, undefined, {
            version: 2,
            credentials: [{ id: 'new', provider: 'kodus' }],
            models: [{ credentialId: 'new', model }],
        } as any);
        expect(result.byModel).toEqual([
            { model, spentUsd: 12, kodusSpentUsd: 12 },
        ]);
        expect(result.byCredential).toEqual([
            { credentialId: 'deleted', spentUsd: 10.5 },
            { credentialId: 'new', spentUsd: 1.5 },
        ]);
    });

    beforeEach(() => {
        tokenUsageService = {
            getDailyUsage: jest.fn().mockResolvedValue([]),
        };
        modelCostCalculator = { spendByModel: jest.fn().mockResolvedValue([]) };
        useCase = new MonthlySpendUseCase(
            tokenUsageService as any,
            modelCostCalculator as any,
        );
    });

    it('spends at the price of whom the customer pays, the one the screens show', async () => {
        const resolve = jest.fn().mockResolvedValue({
            rates: {
                input: { default: 1 },
                output: { default: 0 },
                cacheRead: { default: 0 },
                cacheWrite: { default: 0 },
            },
        });
        await new MonthlySpendUseCase(
            {
                getDailyUsage: jest.fn().mockResolvedValue([
                    {
                        model: 'z/glm-x',
                        input: 1,
                        output: 0,
                        outputReasoning: 0,
                    },
                ]),
            } as any,
            new ModelCostCalculator({ resolve } as any),
        ).getMonthToDateSpend('org-1', NOW, undefined, {
            version: 2,
            credentials: [{ id: 'o', provider: 'open_router' }],
            models: [{ id: '1', credentialId: 'o', model: 'z/glm-x' }],
        } as any);

        expect(resolve).toHaveBeenCalledWith('z/glm-x', undefined, {
            seller: 'openrouter',
        });
    });

    describe('getMonthToDateSpend', () => {
        it('queries BYOK usage for the current calendar month up to now', async () => {
            await useCase.getMonthToDateSpend('org-1', NOW);

            expect(tokenUsageService.getDailyUsage).toHaveBeenCalledTimes(1);
            const [query] = tokenUsageService.getDailyUsage.mock.calls[0];
            expect(query.organizationId).toBe('org-1');
            expect(query.byok).toBe(true);
            // Window starts at the first instant of the month (UTC)...
            expect(query.start.toISOString()).toBe('2026-06-01T00:00:00.000Z');
            // ...and ends at "now" (month-to-date, not end of month).
            expect(query.end).toBe(NOW);
        });

        it('returns an empty, zeroed result when there is no usage', async () => {
            const result = await useCase.getMonthToDateSpend('org-1', NOW);

            expect(result).toMatchObject({
                organizationId: 'org-1',
                periodKey: '2026-06',
                spentUsd: 0,
                byModel: [],
                byCredential: [],
                tokenUsage: {
                    inputTokens: 0,
                    outputTokens: 0,
                    reasoningTokens: 0,
                    totalTokens: 0,
                    cacheReadTokens: 0,
                    cacheWriteTokens: 0,
                },
            });
            // No spend ⇒ nothing to extrapolate, whatever the elapsed fraction.
            expect(result.runRate.projectedMonthlyUsd).toBe(0);
            // 2026-06-15T12:30Z is ~48.4% through a 30-day June.
            expect(result.runRate.elapsedFraction).toBeCloseTo(0.484, 3);
        });

        it('sums per-model spend and aggregates token usage across days', async () => {
            const rows = [
                {
                    input: 100,
                    output: 50,
                    outputReasoning: 30,
                    cacheRead: 40,
                    total: 150,
                    model: 'm1',
                    date: '2026-06-01',
                },
                {
                    input: 200,
                    output: 80,
                    outputReasoning: 40,
                    cacheRead: 100,
                    cacheWrite: 10,
                    total: 280,
                    model: 'm2',
                    date: '2026-06-02',
                },
            ];
            tokenUsageService.getDailyUsage.mockResolvedValue(rows);
            modelCostCalculator.spendByModel.mockResolvedValue([
                { model: 'm1', spentUsd: 1.5 },
                { model: 'm2', spentUsd: 2.25 },
            ]);

            const result = await useCase.getMonthToDateSpend('org-1', NOW);

            // Cost math is delegated to the calculator with the raw rows.
            expect(modelCostCalculator.spendByModel).toHaveBeenCalledWith(
                rows,
                undefined,
                new Set(),
                undefined,
            );
            expect(result.spentUsd).toBe(3.75);
            expect(result.byModel).toEqual([
                { model: 'm1', spentUsd: 1.5 },
                { model: 'm2', spentUsd: 2.25 },
            ]);
            // No config supplied ⇒ every model is unattributed, not dropped.
            expect(result.byCredential).toEqual([
                { credentialId: 'unattributed', spentUsd: 3.75 },
            ]);
            expect(result.tokenUsage).toEqual({
                inputTokens: 300,
                outputTokens: 130,
                reasoningTokens: 70,
                // total = input + output only (reasoning already in output)
                totalTokens: 430,
                cacheReadTokens: 140,
                cacheWriteTokens: 10,
            });
        });

        it('rounds total spend to cents', async () => {
            tokenUsageService.getDailyUsage.mockResolvedValue([
                { input: 1, output: 1, outputReasoning: 0, model: 'm1' },
            ]);
            modelCostCalculator.spendByModel.mockResolvedValue([
                { model: 'm1', spentUsd: 1.005 },
                { model: 'm1', spentUsd: 2.004 },
            ]);

            const result = await useCase.getMonthToDateSpend('org-1', NOW);
            expect(result.spentUsd).toBe(3.01);
        });

        it('forwards manual pricing overrides to the calculator', async () => {
            const rows = [
                { input: 1, output: 1, outputReasoning: 0, model: 'custom' },
            ];
            const overrides = {
                custom: {
                    input: 1e-6,
                    output: 1e-6,
                    cacheRead: 0,
                    cacheWrite: 0,
                },
            };
            tokenUsageService.getDailyUsage.mockResolvedValue(rows);

            await useCase.getMonthToDateSpend('org-1', NOW, overrides);

            expect(modelCostCalculator.spendByModel).toHaveBeenCalledWith(
                rows,
                overrides,
                new Set(),
                undefined,
            );
        });

        it('builds a zero-padded periodKey for single-digit months', async () => {
            const jan = new Date(Date.UTC(2026, 0, 9, 8, 0, 0)); // 2026-01-09
            const result = await useCase.getMonthToDateSpend('org-1', jan);
            expect(result.periodKey).toBe('2026-01');
            const [query] = tokenUsageService.getDailyUsage.mock.calls[0];
            expect(query.start.toISOString()).toBe('2026-01-01T00:00:00.000Z');
        });
    });

    describe('getMonthToDateSpend — per-credential rollup', () => {
        const v2Config = {
            version: 2 as const,
            credentials: [
                { id: 'cred-a', provider: 'openai' },
                { id: 'cred-b', provider: 'anthropic' },
            ],
            models: [
                { id: 'mdl-1', credentialId: 'cred-a', model: 'gpt-4o' },
                { id: 'mdl-2', credentialId: 'cred-b', model: 'claude' },
            ],
        };

        it.each([true, false])(
            'splits shared IDs by funding source (gateway first %s)',
            async (first) => {
                const model = 'glm-5.3-flash';
                const pairs = [
                    { model, credentialId: 'gw' },
                    { model, credentialId: 'own' },
                ];
                const rows = [
                    {
                        model,
                        credentialId: 'retired',
                        kodusCost: { total: 0.5 },
                        input: 1,
                        output: 0,
                    },
                    { model, credentialId: 'own', input: 10, output: 0 },
                ];
                tokenUsageService.getDailyUsage.mockResolvedValue(
                    first ? rows : [...rows].reverse(),
                );
                modelCostCalculator.spendByModel.mockImplementation(([row]) =>
                    row.kodusCost
                        ? [{ model, spentUsd: 0.5, kodusSpentUsd: 0.5 }]
                        : [{ model, spentUsd: 10 }],
                );
                const config = {
                    version: 2,
                    credentials: [
                        { id: 'gw', provider: 'kodus' },
                        { id: 'own', provider: 'openai_compatible' },
                    ],
                    models: pairs,
                };
                const result = await useCase.getMonthToDateSpend(
                    'org-1',
                    NOW,
                    undefined,
                    config as any,
                );
                expect(
                    [...result.byCredential].sort((a, b) =>
                        a.credentialId.localeCompare(b.credentialId),
                    ),
                ).toEqual([
                    { credentialId: 'own', spentUsd: 10 },
                    { credentialId: 'retired', spentUsd: 0.5 },
                ]);
                expect(result.byModel).toEqual([
                    { model, spentUsd: 10.5, kodusSpentUsd: 0.5 },
                ]);
                expect(result.spentUsd).toBe(10.5);
            },
        );

        it('keeps unstamped spend unattributed after adding matching credentials', async () => {
            tokenUsageService.getDailyUsage.mockResolvedValue([
                { input: 1, output: 1, outputReasoning: 0, model: 'gpt-4o' },
            ]);
            modelCostCalculator.spendByModel.mockResolvedValue([
                { model: 'gpt-4o', spentUsd: 4 },
                { model: 'claude', spentUsd: 6 },
            ]);

            const result = await useCase.getMonthToDateSpend(
                'org-1',
                NOW,
                undefined,
                v2Config,
            );

            expect(result.byCredential).toEqual([
                { credentialId: 'unattributed', spentUsd: 10 },
            ]);
            // Total scope is unchanged by the rollup.
            expect(result.spentUsd).toBe(10);
        });

        it('routes spend for an unconfigured model to the unattributed bucket', async () => {
            modelCostCalculator.spendByModel.mockResolvedValue([
                { model: 'gpt-4o', spentUsd: 4 },
                { model: 'removed-model', spentUsd: 2.5 },
            ]);

            const result = await useCase.getMonthToDateSpend(
                'org-1',
                NOW,
                undefined,
                v2Config,
            );

            expect(result.byCredential).toEqual([
                { credentialId: 'unattributed', spentUsd: 6.5 },
            ]);
        });

        it('prefers the usage-derived credential map when the config name misses (versioned model)', async () => {
            // Usage recorded the response name `claude-3.5` under cred-b, but the
            // config lists the model as `claude` — the config name-map would MISS
            // and dump it to `unattributed`. The usage-derived map attributes it.
            tokenUsageService.getDailyUsage.mockResolvedValue([
                { model: 'gpt-4o' },
                { model: 'claude-3.5', credentialId: 'cred-b' },
            ]);
            modelCostCalculator.spendByModel.mockImplementation(([row]) => [
                { model: row.model, spentUsd: row.credentialId ? 6 : 4 },
            ]);

            const result = await useCase.getMonthToDateSpend(
                'org-1',
                NOW,
                undefined,
                v2Config,
            );

            expect(result.byCredential).toEqual([
                { credentialId: 'unattributed', spentUsd: 4 },
                { credentialId: 'cred-b', spentUsd: 6 }, // claude-3.5 via usage map
            ]);
        });

        it('keeps unstamped spend unattributed when multiple credentials match', async () => {
            const collidingConfig = {
                version: 2 as const,
                credentials: [
                    { id: 'cred-a', provider: 'openai' },
                    { id: 'cred-b', provider: 'openai' },
                ],
                models: [
                    { id: 'mdl-1', credentialId: 'cred-a', model: 'gpt-4o' },
                    { id: 'mdl-2', credentialId: 'cred-b', model: 'gpt-4o' },
                ],
            };
            modelCostCalculator.spendByModel.mockResolvedValue([
                { model: 'gpt-4o', spentUsd: 9 },
            ]);

            const result = await useCase.getMonthToDateSpend(
                'org-1',
                NOW,
                undefined,
                collidingConfig,
            );

            expect(result.byCredential).toEqual([
                { credentialId: 'unattributed', spentUsd: 9 },
            ]);
        });
    });

    describe('getMonthToDateSpend — run-rate projection', () => {
        it('extrapolates spend to a full month at the current pace', async () => {
            modelCostCalculator.spendByModel.mockResolvedValue([
                { model: 'm1', spentUsd: 100 },
            ]);

            const result = await useCase.getMonthToDateSpend('org-1', NOW);

            // ~48.4% through June ⇒ ~100 / 0.484 ≈ 206.6.
            expect(result.runRate.elapsedFraction).toBeCloseTo(0.484, 3);
            expect(result.runRate.projectedMonthlyUsd).toBeCloseTo(206.6, 0);
        });

        it('projects 0 at the first instant of the month (no elapsed time)', async () => {
            const monthStart = new Date(Date.UTC(2026, 5, 1, 0, 0, 0));
            modelCostCalculator.spendByModel.mockResolvedValue([
                { model: 'm1', spentUsd: 100 },
            ]);

            const result = await useCase.getMonthToDateSpend(
                'org-1',
                monthStart,
            );

            expect(result.runRate.elapsedFraction).toBe(0);
            expect(result.runRate.projectedMonthlyUsd).toBe(0);
        });
    });

    describe('getStatus', () => {
        it('evaluates month-to-date spend against the limit (the shared seam)', async () => {
            tokenUsageService.getDailyUsage.mockResolvedValue([
                { input: 1, output: 1, outputReasoning: 0, model: 'm1' },
            ]);
            modelCostCalculator.spendByModel.mockResolvedValue([
                { model: 'm1', spentUsd: 75 },
            ]);

            const status = await useCase.getStatus('org-1', 100, NOW);

            expect(status).toMatchObject({
                organizationId: 'org-1',
                periodKey: '2026-06',
                spentUsd: 75,
                limitUsd: 100,
                pct: 75,
                isOverLimit: false,
                crossedThresholds: [50, 75],
                byModel: [{ model: 'm1', spentUsd: 75 }],
            });
            // The evaluation carries the scope + run-rate readouts too.
            expect(status.byCredential).toEqual([
                { credentialId: 'unattributed', spentUsd: 75 },
            ]);
            expect(status.runRate.projectedMonthlyUsd).toBeGreaterThan(0);
        });

        it('keeps the recorded credential in the status readout', async () => {
            tokenUsageService.getDailyUsage.mockResolvedValue([
                {
                    input: 1,
                    output: 1,
                    outputReasoning: 0,
                    model: 'gpt-4o',
                    credentialId: 'cred-a',
                },
            ]);
            modelCostCalculator.spendByModel.mockResolvedValue([
                { model: 'gpt-4o', spentUsd: 75 },
            ]);
            const v2Config = {
                version: 2 as const,
                credentials: [{ id: 'cred-a', provider: 'openai' }],
                models: [
                    { id: 'mdl-1', credentialId: 'cred-a', model: 'gpt-4o' },
                ],
            };

            const status = await useCase.getStatus(
                'org-1',
                100,
                NOW,
                undefined,
                v2Config,
            );

            expect(status.byCredential).toEqual([
                { credentialId: 'cred-a', spentUsd: 75 },
            ]);
        });

        it('flags over-limit when spend meets or exceeds the limit', async () => {
            tokenUsageService.getDailyUsage.mockResolvedValue([
                { input: 1, output: 1, outputReasoning: 0, model: 'm1' },
            ]);
            modelCostCalculator.spendByModel.mockResolvedValue([
                { model: 'm1', spentUsd: 120 },
            ]);

            const status = await useCase.getStatus('org-1', 100, NOW);

            expect(status.isOverLimit).toBe(true);
            expect(status.crossedThresholds).toEqual([50, 75, 90, 100]);
        });
    });
});
