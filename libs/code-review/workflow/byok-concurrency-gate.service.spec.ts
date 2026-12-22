// The gate resolves the codeReview slot through StaticTaskStrategy, whose
// capability gate consults the provider REGISTRY. Mock it capable so any v2
// model routes (the gate's own logic — not routing — is under test here).
jest.mock('@libs/llm/providers', () => ({
    REGISTRY: {
        has: (_p: string) => true,
        get: (_p: string) => ({
            capabilities: (_model: string) => ({
                structuredOutput: 'json_schema',
                toolCalling: 'native',
            }),
        }),
    },
}));

import { ByokConcurrencyGateService } from './byok-concurrency-gate.service';
import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';

const BASE_DELAY_MS = 15_000;
const MAX_DELAY_MS = 5 * 60_000; // 300_000
const MAX_DEFERRALS = 10;
const SECURITY_SCAN_MAX_DEFERRALS = 100; // ≈ 8 h at MAX_DELAY_MS

type Lock = { release: jest.Mock };

const makeJob = (overrides: Partial<any> = {}): any => ({
    id: 'job-1',
    correlationId: 'corr-1',
    workflowType: 'code_review',
    handlerType: 'agent_review',
    organizationAndTeamData: {
        organizationId: 'org-1',
        teamId: 'team-1',
    },
    metadata: {},
    ...overrides,
});

// A v2 BYOK blob that routes `codeReview` to a single anthropic model carrying
// the given maxConcurrentRequests. This is the stored shape the gate now reads
// (native — no legacy {main,fallback}).
const makeV2Config = (
    overrides: { maxConcurrentRequests?: number } = {},
): any => ({
    version: 2,
    credentials: [{ id: 'c1', provider: 'anthropic', apiKey: 'sk-test' }],
    models: [
        {
            id: 'm1',
            credentialId: 'c1',
            model: 'claude-sonnet-4-5',
            maxConcurrentRequests: overrides.maxConcurrentRequests ?? 3,
        },
    ],
    routing: { defaultModelId: 'm1' },
});

