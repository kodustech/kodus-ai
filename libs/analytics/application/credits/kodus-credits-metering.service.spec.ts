/**
 * Metering sweep — the invariants that make per-span billing safe:
 *  - only `kodus:`-routed spans inside the settled window are read;
 *  - a span is journaled ONCE (unique spanId; a re-read is a no-op) and priced
 *    at the catalog's list rate, cache-aware;
 *  - an unpriced model is journaled but never debited;
 *  - pending charges are debited in batches per team; a failed batch stays
 *    pending (retried next tick) and never advances to `debited`;
 *  - the cursor advances to the window's end on a full read, to the last span
 *    seen on a capped read.
 */
jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    }),
}));

import { kodusModelPricing } from '@libs/llm/providers/kodus/catalog';
import { KodusCreditsLedgerRepository } from '@libs/analytics/infrastructure/adapters/repositories/kodus-credits-ledger.repository';
import {
    DEBIT_BATCH_SIZE,
    KodusCreditsMeteringService,
    SWEEP_INITIAL_LOOKBACK_MS,
    SWEEP_OVERLAP_MS,
    SWEEP_SETTLE_MS,
    SWEEP_SPAN_CAP,
} from './kodus-credits-metering.service';

/** Minimal chainable stand-in for a Mongoose query. */
const chain = (result: unknown) => {
    const q: any = {};
    q.sort = () => q;
    q.limit = () => q;
    q.lean = () => q;
    q.option = () => q;
    q.exec = async () => result;
    return q;
};

type Charge = {
    spanId: string;
    organizationId: string;
    teamId?: string;
    modelId: string;
    amountUsd: number;
    status: string;
    spanAt: Date;
    debitedAt?: Date;
    lastError?: string;
    [k: string]: unknown;
};

function harness(opts: {
    spans?: any[];
    cursor?: Date;
    charges?: Charge[];
    debit?: jest.Mock;
    orgParams?: any[];
}) {
    const charges: Charge[] = opts.charges ?? [];
    const telemetryModel = {
        collection: { name: 'observability_telemetry' },
        aggregate: jest.fn((pipeline: any[]) => {
            const match = pipeline[0].$match;
            const { $gt, $lte } = match.timestamp;
            return chain((opts.spans ?? []).filter(
                (row) => row.timestamp > $gt && row.timestamp <= $lte,
            ));
        }),
    };
    const chargeModel = {
        collection: {
            name: 'kodus_credit_charges',
            indexes: async () => [{ key: { spanId: 1 }, unique: true, name: 'spanId_1' }],
            findOne: jest.fn(async () => null),
        },
        updateOne: jest.fn(async (filter: any, update: any) => {
            const exists = charges.some((c) => c.spanId === filter.spanId);
            if (exists) return { upsertedCount: 0, matchedCount: 1 };
            charges.push({ ...update.$setOnInsert });
            return { upsertedCount: 1, matchedCount: 0 };
        }),
        // The sweep journals with ONE unordered bulkWrite of upserts; the
        // fake keeps the same UNIQUE(spanId) semantics and reports which op
        // indexes inserted, as the driver does via `upsertedIds`.
        bulkWrite: jest.fn(async (ops: any[]) => {
            const upsertedIds: Record<string, string> = {};
            ops.forEach((op, index) => {
                const { filter, update } = op.updateOne;
                const exists = charges.some((c) => c.spanId === filter.spanId);
                if (exists) return;
                charges.push({ ...update.$setOnInsert });
                upsertedIds[String(index)] = `id-${filter.spanId}`;
            });
            return {
                upsertedCount: Object.keys(upsertedIds).length,
                upsertedIds,
            };
        }),
        find: jest.fn((filter: any) =>
            chain(
                charges.filter(
                    (c) =>
                        c.organizationId === filter.organizationId &&
                        (!filter.status || c.status === filter.status),
                ),
            ),
        ),
        updateMany: jest.fn(async (filter: any, update: any) => {
            const ids: string[] = filter.spanId.$in;
            for (const c of charges) {
                if (ids.includes(c.spanId)) Object.assign(c, update.$set);
            }
            return { modifiedCount: ids.length };
        }),
    };
    const sweepState: { cursor?: Date; lastSweepAt?: Date } = opts.cursor
        ? { cursor: opts.cursor }
        : {};
    const sweepStateModel = {
        findOne: jest.fn(() => chain(sweepState.cursor ? sweepState : null)),
        updateOne: jest.fn(async (_f: any, update: any) => {
            Object.assign(sweepState, update.$set);
            return {};
        }),
    };
    const orgParams = {
        find: jest.fn(async () => opts.orgParams ?? []),
    };
    const debit =
        opts.debit ??
        jest.fn(async (_org: any, entries: any[]) => ({
            applied: entries.length,
            skipped: 0,
            appliedUsd: entries.reduce((s, e) => s + e.amountUsd, 0),
            balanceUsd: 10,
            lowBalance: false,
            exhausted: false,
        }));
    const licenseService = { debitCredits: debit };

    const service = new KodusCreditsMeteringService(
        new KodusCreditsLedgerRepository(
            telemetryModel as any,
            chargeModel as any,
            sweepStateModel as any,
        ),
        orgParams as any,
        licenseService as any,
    );
    return { service, charges, telemetryModel, chargeModel, sweepState, debit, orgParams };
}

