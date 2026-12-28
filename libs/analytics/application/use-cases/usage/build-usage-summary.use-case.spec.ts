import { PricingResolver } from './pricing-resolver';
import { MonthlySpendUseCase } from './monthly-spend.use-case';
import { ModelCostCalculator } from './model-cost-calculator';
import { kodusModelUsageCostUsd } from '@libs/llm/providers/kodus/usage-cost';
import { BuildUsageSummaryUseCase } from './build-usage-summary.use-case';
import {
    BaseUsageContract,
    TierUsage,
} from '@libs/analytics/domain/token-usage/types/tokenUsage.types';

const tier = (o: Partial<TierUsage> = {}): TierUsage => ({
    input: 0,
    output: 0,
    total: 0,
    outputReasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    ...o,
});

/**
 * BuildUsageSummaryUseCase.enrich() is the app-layer that turns the read's
 * per-bracket token counts into US$ via the calculator — the N-tier cost
 * assembly the wire depends on. Exercised through execute().
 */
describe('BuildUsageSummaryUseCase.execute (enrich)', () => {
    const makeUseCase = (
        byModel: BaseUsageContract[],
        rates: Record<string, any>,
    ) => {
        const tokenUsageService = {
            getSummary: jest.fn().mockResolvedValue({
                model: '',
                input: 0,
                output: 0,
                total: 0,
                outputReasoning: 0,
                cacheRead: 0,
                cacheWrite: 0,
            }),
            getUsageOverview: jest.fn().mockResolvedValue({ byModel }),
            getSummaryByModel: jest.fn().mockResolvedValue(byModel),
        };
        const pricingResolver = {
            resolve: jest.fn(async (model: string) => ({
                model,
                source: 'catalog',
                priced: true,
                rates: rates[model],
            })),
        };
        const cacheService = {
            getFromCache: jest.fn().mockResolvedValue(null),
            addToCache: jest.fn(),
        };
        return new BuildUsageSummaryUseCase(
            tokenUsageService as any,
            pricingResolver as any,
            cacheService as any,
        );
    };

    it('keeps a missing rate visible alongside a known debit for the same model', async () => {
        const row = {
            ...tier(),
            model: 'glm',
            kodusCost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
            },
            kodusPricingMissing: true,
        };
        const paid = {
            ...tier(),
            model: 'glm',
            kodusCost: { ...row.kodusCost, input: 2, total: 2 },
        };
        for (const rows of [
            [row, paid],
            [paid, row],
        ]) {
            const result = await makeUseCase(rows, {}).execute({
                organizationId: 'org',
                start: new Date(0),
                end: new Date(1),
                byok: true,
            });
            expect(
                result.byModel.map((r) => [
                    r.pricingSource,
                    r.cost.total,
                    r.kodusPricingMissing,
                ]),
            ).toEqual([['missing', 2, true]]);
        }
    });

    it.each([
        'fireworks/accounts/fireworks/models/glm-5p3-flash',
        'glm-5.3-flash',
    ])(
        'matches the wallet only for confirmed Kodus credentials on %s',
        async (model) => {
            const row = {
                model,
                input: 1_000_000,
                output: 0,
                total: 1_000_000,
                cacheRead: 500_000,
                outputReasoning: 0,
            };
            const byModel = ['gateway', 'customer', undefined].map(
                (credentialId) => ({ ...row, credentialId }),
            );
            const service = {
                getSummary: async () => ({}),
                getDailyUsage: async () => byModel,
                getUsageOverview: async () => ({ byModel }),
                getSummaryByModel: async () => byModel,
            } as any;
            const resolver = new PricingResolver({ execute: jest.fn() } as any);
            const cache = {
                getFromCache: jest.fn(),
                addToCache: jest.fn(),
            } as any;
            const summary = new BuildUsageSummaryUseCase(
                service,
                resolver,
                cache,
            );
            const monthly = new MonthlySpendUseCase(
                service,
                new ModelCostCalculator(resolver),
            );
            const overrides = {
                [model]: {
                    input: 9e-6,
                    output: 0,
                    cacheRead: 1e-6,
                    cacheWrite: 0,
                },
            };
            const config = {
                version: 2,
                credentials: [
                    { id: 'gateway', provider: 'kodus' },
                    { id: 'customer', provider: 'openai_compatible' },
                ],
                models: [{ credentialId: 'customer', model }],
            } as any;
            const routes = {
                gatewayIds: ['gateway'],
                slots: [{ credentialId: 'customer', model }],
            };
            const query = {
                organizationId: 'org',
                byok: true,
                start: new Date(0),
                end: new Date(),
            } as any;
            const gateway = model.includes('/')
                ? kodusModelUsageCostUsd(model, row)!
                : 0;
            const report = await summary.execute(query, overrides, routes);
            const overview = await summary.executeOverview(
                query,
                overrides,
                routes,
            );
            expect(overview.summary.byModel).toEqual(report.byModel);
            expect(report.totalCost.total).toBe(10 + gateway);
            expect(report.byModel[0].ownKeyCostUsd).toBe(10);
            expect(report.byModel[0].pricingSource).toBe(
                gateway ? 'manual' : 'missing',
            );
            const spend = await monthly.getMonthToDateSpend(
                'org',
                new Date(),
                overrides,
                config,
            );
            expect(spend.byModel).toEqual([
                { model, spentUsd: 10 + gateway, kodusSpentUsd: gateway },
            ]);
            expect(spend.byCredential.map((item) => item.spentUsd)).toEqual([
                gateway,
                5,
                5,
            ]);
        },
    );

    it.each([
        [true, 'gateway', undefined, []],
        [false, 'gateway', undefined, []],
        [false, 'own', 9, []],
        [true, 'gateway', 9, ['own', 'gateway']],
        [false, 'own', undefined, ['gateway']],
        [true, 'own', undefined, ['retired']],
    ] as const)(
        'does not label historical Kodus spend as own-key usage (receipt first: %s)',
        async (first, credentialId, expected, stamps) => {
            const model = 'fireworks/accounts/fireworks/models/glm-5p3-flash';
            const old = {
                credentialId: stamps[0],
                model,
                input: 60000000,
                total: 60000000,
                output: 0,
                outputReasoning: 0,
            };
            const current = {
                ...old,
                credentialId: stamps[0] === 'retired' ? 'retired' : 'gateway',
                input: 10000000,
                total: 10000000,
                kodusCost: {
                    input: 1.5,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    total: 1.5,
                },
                kodusRates: [
                    {
                        inputPerMillion: 0.15,
                        outputPerMillion: 0.5,
                        cacheReadPerMillion: 0.03,
                    },
                ],
            };
            const zero = { default: 0 };
            const useCase = makeUseCase(
                first ? [current, old] : [old, current],
                {
                    [model]: {
                        input: { default: 0.15 / 1e6 },
                        output: zero,
                        cacheRead: zero,
                        cacheWrite: zero,
                    },
                },
            );
            const routes = {
                gatewayIds: ['gateway'],
                slots: [{ model, credentialId }],
            };
            const query = {
                organizationId: 'org',
                byok: true,
                start: new Date(0),
                end: new Date(),
            } as any;
            const report = await useCase.execute(query, undefined, routes);
            const overview = await useCase.executeOverview(
                query,
                undefined,
                routes,
            );
            expect(overview.summary.byModel).toEqual(report.byModel);
            expect(report.byModel).toHaveLength(1);
            expect(report.byModel[0].cost.total).toBe(10.5);
            expect(report.byModel[0].ownKeyCostUsd).toBe(expected);
            expect(report.byModel[0].kodusRates).toEqual(current.kodusRates);
        },
    );

    it('prices the gateway and customer key separately before combining the same model', async () => {
        const row = {
            model: 'kimi-k3.1-pro',
            input: 1000000,
            output: 0,
            total: 1000000,
            outputReasoning: 0,
        };
        const kodusCost = {
            input: 0.25,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0.25,
        };
        const useCase = makeUseCase(
            [
                { ...row, kodusCost, kodusCacheSavings: 0.05 },
                { ...row, cacheRead: 250000 },
            ],
            {
                [row.model]: {
                    input: { default: 1e-6 },
                    output: { default: 0 },
                    cacheRead: { default: 0 },
                    cacheWrite: { default: 0 },
                },
            },
        );
        const report = await useCase.execute({} as any);
        expect(report.byModel.map((r) => [r.input, r.cost.total])).toEqual([
            [2000000, 1],
        ]);
        expect(report.byModel[0].ownKeyCostUsd).toBe(0.75);
        expect(report.byModel[0].kodusCost).toEqual(kodusCost);
        expect(report.totalCost.total).toBe(1);
        expect(report.byModel[0].kodusCacheSavings).toBeCloseTo(0.3, 10);
    });

    it('merges customer tiers with their matching gateway debit buckets', async () => {
        const model = 'tiered';
        const tiny = tier({ input: 10, total: 10 });
        const big = tier({ input: 20, total: 20 });
        const zero = {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0,
        };
        const debit = { ...zero, input: 1, total: 1 };
        const paid = {
            model,
            ...big,
            byTier: [tier(), big],
            costByTier: [zero, debit],
            kodusCost: debit,
        };
        const own = { model, ...tiny, byTier: [tiny, tier()] };
        const rates = {
            tiered: {
                input: { default: 0.2 },
                output: { default: 0 },
                cacheRead: { default: 0 },
                cacheWrite: { default: 0 },
            },
        };
        for (const rows of [
            [paid, own],
            [own, paid],
        ]) {
            const report = await makeUseCase(rows, rates).execute({} as any);
            expect(report.byModel[0].byTier).toEqual([tiny, big]);
            expect(report.byModel[0].costByTier).toEqual([
                { ...zero, input: 2, total: 2 },
                debit,
            ]);
            expect(report.byModel[0].kodusCost).toEqual(debit);
            expect(report.totalCost.total).toBe(3);
        }
    });

    it('retains bracket totals and catalog savings across customer credential rotation', async () => {
        const row = {
            model: 'tiered',
            input: 1000000,
            output: 0,
            total: 1000000,
            outputReasoning: 0,
            cacheRead: 250000,
            byTier: [
                tier({ input: 1000000, total: 1000000, cacheRead: 250000 }),
            ],
        };
        const zero = { default: 0 };
        const report = await makeUseCase(
            ['old', 'new'].map((credentialId) => ({ ...row, credentialId })),
            {
                tiered: {
                    input: { default: 1e-6 },
                    output: zero,
                    cacheRead: zero,
                    cacheWrite: zero,
                },
            },
        ).execute({} as any);
        const [merged] = report.byModel;
        expect(merged.byTier).toEqual([
            tier({ input: 2000000, total: 2000000, cacheRead: 500000 }),
        ]);
        expect(merged.costByTier?.[0].total).toBe(1.5);
        expect(merged.catalogCacheSavings).toBe(0.5);
        expect(merged.kodusCacheSavings).toBeUndefined();
    });

    it('marks the cost of a model whose price is a guess, and asks with who bills it', async () => {
        const rate = { default: 1 };
        const rates = {
            input: rate,
            output: rate,
            cacheRead: rate,
            cacheWrite: rate,
        };
        const useCase = makeUseCase(
            [
                { ...tier({ input: 1 }), model: 'guess' },
                { ...tier({ input: 1 }), model: 'known' },
            ] as any,
            { guess: rates, known: rates },
        );
        const resolver = (useCase as any).pricingResolver;
        resolver.resolve.mockImplementation(
            async (model: string, _: unknown, endpoint?: string) => ({
                model,
                source: 'catalog',
                priced: true,
                rates,
                ...(endpoint === 'gateway' && { estimated: true }),
            }),
        );
        const report = await useCase.execute({} as any, undefined, {
            gatewayIds: [],
            slots: [],
            // The config keeps the provider prefix; usage does not.
            endpoints: { 'openai_compatible:guess': 'gateway' },
        });
        expect(report.byModel.map((r) => [r.model, r.priceEstimated])).toEqual([
            ['guess', true],
            ['known', undefined],
        ]);
    });

    it('prices a flat (non-tiered) model at the default rate', async () => {
        const useCase = makeUseCase(
            [
                {
                    model: 'flat',
                    input: 1_000_000,
                    output: 400_000,
                    total: 1_400_000,
                    outputReasoning: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                },
            ],
            {
                flat: {
                    input: { default: 2e-6 },
                    output: { default: 10e-6 },
                    cacheRead: { default: 0 },
                    cacheWrite: { default: 0 },
                },
            },
        );

        const report = await useCase.execute({} as any);
        const row = report.byModel[0];

        expect(row.cost.input).toBeCloseTo(1_000_000 * 2e-6, 10);
        expect(row.cost.output).toBeCloseTo(400_000 * 10e-6, 10);
        expect(row.costByTier).toBeUndefined();
        expect(report.totalCost.total).toBeCloseTo(row.cost.total, 10);
    });

    it('prices a 3-bracket model per bracket and aligns costByTier with byTier', async () => {
        const useCase = makeUseCase(
            [
                {
                    model: 'doubao',
                    input: 600_000,
                    output: 0,
                    total: 600_000,
                    outputReasoning: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    byTier: [
                        tier({ input: 100_000, total: 100_000 }),
                        tier({ input: 200_000, total: 200_000 }),
                        tier({ input: 300_000, total: 300_000 }),
                    ],
                },
            ],
            {
                doubao: {
                    input: {
                        default: 1e-6,
                        tiers: [
                            { threshold: 32_000, rate: 2e-6 },
                            { threshold: 128_000, rate: 4e-6 },
                        ],
                    },
                    output: { default: 0 },
                    cacheRead: { default: 0 },
                    cacheWrite: { default: 0 },
                },
            },
        );

        const report = await useCase.execute({} as any);
        const row = report.byModel[0];

        // costByTier is index-aligned with byTier (3 brackets).
        expect(row.costByTier).toHaveLength(3);
        expect(row.costByTier![0].input).toBeCloseTo(100_000 * 1e-6, 10);
        expect(row.costByTier![1].input).toBeCloseTo(200_000 * 2e-6, 10);
        expect(row.costByTier![2].input).toBeCloseTo(300_000 * 4e-6, 10);
        // cost.input is the sum across brackets: 0.10 + 0.40 + 1.20 = 1.70
        expect(row.cost.input).toBeCloseTo(1.7, 10);
    });
});