describe('ByokConcurrencyGateService', () => {
    let service: ByokConcurrencyGateService;
    let orgParamsService: { findByKey: jest.Mock };
    let distributedLockService: { acquire: jest.Mock };
    let jobRepository: { update: jest.Mock; findMany: jest.Mock };
    let outboxRepository: { create: jest.Mock };
    let messageBroker: { transformMessageToMessageBroker: jest.Mock };

    beforeEach(() => {
        orgParamsService = { findByKey: jest.fn() };
        distributedLockService = { acquire: jest.fn() };
        jobRepository = {
            update: jest.fn().mockResolvedValue(undefined),
            findMany: jest.fn().mockResolvedValue({ data: [], total: 0 }),
        };
        outboxRepository = { create: jest.fn().mockResolvedValue(undefined) };
        messageBroker = {
            transformMessageToMessageBroker: jest.fn(
                ({ message }) => message as unknown,
            ),
        };

        service = new ByokConcurrencyGateService(
            orgParamsService as any,
            distributedLockService as any,
            jobRepository as any,
            outboxRepository as any,
            messageBroker as any,
        );
    });

    describe('tryEnter — short circuits to unlimited', () => {
        it('returns unlimited when no organizationId is on the job', async () => {
            const result = await service.tryEnter(
                makeJob({ organizationAndTeamData: null }),
            );
            expect(result).toEqual({ kind: 'unlimited' });
            expect(orgParamsService.findByKey).not.toHaveBeenCalled();
        });

        it('returns unlimited when there is no BYOK config', async () => {
            orgParamsService.findByKey.mockResolvedValue(null);
            const result = await service.tryEnter(makeJob());
            expect(result).toEqual({ kind: 'unlimited' });
        });

        it('returns unlimited when maxConcurrentRequests is 0 or unset', async () => {
            orgParamsService.findByKey.mockResolvedValue({
                configValue: makeV2Config({ maxConcurrentRequests: 0 }),
            });

            const result = await service.tryEnter(makeJob());
            expect(result).toEqual({ kind: 'unlimited' });
        });

        it('returns unlimited when BYOK lookup throws (graceful degradation)', async () => {
            orgParamsService.findByKey.mockRejectedValue(new Error('db down'));
            const result = await service.tryEnter(makeJob());
            expect(result).toEqual({ kind: 'unlimited' });
        });
    });

    describe('tryEnter — slot acquisition', () => {
        beforeEach(() => {
            orgParamsService.findByKey.mockResolvedValue({
                configValue: makeV2Config({ maxConcurrentRequests: 3 }),
            });
        });

        it('returns acquired with the lock when slot 0 is free', async () => {
            const lock: Lock = { release: jest.fn() };
            distributedLockService.acquire.mockResolvedValueOnce(lock);

            const result = await service.tryEnter(makeJob());

            expect(result).toEqual({ kind: 'acquired', lock });
            expect(distributedLockService.acquire).toHaveBeenCalledTimes(1);
            expect(distributedLockService.acquire.mock.calls[0][0]).toMatch(
                /:slot:0$/,
            );
        });

        it('iterates through slots until one is free', async () => {
            const lock: Lock = { release: jest.fn() };
            distributedLockService.acquire
                .mockResolvedValueOnce(null) // slot 0 busy
                .mockResolvedValueOnce(null) // slot 1 busy
                .mockResolvedValueOnce(lock); // slot 2 free

            const result = await service.tryEnter(makeJob());

            expect(result).toEqual({ kind: 'acquired', lock });
            expect(distributedLockService.acquire).toHaveBeenCalledTimes(3);
            expect(distributedLockService.acquire.mock.calls[2][0]).toMatch(
                /:slot:2$/,
            );
        });

        it('defers the job when all 3 slots are busy', async () => {
            distributedLockService.acquire.mockResolvedValue(null);

            const result = await service.tryEnter(makeJob());

            expect(result.kind).toBe('deferred');
            if (result.kind !== 'deferred') return;
            expect(result.deferredCount).toBe(1);
            expect(result.delayMs).toBe(BASE_DELAY_MS);
            expect(distributedLockService.acquire).toHaveBeenCalledTimes(3);
        });
    });

    describe('tryEnter — backoff schedule', () => {
        beforeEach(() => {
            orgParamsService.findByKey.mockResolvedValue({
                configValue: makeV2Config({ maxConcurrentRequests: 1 }),
            });
            distributedLockService.acquire.mockResolvedValue(null);
        });

        it.each([
            { prior: 0, expectedDelay: BASE_DELAY_MS, expectedCount: 1 }, // 15s
            { prior: 2, expectedDelay: 4 * BASE_DELAY_MS, expectedCount: 3 }, // 60s
            { prior: 5, expectedDelay: MAX_DELAY_MS, expectedCount: 6 }, // capped at 300s
        ])(
            'deferredCount=$expectedCount → delayMs=$expectedDelay',
            async ({ prior, expectedDelay, expectedCount }) => {
                const job = makeJob({
                    metadata: {
                        byokConcurrencyGate: { deferredCount: prior },
                    },
                });

                const result = await service.tryEnter(job);

                expect(result.kind).toBe('deferred');
                if (result.kind !== 'deferred') return;
                expect(result.deferredCount).toBe(expectedCount);
                expect(result.delayMs).toBe(expectedDelay);
            },
        );

        // A non-number would otherwise be string-concatenated ('5' + 1).
        it('treats a non-numeric or missing stored count as a first deferral', async () => {
            for (const metadata of [
                { byokConcurrencyGate: { deferredCount: '5' } },
                null,
            ]) {
                const result = await service.tryEnter(makeJob({ metadata }));
                expect(result).toEqual({
                    kind: 'deferred',
                    deferredCount: 1,
                    delayMs: BASE_DELAY_MS,
                });
            }
        });

        // This branch used to force-acquire `slot:0` with a 30 s TTL when no
        // slot came free: the TTL auto-released the lock while the review was
        // still running, so the next job entered on the freed slot and two
        // reviews ran concurrently — the limit the gate exists to enforce,
        // defeated by the gate's own exhaustion path (#2234). Exhaustion must
        // never acquire, and no acquire may ever carry a TTL.
        it('never force-acquires when deferred count exceeds MAX_DEFERRALS (10)', async () => {
            distributedLockService.acquire.mockResolvedValue(null);

            const job = makeJob({
                metadata: {
                    byokConcurrencyGate: { deferredCount: MAX_DEFERRALS },
                },
            });

            const result = await service.tryEnter(job);

            expect(result).toEqual({
                kind: 'exhausted',
                deferredCount: MAX_DEFERRALS + 1,
            });
            // Only the normal loop's attempt (maxConcurrentRequests=1 → one
            // call), and it carries no options — no TTL, ever.
            expect(distributedLockService.acquire).toHaveBeenCalledTimes(1);
            expect(
                distributedLockService.acquire.mock.calls[0][1],
            ).toBeUndefined();
        });

        // The cap has to hold however far past it the counter already is --
        // a job that came back at 451 must not get a 452nd deferral.
        it('stays terminal for a job already far past the cap', async () => {
            distributedLockService.acquire.mockResolvedValue(null);

            const job = makeJob({
                metadata: {
                    byokConcurrencyGate: { deferredCount: 451 },
                },
            });

            const result = await service.tryEnter(job);

            expect(result).toEqual({ kind: 'exhausted', deferredCount: 452 });
        });
    });

    // #3192 review: a scan slice queues its continuation before the slot
    // is released, so it re-acquires within seconds — at limit 1 a scan would
    // hold the only slot for its whole run and starve a deferred review into
    // terminal failure (pre-fix, scans bypassed the gate and reviews ran).
    // Scans yield to queued reviews; reviews keep their ~33-min budget, scans
    // get a far larger one so yielding never becomes a failed scan.
    describe('tryEnter — scans yield to waiting reviews', () => {
        const scanJob = (overrides: Partial<any> = {}) =>
            makeJob({ workflowType: 'SECURITY_SCAN', ...overrides });

        it('defers entirely at limit 1 when a review is waiting (no slot taken)', async () => {
            orgParamsService.findByKey.mockResolvedValue({
                configValue: makeV2Config({ maxConcurrentRequests: 1 }),
            });
            jobRepository.findMany.mockResolvedValue({
                data: [{ id: 'review-1', workflowType: 'CODE_REVIEW' }],
                total: 1,
            });

            const result = await service.tryEnter(scanJob());

            // cap = 0 → the slot loop never runs
            expect(distributedLockService.acquire).not.toHaveBeenCalled();
            expect(result.kind).toBe('deferred');
        });

        it('caps at limit - 1 slots at limit >= 2 when a review is waiting', async () => {
            orgParamsService.findByKey.mockResolvedValue({
                configValue: makeV2Config({ maxConcurrentRequests: 3 }),
            });
            jobRepository.findMany.mockResolvedValue({
                data: [{ id: 'review-1', workflowType: 'CODE_REVIEW' }],
                total: 1,
            });
            distributedLockService.acquire.mockResolvedValue(null); // all busy

            const result = await service.tryEnter(scanJob());

            // cap = 2 → only slots 0 and 1 tried; the last slot (2) is reserved
            expect(distributedLockService.acquire).toHaveBeenCalledTimes(2);
            expect(distributedLockService.acquire.mock.calls[1][0]).toMatch(
                /:slot:1$/,
            );
            expect(result.kind).toBe('deferred');
        });

        it('takes a slot when no review is waiting', async () => {
            orgParamsService.findByKey.mockResolvedValue({
                configValue: makeV2Config({ maxConcurrentRequests: 3 }),
            });
            jobRepository.findMany.mockResolvedValue({ data: [], total: 0 });
            const lock: Lock = { release: jest.fn() };
            distributedLockService.acquire.mockResolvedValue(lock);

            const result = await service.tryEnter(scanJob());

            expect(result).toEqual({ kind: 'acquired', lock });
            expect(distributedLockService.acquire).toHaveBeenCalledTimes(1);
        });

        it('checks both review workflow types before yielding', async () => {
            orgParamsService.findByKey.mockResolvedValue({
                configValue: makeV2Config({ maxConcurrentRequests: 1 }),
            });
            // CODE_REVIEW empty, CLI_CODE_REVIEW has one → still yields
            jobRepository.findMany
                .mockResolvedValueOnce({ data: [], total: 0 })
                .mockResolvedValueOnce({
                    data: [{ id: 'cli-1', workflowType: 'CLI_CODE_REVIEW' }],
                    total: 1,
                });

            const result = await service.tryEnter(scanJob());

            expect(jobRepository.findMany).toHaveBeenCalledTimes(2);
            expect(distributedLockService.acquire).not.toHaveBeenCalled();
            expect(result.kind).toBe('deferred');
        });

        it('does not exhaust at the review cap — scans get a far larger budget', async () => {
            orgParamsService.findByKey.mockResolvedValue({
                configValue: makeV2Config({ maxConcurrentRequests: 1 }),
            });
            jobRepository.findMany.mockResolvedValue({ data: [], total: 0 });
            distributedLockService.acquire.mockResolvedValue(null);

            // At the REVIEW cap (10) a review exhausts here; a scan must defer
            // instead (its budget is SECURITY_SCAN_MAX_DEFERRALS).
            const job = scanJob({
                metadata: {
                    byokConcurrencyGate: { deferredCount: MAX_DEFERRALS },
                },
            });

            const result = await service.tryEnter(job);

            expect(result.kind).toBe('deferred');
            if (result.kind !== 'deferred') return;
            expect(result.deferredCount).toBe(MAX_DEFERRALS + 1);
        });

        it('exhausts at its own budget (100 ≈ 8 h), not the review 10', async () => {
            orgParamsService.findByKey.mockResolvedValue({
                configValue: makeV2Config({ maxConcurrentRequests: 1 }),
            });
            jobRepository.findMany.mockResolvedValue({ data: [], total: 0 });
            distributedLockService.acquire.mockResolvedValue(null);

            // 99 stored -> this is deferral 100: still inside the budget.
            const r99 = await service.tryEnter(
                scanJob({
                    metadata: {
                        byokConcurrencyGate: { deferredCount: 99 },
                    },
                }),
            );
            expect(r99.kind).toBe('deferred');
            if (r99.kind !== 'deferred') return;
            expect(r99.deferredCount).toBe(SECURITY_SCAN_MAX_DEFERRALS);

            // 100 stored -> deferral 101 exceeds it: exhausted, visibly.
            const r100 = await service.tryEnter(
                scanJob({
                    metadata: {
                        byokConcurrencyGate: { deferredCount: 100 },
                    },
                }),
            );
            expect(r100.kind).toBe('exhausted');
            if (r100.kind !== 'exhausted') return;
            expect(r100.deferredCount).toBe(SECURITY_SCAN_MAX_DEFERRALS + 1);
        });

        it('review jobs never run the waiting-review check', async () => {
            orgParamsService.findByKey.mockResolvedValue({
                configValue: makeV2Config({ maxConcurrentRequests: 1 }),
            });
            distributedLockService.acquire.mockResolvedValue(null);

            await service.tryEnter(makeJob()); // default workflowType: code_review

            expect(jobRepository.findMany).not.toHaveBeenCalled();
        });

        it('fails open (scan proceeds) when the waiting-review query throws', async () => {
            orgParamsService.findByKey.mockResolvedValue({
                configValue: makeV2Config({ maxConcurrentRequests: 1 }),
            });
            jobRepository.findMany.mockRejectedValue(new Error('db down'));
            distributedLockService.acquire.mockResolvedValue(null);

            const result = await service.tryEnter(scanJob());

            // fail-open → full limit tried (no yield cap), not cap-to-zero
            expect(distributedLockService.acquire).toHaveBeenCalledTimes(1);
            expect(result.kind).toBe('deferred');
        });
    });

    describe('tryEnter — scope key isolation', () => {
        it('uses a different lock key per organization', async () => {
            orgParamsService.findByKey.mockResolvedValue({
                configValue: makeV2Config({ maxConcurrentRequests: 1 }),
            });
            distributedLockService.acquire.mockResolvedValue({
                release: jest.fn(),
            });

            await service.tryEnter(
                makeJob({
                    organizationAndTeamData: { organizationId: 'org-A' },
                }),
            );
            await service.tryEnter(
                makeJob({
                    organizationAndTeamData: { organizationId: 'org-B' },
                }),
            );

            const keyA = distributedLockService.acquire.mock.calls[0][0];
            const keyB = distributedLockService.acquire.mock.calls[1][0];
            expect(keyA).not.toBe(keyB);
            expect(keyA).toContain('org-A');
            expect(keyB).toContain('org-B');
        });

        it('uses the same lock key for the same provider account+org', async () => {
            orgParamsService.findByKey.mockResolvedValue({
                configValue: makeV2Config({ maxConcurrentRequests: 1 }),
            });
            distributedLockService.acquire.mockResolvedValue({
                release: jest.fn(),
            });

            await service.tryEnter(makeJob());
            await service.tryEnter(makeJob({ id: 'job-2' }));

            const key1 = distributedLockService.acquire.mock.calls[0][0];
            const key2 = distributedLockService.acquire.mock.calls[1][0];
            expect(key1).toBe(key2);
        });
    });

    it('scopes the lock by API key, not just by organization', () => {
        const base = {
            provider: 'openai',
            apiKey: 'secret-key',
            baseURL: 'https://api.example.com',
            model: 'gpt-4',
        };
        const key1 = (service as any).buildScopeKey(makeJob(), base);
        const key2 = (service as any).buildScopeKey(makeJob(), {
            ...base,
            apiKey: 'different-key',
        });
        expect(key1).not.toBe(key2);
    });

    // #2234 (F3): a per-model slot key let a repo override or a heavy-mode
    // alias bypass the gate by resolving to a different model. The slot set
    // is the account's identity; the model only supplies the limit.
    it('ignores the model in the scope key — aliases of one account contend together', () => {
        const base = {
            provider: 'openai',
            apiKey: 'secret-key',
            baseURL: 'https://api.example.com',
            model: 'gpt-4',
        };
        const key1 = (service as any).buildScopeKey(makeJob(), base);
        const key2 = (service as any).buildScopeKey(makeJob(), {
            ...base,
            model: 'gpt-4-turbo',
        });
        expect(key1).toBe(key2);
        expect(key1).not.toContain('gpt-4');
    });

    describe('deferJob', () => {
        it('marks the job PENDING with the gate metadata, keeping prior metadata', async () => {
            const job = makeJob({ metadata: { foo: 'bar', counter: 7 } });

            await service.deferJob(job, { delayMs: 30_000, deferredCount: 2 });

            expect(jobRepository.update).toHaveBeenCalledTimes(1);
            const [jobId, update] = jobRepository.update.mock.calls[0];
            expect(jobId).toBe('job-1');
            expect(update.status).toBe(JobStatus.PENDING);
            expect(update.metadata.foo).toBe('bar');
            expect(update.metadata.counter).toBe(7);
            const gate = update.metadata.byokConcurrencyGate;
            expect(gate.deferredCount).toBe(2);
            expect(gate.delayMs).toBe(30_000);
            expect(gate.nextAttemptAt).toBe(update.scheduledAt.toISOString());
        });

        it('writes an outbox entry due after the delay, on the same instant as the job', async () => {
            const job = makeJob({
                organizationAndTeamData: {
                    organizationId: 'org-77',
                    teamId: 'team-99',
                },
            });
            const before = Date.now();

            await service.deferJob(job, { delayMs: 60_000, deferredCount: 3 });

            expect(outboxRepository.create).toHaveBeenCalledTimes(1);
            const outboxArg = outboxRepository.create.mock.calls[0][0];
            const jobUpdate = jobRepository.update.mock.calls[0][1];

            expect(outboxArg.jobId).toBe('job-1');
            expect(outboxArg.exchange).toBe('workflow.exchange');
            expect(
                messageBroker.transformMessageToMessageBroker,
            ).toHaveBeenCalledWith(
                expect.objectContaining({ eventName: 'workflow.jobs.deferred' }),
            );
            expect(outboxArg.routingKey).toBe(
                'workflow.jobs.deferred.code_review',
            );
            expect(outboxArg.payload).toEqual({
                jobId: 'job-1',
                correlationId: 'corr-1',
                workflowType: 'code_review',
                handlerType: 'agent_review',
                organizationId: 'org-77',
                teamId: 'team-99',
            });
            expect(
                Math.abs(outboxArg.nextAttemptAt.getTime() - (before + 60_000)),
            ).toBeLessThan(1_000);
            expect(outboxArg.nextAttemptAt.getTime()).toBe(
                jobUpdate.scheduledAt.getTime(),
            );
        });
    });

    describe('the model a review is gated on', () => {
        // Two models with their own limits: m1 for Balanced, m2 for Heavy,
        // m3 a repository's own model. The scope key is account-scoped
        // (#2234/F3), so the routed model is observable through the slot set
        // it contends on — and the slot set is sized by the ACCOUNT's limit
        // (the maximum across its models), not the routed model's: m2 and m3
        // share credential c2, so both probe c2's 2 slots (max of 1 and 2),
        // while m1 alone on credential c1 probes its own 3.
        const twoModeConfig = (): any => ({
            version: 2,
            credentials: [
                { id: 'c1', provider: 'anthropic', apiKey: 'sk-a' },
                { id: 'c2', provider: 'openai', apiKey: 'sk-b' },
            ],
            models: [
                { id: 'm1', credentialId: 'c1', model: 'claude-sonnet-4-5', maxConcurrentRequests: 3 },
                { id: 'm2', credentialId: 'c2', model: 'gpt-x', maxConcurrentRequests: 1 },
                { id: 'm3', credentialId: 'c2', model: 'gpt-y', maxConcurrentRequests: 2 },
            ],
            routing: { defaultModelId: 'm1', taskOverrides: { codeReviewHeavy: 'm2' } },
        });
        const githubJob = (requestedReviewMode?: string) =>
            makeJob({
                payload: {
                    platformType: 'GITHUB',
                    codeManagementPayload: {
                        requestedReviewMode,
                        repository: { id: 42, name: 'repo', full_name: 'org/repo' },
                    },
                },
            });
        const gate = (codeReviewConfig: any) => {
            const parametersService = {
                findOne: jest.fn().mockResolvedValue({ configValue: codeReviewConfig }),
            };
            orgParamsService.findByKey.mockResolvedValue({ configValue: twoModeConfig() });
            distributedLockService.acquire.mockResolvedValue(null); // every slot busy
            return new ByokConcurrencyGateService(
                orgParamsService as any,
                distributedLockService as any,
                jobRepository as any,
                outboxRepository as any,
                messageBroker as any,
                parametersService as any,
            );
        };
        const slotAttempts = () => distributedLockService.acquire.mock.calls.length;
        const scopeKey = () =>
            String(distributedLockService.acquire.mock.calls[0][0]);

        it('gates a --heavy review on the Heavy model — its account\'s slot set, sized by the account max (2)', async () => {
            const result = await gate({ configs: {} }).tryEnter(githubJob('heavy'));
            expect(result.kind).toBe('deferred');
            // gpt-x carries N=1, but it shares credential c2 with gpt-y
            // (N=2): the shared slot set holds the account's max, so a
            // gpt-y job holding both slots cannot starve gpt-x.
            expect(slotAttempts()).toBe(2); // account c2 max = max(1, 2) = 2
        });

        it('gates on the Heavy model when the repository is set to Heavy, and --balanced back on Balanced', async () => {
            const config = { configs: {}, repositories: [{ id: '42', configs: { reviewMode: 'heavy' } }] };

            await gate(config).tryEnter(githubJob());
            expect(slotAttempts()).toBe(2); // account c2 max = 2 (gpt-x, gpt-y)

            distributedLockService.acquire.mockClear();
            await gate(config).tryEnter(githubJob('balanced'));
            expect(slotAttempts()).toBe(3); // claude-sonnet-4-5 alone on c1, N=3
        });

        it("gates on the repository's own model in both modes", async () => {
            const config = {
                configs: { reviewMode: 'heavy' },
                repositories: [{ id: '42', configs: { byokModelId: 'm3' } }],
            };
            await gate(config).tryEnter(githubJob());
            expect(slotAttempts()).toBe(2); // gpt-y on c2: account max = 2
        });

        it('gates on the Balanced model when the code review config cannot be read', async () => {
            const service = gate({});
            (service as any).parametersService.findOne.mockRejectedValue(new Error('db down'));
            await service.tryEnter(githubJob());
            expect(slotAttempts()).toBe(3); // claude-sonnet-4-5, N=3
        });

        it('reads no code review config when no model caps concurrency', async () => {
            const service = gate({ configs: {} });
            orgParamsService.findByKey.mockResolvedValue({
                configValue: makeV2Config({ maxConcurrentRequests: 0 }),
            });
            const result = await service.tryEnter(githubJob('heavy'));
            expect(result).toEqual({ kind: 'unlimited' });
            expect(
                (service as any).parametersService.findOne,
            ).not.toHaveBeenCalled();
        });

        // #2234/F3: gpt-x and gpt-y are two model aliases of ONE account
        // (credential c2). They must contend on the same slot set — before
        // the fix the model in the key gave each alias its own slots.
        it('shares one slot set across model aliases of the same account', async () => {
            await gate({ configs: {} }).tryEnter(githubJob('heavy')); // gpt-x via c2
            const heavyKey = scopeKey();

            distributedLockService.acquire.mockClear();
            const repoModel = {
                configs: {},
                repositories: [{ id: '42', configs: { byokModelId: 'm3' } }],
            };
            await gate(repoModel).tryEnter(githubJob()); // gpt-y via c2
            expect(scopeKey()).toBe(heavyKey);
            expect(scopeKey()).not.toContain('gpt-y');
        });

        // Kody review (PR #3): the slot set is the account's, so its size is
        // the account's too. A low-limit alias (gpt-x, N=1) probes every
        // slot of the shared set — a gpt-y job holding slot 0 can no longer
        // starve it into terminal exhaustion.
        it('sizes the shared slot set by the account max, so a low-limit alias is not starved', async () => {
            distributedLockService.acquire
                .mockResolvedValueOnce(null) // slot 0 busy (a gpt-y job holds it)
                .mockResolvedValueOnce({ release: jest.fn() }); // slot 1 free

            const result = await gate({ configs: {} }).tryEnter(
                githubJob('heavy'),
            ); // gpt-x, N=1

            expect(result.kind).toBe('acquired');
            expect(slotAttempts()).toBe(2); // probes both slots of c2's set
            expect(
                distributedLockService.acquire.mock.calls[1][0],
            ).toMatch(/:slot:1$/);
        });
    });
});