const NOW = new Date('2026-09-09T12:00:00.000Z');
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

const span = (
    id: string,
    over: Partial<{
        model: string;
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        teamId: string;
        prNumber: number;
        at: Date;
    }> = {},
) => ({
    _id: id,
    correlationId: `run-${id}`,
    timestamp: over.at ?? minutesAgo(10),
    attributes: {
        teamId: over.teamId ?? 'team-1',
        prNumber: over.prNumber ?? 42,
        tu: {
            model: over.model ?? 'fireworks/accounts/fireworks/models/deepseek-v4-flash-0731',
            input: over.input ?? 1_000_000,
            output: over.output ?? 100_000,
            reasoning: 0,
            cacheRead: over.cacheRead ?? 0,
            cacheWrite: over.cacheWrite ?? 0,
            total: (over.input ?? 1_000_000) + (over.output ?? 100_000),
            area: 'review',
            route: 'codeReview',
        },
    },
});

describe('listOrganizationsWithKodusCredential', () => {
    it('returns only orgs whose BYOK config has a kodus credential', async () => {
        const { service } = harness({
            orgParams: [
                {
                    organization: { uuid: 'org-kodus' },
                    configValue: {
                        version: 2,
                        credentials: [{ id: 'k', provider: 'kodus' }],
                        models: [],
                    },
                },
                {
                    organization: { uuid: 'org-own' },
                    configValue: {
                        version: 2,
                        credentials: [{ id: 'a', provider: 'anthropic', apiKey: 'x' }],
                        models: [],
                    },
                },
                { organization: { uuid: 'org-legacy' }, configValue: { main: {} } },
                { organization: undefined, configValue: null },
            ],
        });
        await expect(service.listOrganizationsWithKodusCredential()).resolves.toEqual([
            'org-kodus',
        ]);
    });
});

describe('sweepOrganization — journaling', () => {
    it('reads only kodus-routed, settled spans and journals each once at list price', async () => {
        const { service, charges, telemetryModel, debit } = harness({
            spans: [
                span('s1', { input: 1_000_000, output: 100_000, cacheRead: 400_000, cacheWrite: 100_000 }),
                span('s2', { model: 'fireworks/accounts/fireworks/models/glm-5p3', input: 1_000_000, output: 0 }),
            ],
        });

        const summary = await service.sweepOrganization('org-1', NOW);

        // Query shape: org + settled window + kodus prefix + non-empty usage.
        const pipeline = (telemetryModel.aggregate.mock.calls[0] as any[])[0];
        const filter = pipeline[0].$match;
        expect(filter['attributes.organizationId']).toBe('org-1');
        // The model lives under a dotted key inside `attributes`, so the filter
        // must read it with $getField (a dot path silently matches nothing).
        expect(filter.$expr.$regexMatch.regex).toBe('^kodus:');
        expect(filter.$expr.$regexMatch.input.$ifNull[0].$getField).toEqual({
            field: 'gen_ai.response.model',
            input: '$attributes',
        });
        expect(filter['attributes.tu.total']).toEqual({ $gt: 0 });
        expect(filter.timestamp.$lte.getTime()).toBe(NOW.getTime() - SWEEP_SETTLE_MS);
        expect(filter.timestamp.$gt.getTime()).toBe(NOW.getTime() - SWEEP_INITIAL_LOOKBACK_MS);

        expect(summary.spansSeen).toBe(2);
        expect(summary.journaled).toBe(2);
        const s1 = charges.find((c) => c.spanId === 's1')!;
        // flash: uncached 500K×0.30 + read 400K×0.006 + write 100K×0.30 (no write rate) + out 100K×1.20
        expect(s1.amountUsd).toBeCloseTo(0.3024, 6);
        expect(s1).toMatchObject({
            organizationId: 'org-1',
            teamId: 'team-1',
            correlationId: 'run-s1',
            prNumber: 42,
            modelId: 'fireworks/accounts/fireworks/models/deepseek-v4-flash-0731',
            status: 'debited',
        });
        const s2 = charges.find((c) => c.spanId === 's2')!;
        expect(s2.amountUsd).toBeCloseTo(1.4, 6);

        // Debited in one batch for the team, usageKey = span:<id>.
        expect(debit).toHaveBeenCalledTimes(1);
        const [org, entries] = debit.mock.calls[0];
        expect(org).toEqual({ organizationId: 'org-1', teamId: 'team-1' });
        expect(entries.map((e: any) => e.usageKey)).toEqual(['span:s1', 'span:s2']);
        expect(summary.debited).toBe(2);
        expect(summary.debitedUsd).toBeCloseTo(1.7024, 6);
        expect(summary.balanceUsd).toBe(10);
    });

    it('a re-read span (overlap window) is not journaled or debited twice', async () => {
        const already: Charge = {
            spanId: 's1',
            organizationId: 'org-1',
            teamId: 'team-1',
            modelId: 'fireworks/accounts/fireworks/models/deepseek-v4-flash-0731',
            amountUsd: 1,
            status: 'debited',
            spanAt: minutesAgo(30),
        };
        const { service, charges, debit } = harness({
            spans: [span('s1'), span('s9')],
            charges: [already],
            cursor: minutesAgo(5),
        });

        const summary = await service.sweepOrganization('org-1', NOW);

        expect(summary.journaled).toBe(1);
        expect(charges.filter((c) => c.spanId === 's1')).toHaveLength(1);
        const [, entries] = debit.mock.calls[0];
        expect(entries.map((e: any) => e.usageKey)).toEqual(['span:s9']);
    });

    it.each([20, 45, 80])(
        'debits a %i-minute agent span once when it lands after the cursor has passed its start',
        async (duration) => {
            const spans: ReturnType<typeof span>[] = [];
            const { service, debit, charges } = harness({ spans });
            // The run ends ten minutes before NOW. Its start appears after a
            // delayed flush, while a sweep has already advanced the cursor.
            await service.sweepOrganization('org-1', minutesAgo(2));
            spans.push(span('long-run', { at: minutesAgo(duration + 10) }));
            const first = await service.sweepOrganization('org-1', minutesAgo(1));
            const replay = await service.sweepOrganization('org-1', NOW);

            expect([first.debited, replay.debited]).toEqual([1, 0]);
            expect(charges.map((c) => c.spanId)).toEqual(['long-run']);
            expect(debit).toHaveBeenCalledTimes(1);
        },
    );

    it('re-reads from cursor − overlap, and advances the cursor to the window end', async () => {
        const cursor = minutesAgo(20);
        const { service, telemetryModel, sweepState } = harness({ spans: [], cursor });

        await service.sweepOrganization('org-1', NOW);

        const filter = (telemetryModel.aggregate.mock.calls[0] as any[])[0][0].$match;
        expect(filter.timestamp.$gt.getTime()).toBe(cursor.getTime() - SWEEP_OVERLAP_MS);
        expect(sweepState.cursor!.getTime()).toBe(NOW.getTime() - SWEEP_SETTLE_MS);
    });

    it('does not advance the sweep or debit when span uniqueness is missing', async () => {
        const { service, chargeModel, sweepState, debit } = harness({ spans: [span('s1')] });
        chargeModel.collection.indexes = async () => [];
        await expect(service.sweepOrganization('org-1', NOW)).rejects.toThrow(
            new Error('Kodus credits require a unique spanId index'),
        );
        expect(sweepState.cursor).toBeUndefined();
        expect(chargeModel.bulkWrite).not.toHaveBeenCalled();
        expect(debit).not.toHaveBeenCalled();
    });

    it('blocks a listed index that is still building', async () => {
        const { service, chargeModel, sweepState, debit } = harness({ spans: [span('s1')] });
        const building = new Error('hint provided does not correspond to an existing index');
        chargeModel.collection.findOne.mockRejectedValueOnce(building);
        await expect(service.sweepOrganization('org-1', NOW)).rejects.toBe(building);
        expect(chargeModel.collection.findOne.mock.calls).toEqual([
            [{ spanId: '__index_readiness__' }, { hint: 'spanId_1', projection: { _id: 1 } }],
        ]);
        expect(sweepState.cursor).toBeUndefined();
        expect(chargeModel.bulkWrite).not.toHaveBeenCalled();
        expect(debit).not.toHaveBeenCalled();
    });

    it('retries the window if journaling fails after reading the spans', async () => {
        const { service, chargeModel, sweepState, debit } = harness({ spans: [span('s1')] });
        chargeModel.bulkWrite.mockRejectedValueOnce(new Error('index removed'));
        const failed = await service.sweepOrganization('org-1', NOW);
        expect(failed.failed).toBe(1);
        expect(sweepState.cursor).toBeUndefined();
        expect(debit).not.toHaveBeenCalled();
        const retried = await service.sweepOrganization('org-1', NOW);
        expect(retried.journaled).toBe(1);
        expect(retried.debited).toBe(1);
    });

    it('settles already journaled charges once while a persistent write failure holds the cursor', async () => {
        const { service, chargeModel, sweepState, debit, charges } = harness({
            spans: [span('broken')],
            charges: [{
                spanId: 'prior', organizationId: 'org-1', teamId: 'team-1',
                modelId: 'kodus:model', amountUsd: 0.01,
                status: 'pending', spanAt: minutesAgo(30),
            }],
        });
        chargeModel.bulkWrite.mockRejectedValue(new Error('write refused'));
        const first = await service.sweepOrganization('org-1', NOW);
        const second = await service.sweepOrganization('org-1', NOW);
        expect([first.failed, second.failed]).toEqual([1, 1]);
        expect([first.debited, second.debited]).toEqual([1, 0]);
        expect(charges[0].status).toBe('debited');
        expect(debit).toHaveBeenCalledTimes(1);
        expect(sweepState.cursor).toBeUndefined();
    });

    it('keeps the cursor when a capped page contains only late publications', async () => {
        const cursor = minutesAgo(5);
        const spans = Array.from({ length: SWEEP_SPAN_CAP }, (_, i) => ({
            ...span(`late-${i}`, { at: minutesAgo(60) }),
            kodusPublishedAt: minutesAgo(3),
        }));
        const { service, sweepState } = harness({ spans, cursor });

        const summary = await service.sweepOrganization('org-1', NOW);

        expect(summary.journaled).toBe(SWEEP_SPAN_CAP);
        expect(sweepState.cursor).toEqual(cursor);
    });

    it('on a capped read the cursor stops at the last span seen (no gap)', async () => {
        const spans = Array.from({ length: SWEEP_SPAN_CAP }, (_, i) =>
            span(`s${i}`, { at: minutesAgo(60 - (i % 50)) }),
        );
        const last = new Date(Math.max(...spans.map((s) => s.timestamp.getTime())));
        const { service, sweepState } = harness({ spans });

        await service.sweepOrganization('org-1', NOW);

        expect(sweepState.cursor!.getTime()).toBe(last.getTime());
    });

    it('an unlisted model is journaled as unpriced and NEVER debited', async () => {
        const { service, charges, debit } = harness({
            spans: [span('s1', { model: 'anthropic/claude-sonnet-4-6' })],
        });

        const summary = await service.sweepOrganization('org-1', NOW);

        expect(summary.unpriced).toBe(1);
        expect(charges[0]).toMatchObject({ status: 'unpriced', amountUsd: 0 });
        expect(debit).not.toHaveBeenCalled();
    });
});

describe('sweepOrganization — debiting', () => {
    it('groups pending charges by team and batches at DEBIT_BATCH_SIZE', async () => {
        const pending: Charge[] = [];
        for (let i = 0; i < DEBIT_BATCH_SIZE + 3; i++) {
            pending.push({
                spanId: `a${i}`,
                organizationId: 'org-1',
                teamId: 'team-A',
                modelId: 'fireworks/accounts/fireworks/models/deepseek-v4-flash-0731',
                amountUsd: 0.01,
                status: 'pending',
                spanAt: minutesAgo(30),
            });
        }
        pending.push({
            spanId: 'b0',
            organizationId: 'org-1',
            teamId: 'team-B',
            modelId: 'fireworks/accounts/fireworks/models/deepseek-v4-flash-0731',
            amountUsd: 0.5,
            status: 'pending',
            spanAt: minutesAgo(30),
        });
        const { service, debit, charges } = harness({
            spans: [],
            charges: pending,
            cursor: minutesAgo(3),
        });

        const summary = await service.sweepOrganization('org-1', NOW);

        const calls = debit.mock.calls.map(([org, entries]: any) => [org.teamId, entries.length]);
        expect(calls).toEqual(
            expect.arrayContaining([
                ['team-A', DEBIT_BATCH_SIZE],
                ['team-A', 3],
                ['team-B', 1],
            ]),
        );
        expect(summary.debited).toBe(DEBIT_BATCH_SIZE + 4);
        expect(charges.every((c) => c.status === 'debited' && c.debitedAt)).toBe(true);
    });

    it('a failed debit leaves the batch pending (retried next tick) and records the error', async () => {
        const pending: Charge = {
            spanId: 'p1',
            organizationId: 'org-1',
            teamId: 'team-1',
            modelId: 'fireworks/accounts/fireworks/models/deepseek-v4-flash-0731',
            amountUsd: 0.2,
            status: 'pending',
            spanAt: minutesAgo(30),
        };
        const debit = jest.fn().mockRejectedValue(new Error('billing 503'));
        const { service, charges } = harness({
            spans: [],
            charges: [pending],
            cursor: minutesAgo(3),
            debit,
        });

        const summary = await service.sweepOrganization('org-1', NOW);

        expect(summary.failed).toBe(1);
        expect(summary.debited).toBe(0);
        expect(charges[0]).toMatchObject({ status: 'pending', lastError: 'billing 503' });

        // Next tick: billing is back → the same charge is debited.
        debit.mockResolvedValue({ applied: 1, skipped: 0, appliedUsd: 0.2, balanceUsd: 1 });
        const again = await service.sweepOrganization('org-1', NOW);
        expect(again.debited).toBe(1);
        expect(charges[0].status).toBe('debited');
    });
});

it.each([
    ['deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-fast', 0.01, 0.002, 0.08, 0.014],
    ['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash-1214', 0.04, 0.003, 0.12, 0.0335],
] as const)('bills %s once from its serving quote and never guesses a missing quote', async (
    model, served, inputPerMillion, cacheReadPerMillion, outputPerMillion, amountUsd,
) => {
    const previous = process.env.API_KODUS_PROVIDER_MODELS;
    process.env.API_KODUS_PROVIDER_MODELS = 'deepseek-v4.1-flash-1214';
    try {
        expect(kodusModelPricing(model)?.inputPerMillion).toBe(
            model === 'deepseek-v4.1-flash-1214' ? 0.08 : undefined,
        );
        const usage = span('served', { model, cacheRead: 500000 });
        const kodusReceipt = {
            selection: model, upstream: 'refuseless', model: served, fallback: true,
            verifiedAt: minutesAgo(11).toISOString(),
            pricing: { inputPerMillion, cacheReadPerMillion, outputPerMillion },
        };
        const { service, charges, debit } = harness({ spans: [
            { ...usage, attributes: { ...usage.attributes, kodusReceipt } },
            span('missing', { model }),
        ] });
        await service.sweepOrganization('org-1', NOW);
        await service.sweepOrganization('org-1', NOW);
        expect(charges[0]).toMatchObject({ receipt: kodusReceipt, amountUsd, status: 'debited' });
        expect(charges[1].status).toBe('unpriced');
        expect(debit).toHaveBeenCalledTimes(1);
    } finally {
        if (previous === undefined) delete process.env.API_KODUS_PROVIDER_MODELS;
        else process.env.API_KODUS_PROVIDER_MODELS = previous;
    }
});
