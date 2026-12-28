/**
 * Integration tests for SandboxLeaseManager lifecycle.
 *
 * Instantiated directly (no NestJS DI) with mocked dependencies:
 *   - leaseRepo: all methods as jest.fn()
 *   - sandboxProvider: ISandboxProvider as jest.fn()
 *   - configService: ConfigService.get as jest.fn()
 *
 * e2b static methods (Sandbox.kill, Sandbox.connect, Sandbox.setTimeout) are
 * provided by the global mock at test/__mocks__/e2b.ts (via moduleNameMapper)
 * and can be spy-on'd via jest.spyOn(Sandbox, 'kill') etc.
 *
 * All tests run without real E2B API calls or real Mongo.
 *
 * Test coverage:
 *   Test 1 — acquire-release happy path (Phase 1 criterion 2)
 *   Test 2 — concurrent acquire: exactly one createSandboxWithRepo call (Phase 1 criterion 3)
 *   Test 3 — invalidate via PR-close: soft-drain then delete (Phase 1 criterion 4)
 *   Test 4 — NullSandbox fallback when provider unavailable (Phase 1 criterion 5)
 *   Test 5 — reaper cleans crashed-worker lease (Phase 1 criterion 3)
 */

import { runWithJobCost } from '@libs/core/infrastructure/activity/job-cost';
import { RateLimitError, Sandbox } from 'e2b';
import { SandboxLeaseManager } from './sandbox-lease-manager.service';
import { SandboxLeaseReaperService } from './sandbox-lease-reaper.service';
import { SandboxLeaseRepository } from '../repositories/sandbox-lease.repository';
import {
    SandboxCircuitOpenError,
    SandboxWaitAbortedError,
} from '@libs/sandbox/domain/contracts/sandbox-lease-manager.contract';
import {
    ISandboxProvider,
    SandboxInstance,
} from '@libs/sandbox/domain/contracts/sandbox.provider';
import { ConfigService } from '@nestjs/config';
import * as localCleanup from './local-sandbox-cleanup.service';

jest.mock('./local-sandbox-cleanup.service', () => ({
    ...jest.requireActual('./local-sandbox-cleanup.service'),
    deleteLocalSandbox: jest.fn(),
}));

// ─── Shared test helpers ─────────────────────────────────────────────────────

function makeMockLeaseRepo(): jest.Mocked<SandboxLeaseRepository> {
    return {
        upsertAcquire: jest.fn(),
        decrementLease: jest.fn(),
        updateReady: jest.fn().mockResolvedValue(undefined),
        markInvalidated: jest.fn().mockResolvedValue(undefined),
        findByPrKey: jest.fn().mockResolvedValue(null),
        findExpired: jest.fn().mockResolvedValue([]),
        delete: jest.fn().mockResolvedValue(undefined),
        retire: jest.fn().mockResolvedValue(undefined),
        setKillAt: jest.fn().mockResolvedValue(true),
        clearKillAt: jest.fn().mockResolvedValue(undefined),
        findReadyToKill: jest.fn().mockResolvedValue([]),
        detachIdle: jest.fn(async (id: string) => id),
        claimCleanup: jest.fn().mockResolvedValue(null),
        completeCleanup: jest.fn().mockResolvedValue(true),
        failCleanup: jest.fn().mockResolvedValue(true),
        resetStaleCleanup: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<SandboxLeaseRepository>;
}

function makeMockSandboxProvider(
    available = true,
): jest.Mocked<ISandboxProvider> {
    const mockSandboxInstance: SandboxInstance = {
        remoteCommands: {
            grep: jest.fn().mockResolvedValue(''),
            read: jest.fn().mockResolvedValue(''),
            listDir: jest.fn().mockResolvedValue(''),
            exec: jest.fn().mockResolvedValue({ stdout: '', exitCode: 0 }),
        },
        cleanup: jest.fn().mockResolvedValue(undefined),
        type: 'e2b',
        sandboxId: 'mock-sandbox-id',
        repoDir: '/home/user/repo',
        run: jest
            .fn()
            .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
        readFile: jest.fn().mockResolvedValue(''),
        writeFile: jest.fn().mockResolvedValue(undefined),
    };

    return {
        isAvailable: jest.fn().mockReturnValue(available),
        createSandboxWithRepo: jest.fn().mockResolvedValue(mockSandboxInstance),
    } as jest.Mocked<ISandboxProvider>;
}

function makeMockConfigService(
    e2bKey: string | undefined = 'test-e2b-key',
): jest.Mocked<ConfigService> {
    return {
        get: jest.fn().mockReturnValue(e2bKey),
    } as unknown as jest.Mocked<ConfigService>;
}

function makeLeaseManager(
    leaseRepo: jest.Mocked<SandboxLeaseRepository>,
    sandboxProvider: jest.Mocked<ISandboxProvider>,
    configService: jest.Mocked<ConfigService>,
): SandboxLeaseManager {
    // Direct instantiation bypasses @Inject decorators — just pass positional args
    return new SandboxLeaseManager(
        sandboxProvider as any,
        leaseRepo,
        configService,
    );
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('SandboxLeaseManager', () => {
    let leaseRepo: jest.Mocked<SandboxLeaseRepository>;
    let sandboxProvider: jest.Mocked<ISandboxProvider>;
    let configService: jest.Mocked<ConfigService>;
    let manager: SandboxLeaseManager;

    beforeEach(() => {
        jest.clearAllMocks();
        (localCleanup.deleteLocalSandbox as jest.Mock).mockImplementation(
            jest.requireActual('./local-sandbox-cleanup.service')
                .deleteLocalSandbox,
        );
        leaseRepo = makeMockLeaseRepo();
        sandboxProvider = makeMockSandboxProvider(true);
        configService = makeMockConfigService('test-e2b-key');
        manager = makeLeaseManager(leaseRepo, sandboxProvider, configService);
    });

    // ─── Test 1: acquire-release happy path ───────────────────────────────

    it('acquire: creates sandbox when no existing lease; release sets idle timeout, does not kill', async () => {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:42';

        // Creator path: leaseCount === 1 after upsert
        leaseRepo.upsertAcquire.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'CREATING',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        // Post-create: lease is READY (not INVALIDATED)
        leaseRepo.findByPrKey.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'READY',
            sandboxId: '',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        // Acquire
        const result = await manager.acquire(prKey, 'review');

        // Provider should be checked for availability
        expect(result).toBeDefined();
        expect(result.leaseId).toBeDefined();
        expect(result.sandbox).toBeDefined();

        // updateReady called with prKey
        // The third argument is the base branch, persisted so a joiner
        // reconnecting to this sandbox can still ask git for the base ref.
        expect(leaseRepo.updateReady).toHaveBeenCalledWith(
            prKey,
            expect.any(String),
            undefined,
            undefined,
            undefined,
            undefined,
        );

        // Release: decrement lease
        leaseRepo.decrementLease.mockResolvedValue({
            _id: prKey,
            leaseCount: 0,
            state: 'READY',
            sandboxId: 'e2b-sandbox-123',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        await manager.release(result.leaseId);

        // When leaseCount hits 0 with sandboxId and API key: setTimeout applied
        expect(Sandbox.setTimeout).toHaveBeenCalledWith(
            'e2b-sandbox-123',
            300_000, // IDLE_TIMEOUT_MS
            { apiKey: 'test-e2b-key' },
        );

        // kill is NEVER called on release
        expect(Sandbox.kill).not.toHaveBeenCalled();
    });

    // ─── Test 2: concurrent acquire — exactly one createSandboxWithRepo ───

    it('second concurrent acquire polls until READY instead of creating a second sandbox', async () => {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:99';

        // First acquire: creator path (leaseCount === 1)
        leaseRepo.upsertAcquire
            .mockResolvedValueOnce({
                _id: prKey,
                leaseCount: 1,
                state: 'CREATING',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any)
            // Second acquire: joiner path (leaseCount === 2, state CREATING)
            .mockResolvedValueOnce({
                _id: prKey,
                leaseCount: 2,
                state: 'CREATING',
                sandboxId: undefined,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);

        // Post-create check: READY (not INVALIDATED) — used by creator path
        leaseRepo.findByPrKey
            .mockResolvedValueOnce({
                _id: prKey,
                leaseCount: 1,
                state: 'READY',
                sandboxId: 'e2b-poll-sandbox',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any)
            // First poll: still CREATING
            .mockResolvedValueOnce({
                _id: prKey,
                leaseCount: 2,
                state: 'CREATING',
                sandboxId: undefined,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any)
            // Second poll: READY with sandboxId — joiner connects
            .mockResolvedValueOnce({
                _id: prKey,
                leaseCount: 2,
                state: 'READY',
                sandboxId: 'e2b-poll-sandbox',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);

        // Use fake timers to fast-forward polling without real delays
        jest.useFakeTimers();

        const acquire1Promise = manager.acquire(prKey, 'review');
        const acquire2Promise = manager.acquire(prKey, 'conversation');

        // Fast-forward past the poll interval (500ms) multiple times
        await jest.runAllTimersAsync();

        const [result1, result2] = await Promise.all([
            acquire1Promise,
            acquire2Promise,
        ]);

        jest.useRealTimers();

        // Both results have a sandbox — each caller got one
        expect(result1.sandbox).toBeDefined();
        expect(result2.sandbox).toBeDefined();

        // Joiner (second acquire) connected to existing sandbox via Sandbox.connect
        // (creator path — without cloneParams — uses null sandbox for initial CREATING→READY)
        expect(Sandbox.connect).toHaveBeenCalledWith('e2b-poll-sandbox', {
            apiKey: 'test-e2b-key',
            timeoutMs: 300_000,
        });

        // Key invariant: createSandboxWithRepo NOT called without cloneParams
        // (manager falls back to null sandbox when no clone params supplied).
        // The concurrency assertion is: Sandbox.connect is called exactly once
        // (only the joiner path connects; the creator took null-sandbox path).
        expect(Sandbox.connect).toHaveBeenCalledTimes(1);
    });

    // ─── Test 3: invalidate via PR-close (soft-drain + delete) ───────────

    it('protects shared leases from immediate graph checkout retirement', async () => {
        await expect(
            manager.retireSingleUseCheckout(
                '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:77',
                'shared',
            ),
        ).rejects.toEqual(
            new Error(
                'Only a single-use graph checkout can be retired immediately',
            ),
        );
        expect(leaseRepo.retire).not.toHaveBeenCalled();
    });

    // QA #2626: a discarded graph checkout ran until the next idle-kill tick.
    it('kills a retired graph checkout without waiting for the idle-kill cron', async () => {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:graph:job-1';
        const retiredId = '7e2e97b8-aefa-422e-92d4-30b378c0332e:retired:stale';
        leaseRepo.retire.mockResolvedValueOnce(retiredId);

        await manager.retireSingleUseCheckout(prKey, 'stale');

        expect(leaseRepo.retire).toHaveBeenCalledWith(prKey, 'stale', {
            idleKillAt: expect.any(Date),
            busyKillAt: expect.any(Date),
        });
        expect(Sandbox.kill).toHaveBeenCalledWith('stale', {
            apiKey: 'test-e2b-key',
        });
        expect(leaseRepo.delete).toHaveBeenCalledWith(retiredId);
        expect(leaseRepo.retire.mock.invocationCallOrder[0]).toBeLessThan(
            (Sandbox.kill as jest.Mock).mock.invocationCallOrder[0],
        );
    });

    it('reports a retired record left behind, not a failed kill, when only the delete fails', async () => {
        const warn = jest.spyOn((manager as any).logger, 'warn');
        leaseRepo.retire.mockResolvedValueOnce('org:retired:stale');
        leaseRepo.delete.mockRejectedValueOnce(new Error('mongo down'));

        await expect(
            manager.retireSingleUseCheckout('org:repo:graph:job-1', 'stale'),
        ).resolves.toBeUndefined();

        expect(Sandbox.kill).toHaveBeenCalledWith('stale', {
            apiKey: 'test-e2b-key',
        });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toHaveProperty(
            'message',
            'SandboxLeaseManager: retired lease record of a killed sandbox was not deleted, idle-kill cron removes it sandboxId="stale" prKey="org:repo:graph:job-1"',
        );
    });

    it('leaves a retired graph checkout to the idle-kill cron when the kill fails', async () => {
        leaseRepo.retire.mockResolvedValueOnce('org:retired:stale');
        (Sandbox.kill as jest.Mock).mockRejectedValueOnce(
            new Error('503: unavailable'),
        );

        await expect(
            manager.retireSingleUseCheckout('org:repo:graph:job-1', 'stale'),
        ).resolves.toBeUndefined();

        expect(leaseRepo.delete).not.toHaveBeenCalled();
    });

    it('invalidate: soft-drains 60s and retires the lease so the idle-kill cron kills the sandbox', async () => {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:77';

        leaseRepo.findByPrKey.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'READY',
            sandboxId: 'e2b-to-invalidate',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        const before = Date.now();
        await manager.invalidate(prKey);

        expect(Sandbox.setTimeout).toHaveBeenCalledWith(
            'e2b-to-invalidate',
            60_000,
            { apiKey: 'test-e2b-key' },
        );

        // Sandboxes are created with onTimeout: 'pause', so the 60s timeout
        // above only PAUSES the sandbox. Deleting the lease outright would
        // leave nothing for the kill crons to find — a paused orphan forever.
        expect(leaseRepo.delete).not.toHaveBeenCalled();
        expect(leaseRepo.retire).toHaveBeenCalledWith(
            prKey,
            'e2b-to-invalidate',
            expect.objectContaining({
                idleKillAt: expect.any(Date),
                busyKillAt: expect.any(Date),
            }),
        );
        const { idleKillAt, busyKillAt, ownHolds } = leaseRepo.retire.mock
            .calls[0][2] as any;
        // Nobody holding it: dies after the 60s drain.
        expect(idleKillAt.getTime()).toBeGreaterThanOrEqual(before + 60_000);
        // A review still mid-flight (force-push/close during review) keeps
        // it until the lease TTL — it must not die after 60s.
        expect(busyKillAt.getTime()).toBeGreaterThanOrEqual(
            before + 29 * 60 * 1000,
        );
        expect(ownHolds ?? 0).toBe(0);
    });

    it('creator failure whose Sandbox.kill also fails retires the lease instead of dropping it', async () => {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:78';
        leaseRepo.upsertAcquire.mockResolvedValueOnce({
            _id: prKey,
            leaseCount: 1,
            state: 'CREATING',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);
        leaseRepo.updateReady.mockRejectedValueOnce(new Error('mongo down'));
        (Sandbox.kill as jest.Mock).mockRejectedValueOnce(
            new Error('TimeoutError'),
        );

        await expect(
            manager.acquire(prKey, 'review', undefined, {
                cloneUrl: 'https://github.com/org/repo.git',
                authToken: '',
                branch: 'feature',
                prNumber: 78,
                platform: 'GITHUB' as any,
            }),
        ).rejects.toThrow('mongo down');

        expect(leaseRepo.retire).toHaveBeenCalledWith(
            prKey,
            'mock-sandbox-id',
            expect.objectContaining({ idleKillAt: expect.any(Date) }),
        );
    });

    // ─── Test 4: NullSandbox fallback when provider unavailable ──────────

    it('returns NullSandbox lease when provider.isAvailable() is false', async () => {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:11';

        // Provider not available
        sandboxProvider = makeMockSandboxProvider(false);
        manager = makeLeaseManager(leaseRepo, sandboxProvider, configService);

        leaseRepo.upsertAcquire.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'CREATING',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        // Post-create check: READY
        leaseRepo.findByPrKey.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'READY',
            sandboxId: '',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        const result = await manager.acquire(prKey, 'review');

        // Got a result with a sandbox (null type)
        expect(result.sandbox).toBeDefined();
        expect(result.sandbox.type).toBe('null');

        // No E2B API calls made
        expect(sandboxProvider.createSandboxWithRepo).not.toHaveBeenCalled();
        expect(Sandbox.create).not.toHaveBeenCalled();
    });

    // ─── Test 5: Tenant isolation guard ───────────────────────────────────

    it.each([
        ['empty', ''],
        ['missing UUID prefix', 'not-a-uuid:repo:1'],
        ['only one segment', 'foo'],
        ['two segments', 'foo:bar'],
        ['five segments', 'a:b:c:d:e'],
        [
            'UUID v4-shape but invalid hex',
            'gggggggg-aaaa-aaaa-aaaa-aaaaaaaaaaaa:r:1',
        ],
    ])(
        'rejects malformed prKey (%s) before any side-effect',
        async (_label, badKey) => {
            const leaseRepo = makeMockLeaseRepo();
            const configService = makeMockConfigService('test-e2b-key');
            const sandboxProvider = makeMockSandboxProvider(true);
            const manager = makeLeaseManager(
                leaseRepo,
                sandboxProvider,
                configService,
            );

            await expect(manager.acquire(badKey, 'review')).rejects.toThrow(
                /Invalid prKey/,
            );

            // CRITICAL: NO Mongo write happened, NO sandbox was created.
            // A malformed key MUST NOT pollute the lease collection.
            expect(leaseRepo.upsertAcquire).not.toHaveBeenCalled();
            expect(
                sandboxProvider.createSandboxWithRepo,
            ).not.toHaveBeenCalled();
        },
    );

    // ─── Test 6: orphan kill when post-create Mongo step fails ────────────

    it('kills orphaned sandbox when updateReady fails after E2B create', async () => {
        // Quota-protection invariant: if Mongo flakes between create and
        // updateReady, the just-created E2B sandbox must be killed —
        // otherwise it sits idle for SANDBOX_TIMEOUT_MS (35min) burning
        // capacity on a lease nobody can find.
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:42';
        const cloneParams = {
            cloneUrl: 'https://github.com/org/repo.git',
            authToken: 'token',
            branch: 'feature',
            prNumber: 42,
            platform: 'GITHUB' as any,
        };

        leaseRepo.upsertAcquire.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'CREATING',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        // Provider succeeds — sandbox EXISTS in E2B with this id
        sandboxProvider.createSandboxWithRepo.mockResolvedValue({
            type: 'e2b',
            sandboxId: 'orphan-sandbox-id',
            cleanup: jest.fn(),
            remoteCommands: {} as any,
            run: jest.fn(),
            readFile: jest.fn(),
            writeFile: jest.fn(),
            repoDir: '/home/user/repo',
        } as any);

        // updateReady fails AFTER the sandbox was created
        leaseRepo.updateReady.mockRejectedValue(
            new Error('Mongo connection lost'),
        );

        await expect(
            manager.acquire(prKey, 'review', undefined, cloneParams),
        ).rejects.toThrow(/Mongo connection lost/);

        // Critical: the orphan was killed
        expect(Sandbox.kill).toHaveBeenCalledWith('orphan-sandbox-id', {
            apiKey: 'test-e2b-key',
        });
        // And the lease doc was cleaned up so other callers don't poll forever
        expect(leaseRepo.delete).toHaveBeenCalledWith(prKey);
    });

    // ─── Test 7: retry succeeds on 2nd attempt ────────────────────────────

    it('retries createSandboxWithRepo on transient failure and succeeds within budget', async () => {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:50';
        const cloneParams = {
            cloneUrl: 'https://github.com/org/repo.git',
            authToken: 'token',
            branch: 'feature',
            prNumber: 50,
            platform: 'GITHUB' as any,
        };

        leaseRepo.upsertAcquire.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'CREATING',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);
        leaseRepo.findByPrKey.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'READY',
            sandboxId: 'retry-success-id',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        // First attempt throws (transient), second succeeds
        sandboxProvider.createSandboxWithRepo
            .mockRejectedValueOnce(new Error('E2B 503 transient'))
            .mockResolvedValueOnce({
                type: 'e2b',
                sandboxId: 'retry-success-id',
                cleanup: jest.fn(),
                remoteCommands: {} as any,
                run: jest.fn(),
                readFile: jest.fn(),
                writeFile: jest.fn(),
                repoDir: '/home/user/repo',
            } as any);

        const warn = jest.spyOn((manager as any).logger, 'warn');
        jest.useFakeTimers();
        const acquirePromise = manager.acquire(
            prKey,
            'review',
            undefined,
            cloneParams,
        );

        // Fast-forward through the 10s delay between attempt 1 and 2
        await jest.runAllTimersAsync();

        const result = await acquirePromise;
        jest.useRealTimers();

        expect(sandboxProvider.createSandboxWithRepo).toHaveBeenCalledTimes(2);
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
                message:
                    'SandboxLeaseManager: provider.createSandboxWithRepo failed (attempt 1/2); retrying in 10000ms',
                metadata: { prKey },
            }),
        );
        expect(result.sandboxId).toBe('retry-success-id');
        // Failed first sandbox was never created (provider threw before returning),
        // so nothing to kill.
        expect(Sandbox.kill).not.toHaveBeenCalled();
    });

    // ─── Test 8: retry budget exhausted — error propagates, no orphan ────

    it('throws after 2 failed createSandboxWithRepo attempts and cleans lease doc', async () => {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:51';
        const cloneParams = {
            cloneUrl: 'https://github.com/org/repo.git',
            authToken: 'token',
            branch: 'feature',
            prNumber: 51,
            platform: 'GITHUB' as any,
        };

        leaseRepo.upsertAcquire.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'CREATING',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        sandboxProvider.createSandboxWithRepo.mockRejectedValue(
            new Error('E2B quota exceeded'),
        );
        const warn = jest.spyOn((manager as any).logger, 'warn');

        jest.useFakeTimers();
        const acquirePromise = manager
            .acquire(prKey, 'review', undefined, cloneParams)
            .catch((err) => err);

        await jest.runAllTimersAsync();

        const err = await acquirePromise;
        jest.useRealTimers();

        // Initial attempt + one retry before giving up
        expect(sandboxProvider.createSandboxWithRepo).toHaveBeenCalledTimes(2);
        // A retry is announced once: not after the last attempt
        const retries = warn.mock.calls.filter(([entry]: any[]) =>
            String(entry?.message).includes('retrying in'),
        );
        expect(retries).toHaveLength(1);
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toMatch(/E2B quota exceeded/);
        // Lease doc cleaned up so polling joiners don't hang forever
        expect(leaseRepo.delete).toHaveBeenCalledWith(prKey);
        // No sandbox to kill — provider never returned one
        expect(Sandbox.kill).not.toHaveBeenCalled();
    });

    // ─── Sandbox capacity: a review waits for room, never skips it ───────

    describe('sandbox capacity', () => {
        const prKeyFor = (pr: number) =>
            `7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:${pr}`;
        const cloneParamsFor = (prNumber: number) => ({
            cloneUrl: 'https://github.com/org/repo.git',
            authToken: 'token',
            branch: 'feature',
            prNumber,
            platform: 'GITHUB' as any,
        });
        const planFull = () =>
            new RateLimitError(
                '429: You have reached the maximum number of concurrent E2B sandboxes',
            );

        function cappedManager(
            maxPerWorker: number | (() => Promise<{ maxPerWorker: number }>),
        ) {
            const concurrencyConfig = {
                getLimits:
                    typeof maxPerWorker === 'number'
                        ? jest.fn().mockResolvedValue({ maxPerWorker })
                        : jest.fn(maxPerWorker),
            };
            return new SandboxLeaseManager(
                sandboxProvider as any,
                leaseRepo,
                configService,
                concurrencyConfig as any,
            );
        }

        beforeEach(() => {
            leaseRepo.upsertAcquire.mockImplementation(
                async (prKey: string) =>
                    ({
                        _id: prKey,
                        leaseCount: 1,
                        state: 'CREATING',
                        createdAt: new Date(),
                        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
                    }) as any,
            );
            leaseRepo.decrementLease.mockResolvedValue({
                leaseCount: 1,
            } as any);
        });

        afterEach(() => jest.useRealTimers());

        it('waits in line past the cap instead of refusing, then takes the freed slot', async () => {
            const capped = cappedManager(1);
            const first = await capped.acquire(prKeyFor(1), 'review');

            let settled = false;
            const second = capped
                .acquire(prKeyFor(2), 'review')
                .finally(() => (settled = true));
            await new Promise((r) => setTimeout(r, 50));

            expect(settled).toBe(false);
            expect(capped.concurrencyLimiter.waiting).toBe(1);
            expect(leaseRepo.upsertAcquire).toHaveBeenCalledTimes(1);

            await capped.release(first.leaseId);

            await expect(second).resolves.toMatchObject({ wasCreated: true });
            expect(capped.concurrencyLimiter.active).toBe(1);
        });

        it('logs the wait with the line state on each backoff tick', async () => {
            jest.useFakeTimers();
            const capped = cappedManager(1);
            const warn = jest.spyOn((capped as any).logger, 'warn');
            await capped.acquire(prKeyFor(1), 'review');
            void capped.acquire(prKeyFor(2), 'review');

            await jest.advanceTimersByTimeAsync(7_000);

            expect(warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: expect.stringContaining(
                        'waiting for a sandbox slot',
                    ),
                    metadata: expect.objectContaining({
                        attempt: 1,
                        maxPerWorker: 1,
                        active: 1,
                        waiting: 1,
                    }),
                }),
            );
        });

        it('admits the line once the cap is raised in the global parameter', async () => {
            jest.useFakeTimers();
            let cap = 1;
            const capped = cappedManager(async () => ({ maxPerWorker: cap }));
            await capped.acquire(prKeyFor(1), 'review');
            const second = capped.acquire(prKeyFor(2), 'review');

            cap = 2;
            await jest.advanceTimersByTimeAsync(7_000);

            await expect(second).resolves.toMatchObject({ wasCreated: true });
            expect(capped.concurrencyLimiter.active).toBe(2);
        });

        it('stops waiting only when the job aborts, giving its place up', async () => {
            const capped = cappedManager(1);
            const first = await capped.acquire(prKeyFor(1), 'review');
            const job = new AbortController();

            const second = capped.acquire(
                prKeyFor(2),
                'review',
                undefined,
                undefined,
                { signal: job.signal },
            );
            job.abort();

            await expect(second).rejects.toBeInstanceOf(
                SandboxWaitAbortedError,
            );
            expect(capped.concurrencyLimiter.waiting).toBe(0);
            await capped.release(first.leaseId);
            expect(capped.concurrencyLimiter.active).toBe(0);
        });

        it('bounds the wait of a caller that passes no signal, so it cannot wait forever', async () => {
            jest.useFakeTimers();
            const capped = cappedManager(1);
            await capped.acquire(prKeyFor(1), 'review');

            const second = capped
                .acquire(prKeyFor(2), 'conversation')
                .catch((e) => e);
            await jest.advanceTimersByTimeAsync(10 * 60_000 - 1_000);
            expect(capped.concurrencyLimiter.waiting).toBe(1);

            await jest.advanceTimersByTimeAsync(61_000);
            await expect(second).resolves.toBeInstanceOf(
                SandboxWaitAbortedError,
            );
            expect(capped.concurrencyLimiter.waiting).toBe(0);
        });

        it('lets a renewal replace its own sandbox without queueing behind its own slot', async () => {
            const capped = cappedManager(1);
            const review = await capped.acquire(prKeyFor(1), 'review');

            const renewal = await capped.acquire(
                '7e2e97b8-aefa-422e-92d4-30b378c0332e:safeguard-renew:1:abc',
                'safeguard-renewal',
                undefined,
                undefined,
                { replacesOwnSandbox: true },
            );

            expect(renewal.leaseId).toBeDefined();
            expect(capped.concurrencyLimiter.active).toBe(1);
            // Releasing the renewal leaves the review's slot in place
            await capped.release(renewal.leaseId);
            expect(capped.concurrencyLimiter.active).toBe(1);
            await capped.release(review.leaseId);
            expect(capped.concurrencyLimiter.active).toBe(0);
        });

        it('shares one slot between leases on the same PR', async () => {
            const capped = cappedManager(1);

            const review = await capped.acquire(prKeyFor(1), 'review');
            const safeguard = await capped.acquire(prKeyFor(1), 'safeguard');

            expect(review.leaseId).not.toBe(safeguard.leaseId);
            expect(capped.concurrencyLimiter.active).toBe(1);

            await capped.release(review.leaseId);
            expect(capped.concurrencyLimiter.active).toBe(1);
            await capped.release(safeguard.leaseId);
            expect(capped.concurrencyLimiter.active).toBe(0);
        });

        it('stays quiet when uncapped', async () => {
            const uncapped = cappedManager(0);
            const warn = jest.spyOn((uncapped as any).logger, 'warn');
            const log = jest.spyOn((uncapped as any).logger, 'log');

            await uncapped.acquire(prKeyFor(3), 'review');

            const slotLines = [...warn.mock.calls, ...log.mock.calls].filter(
                ([p]: any[]) => /sandbox slot/.test(p?.message),
            );
            expect(slotLines).toEqual([]);
        });

        it('frees the slot when the acquire itself fails', async () => {
            const capped = cappedManager(1);
            leaseRepo.upsertAcquire.mockRejectedValueOnce(
                new Error('Mongo down'),
            );

            await expect(capped.acquire(prKeyFor(1), 'review')).rejects.toThrow(
                /Mongo down/,
            );
            expect(capped.concurrencyLimiter.active).toBe(0);
        });

        it('waits for room in the E2B plan and retries, without spending attempts or tripping the breaker', async () => {
            jest.useFakeTimers();
            const manager = cappedManager(0);
            sandboxProvider.createSandboxWithRepo
                .mockRejectedValueOnce(planFull())
                .mockRejectedValueOnce(planFull())
                .mockRejectedValueOnce(planFull());

            const acquired = manager.acquire(
                prKeyFor(10),
                'review',
                undefined,
                cloneParamsFor(10),
            );
            // 5s, 10s, 20s backoff (±25% jitter)
            await jest.advanceTimersByTimeAsync(60_000);

            await expect(acquired).resolves.toMatchObject({ wasCreated: true });
            expect(sandboxProvider.createSandboxWithRepo).toHaveBeenCalledTimes(
                4,
            );
            // Not one plan-full refusal counted as a failure (CLOSED alone
            // would hold anyway: they all come from one organization)
            expect((manager.createCircuit as any).failures).toHaveLength(0);
        });

        it('stops waiting for room in the E2B plan when the job aborts', async () => {
            const manager = cappedManager(0);
            sandboxProvider.createSandboxWithRepo.mockRejectedValue(planFull());
            const job = new AbortController();

            const acquired = manager.acquire(
                prKeyFor(11),
                'review',
                undefined,
                cloneParamsFor(11),
                { signal: job.signal },
            );
            await new Promise((r) => setTimeout(r, 20));
            job.abort();

            await expect(acquired).rejects.toBeInstanceOf(
                SandboxWaitAbortedError,
            );
            expect((manager.createCircuit as any).failures).toHaveLength(0);
        });

        it('keeps waiting for E2B room when another create took the probe meanwhile', async () => {
            jest.useFakeTimers({ now: 1_000_000 });
            const manager = cappedManager(0);
            const breaker = manager.createCircuit as any;
            breaker.now = () => Date.now();
            for (const org of ['a', 'b', 'c', 'a', 'b']) {
                breaker.recordFailure(org, { probe: false });
            }
            jest.setSystemTime(1_000_000 + 2 * 60_000);
            expect(manager.createCircuit.getState()).toBe('HALF_OPEN');

            let finishOtherProbe!: (value: SandboxInstance) => void;
            sandboxProvider.createSandboxWithRepo
                // This create is the probe, and E2B has no room for it
                .mockRejectedValueOnce(planFull())
                // Meanwhile another review takes the probe
                .mockImplementationOnce(
                    () => new Promise((r) => (finishOtherProbe = r)),
                );

            const waiting = manager
                .acquire(prKeyFor(20), 'review', undefined, cloneParamsFor(20))
                .catch((e) => e);
            await jest.advanceTimersByTimeAsync(0);
            const other = manager.acquire(
                prKeyFor(21),
                'review',
                undefined,
                cloneParamsFor(21),
            );
            await jest.advanceTimersByTimeAsync(30_000);

            // Not ejected while the other probe runs
            expect(sandboxProvider.createSandboxWithRepo).toHaveBeenCalledTimes(
                2,
            );
            finishOtherProbe({
                type: 'e2b',
                sandboxId: 'probe-ok',
                cleanup: jest.fn(),
                remoteCommands: {} as any,
                run: jest.fn(),
                readFile: jest.fn(),
                writeFile: jest.fn(),
                repoDir: '/home/user/repo',
            });
            await other;
            expect(manager.createCircuit.getState()).toBe('CLOSED');

            await jest.advanceTimersByTimeAsync(70_000);
            await expect(waiting).resolves.toMatchObject({ wasCreated: true });
            expect(sandboxProvider.createSandboxWithRepo).toHaveBeenCalledTimes(
                3,
            );
        });

        it('takes a new slot on a prKey whose slot was dropped as stale, and a late release leaves it alone', async () => {
            jest.useFakeTimers({ now: 1_000_000 });
            const capped = cappedManager(1);
            (capped.concurrencyLimiter as any).now = () => Date.now();
            const old = await capped.acquire(prKeyFor(30), 'review');

            // Two hours on without a release: the next acquire drops it
            jest.setSystemTime(1_000_000 + 2 * 60 * 60 * 1000 + 1);
            const other = await capped.acquire(prKeyFor(31), 'review');
            expect(capped.concurrencyLimiter.active).toBe(1);

            // prKey 30 queues for a slot of its own instead of joining the
            // dropped one
            let joined = false;
            const again = capped
                .acquire(prKeyFor(30), 'safeguard')
                .then((r) => ((joined = true), r));
            await jest.advanceTimersByTimeAsync(1_000);
            expect(joined).toBe(false);
            expect(capped.concurrencyLimiter.waiting).toBe(1);

            // The old lease's late release frees nothing that is held
            await capped.release(old.leaseId);
            expect(capped.concurrencyLimiter.active).toBe(1);
            expect(capped.concurrencyLimiter.waiting).toBe(1);

            await capped.release(other.leaseId);
            await expect(again).resolves.toMatchObject({
                leaseId: expect.any(String),
            });
            expect(capped.concurrencyLimiter.active).toBe(1);
        });
    });

    // ─── Fail-fast: timeouts, repo errors, circuit breaker ───────────────

    describe('fail-fast on sandbox creation', () => {
        const cloneParamsFor = (prNumber: number) => ({
            cloneUrl: 'https://github.com/org/repo.git',
            authToken: 'token',
            branch: 'feature',
            prNumber,
            platform: 'GITHUB' as any,
        });
        const prKeyFor = (repo: string, pr: number) =>
            `7e2e97b8-aefa-422e-92d4-30b378c0332e:${repo}:${pr}`;
        // A distinct organization (tenant) per letter
        const orgPrKeyFor = (org: 'a' | 'b' | 'c' | 'd', pr: number) =>
            `7e2e97b8-aefa-422e-92d4-30b378c0332${org}:repo:${pr}`;

        beforeEach(() => {
            leaseRepo.upsertAcquire.mockImplementation(
                async (prKey: string) =>
                    ({
                        _id: prKey,
                        leaseCount: 1,
                        state: 'CREATING',
                        createdAt: new Date(),
                        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
                    }) as any,
            );
        });

        const timeoutError = () => {
            const err = new Error('Command timed out after 120000ms');
            err.name = 'TimeoutError';
            return err;
        };

        it('does not retry a clone timeout', async () => {
            sandboxProvider.createSandboxWithRepo.mockRejectedValue(
                timeoutError(),
            );

            await expect(
                manager.acquire(
                    prKeyFor('repo', 60),
                    'review',
                    undefined,
                    cloneParamsFor(60),
                ),
            ).rejects.toThrow(/timed out/);

            expect(sandboxProvider.createSandboxWithRepo).toHaveBeenCalledTimes(
                1,
            );
        });

        it('does not retry a repository-specific git failure', async () => {
            sandboxProvider.createSandboxWithRepo.mockRejectedValue(
                new Error(
                    "Git clone failed in E2B sandbox (exit code 128): fatal: couldn't find remote ref refs/pull/61/head",
                ),
            );

            await expect(
                manager.acquire(
                    prKeyFor('repo', 61),
                    'review',
                    undefined,
                    cloneParamsFor(61),
                ),
            ).rejects.toThrow(/couldn't find remote ref/);

            expect(sandboxProvider.createSandboxWithRepo).toHaveBeenCalledTimes(
                1,
            );
        });

        it('opens the circuit after infra failures from 3+ organizations and then skips the provider', async () => {
            sandboxProvider.createSandboxWithRepo.mockRejectedValue(
                timeoutError(),
            );
            const warn = jest.spyOn((manager as any).logger, 'warn');

            // 5 timeouts across 3 distinct organizations open the breaker
            const orgs = ['a', 'b', 'c', 'a', 'b'] as const;
            for (const [i, org] of orgs.entries()) {
                await manager
                    .acquire(
                        orgPrKeyFor(org, 100 + i),
                        'review',
                        undefined,
                        cloneParamsFor(100 + i),
                    )
                    .catch(() => undefined);
            }
            expect(sandboxProvider.createSandboxWithRepo).toHaveBeenCalledTimes(
                5,
            );
            expect(manager.createCircuit.getState()).toBe('OPEN');
            expect(warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: expect.stringContaining(
                        'sandbox creation circuit CLOSED -> OPEN',
                    ),
                    metadata: expect.objectContaining({
                        failures: 5,
                        distinctOrgs: 3,
                    }),
                }),
            );

            const err = await manager
                .acquire(
                    orgPrKeyFor('d', 200),
                    'review',
                    undefined,
                    cloneParamsFor(200),
                )
                .catch((e) => e);

            expect(err).toBeInstanceOf(SandboxCircuitOpenError);
            expect(warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: `SandboxLeaseManager: sandbox creation circuit open, skipping create prKey="${orgPrKeyFor('d', 200)}"`,
                    metadata: {
                        prKey: orgPrKeyFor('d', 200),
                        retryInMs: expect.any(Number),
                        attempt: 1,
                    },
                }),
            );
            // Provider never called while open, lease doc still cleaned up
            expect(sandboxProvider.createSandboxWithRepo).toHaveBeenCalledTimes(
                5,
            );
            expect(leaseRepo.delete).toHaveBeenCalledWith(
                orgPrKeyFor('d', 200),
            );
        });

        it('keeps the circuit closed when only one repository keeps timing out', async () => {
            sandboxProvider.createSandboxWithRepo.mockRejectedValue(
                timeoutError(),
            );

            for (let i = 0; i < 8; i++) {
                await manager
                    .acquire(
                        prKeyFor('huge-monorepo', 300 + i),
                        'review',
                        undefined,
                        cloneParamsFor(300 + i),
                    )
                    .catch(() => undefined);
            }

            expect(manager.createCircuit.getState()).toBe('CLOSED');
            expect(sandboxProvider.createSandboxWithRepo).toHaveBeenCalledTimes(
                8,
            );
        });

        it("keeps the circuit closed when one organization's repos all time out", async () => {
            // Its git host is down: every repo of that tenant times out, which
            // says nothing about the sandbox infrastructure for the others.
            sandboxProvider.createSandboxWithRepo.mockRejectedValue(
                timeoutError(),
            );

            for (const [i, repo] of ['r1', 'r2', 'r3', 'r4', 'r5'].entries()) {
                await manager
                    .acquire(
                        prKeyFor(repo, 500 + i),
                        'review',
                        undefined,
                        cloneParamsFor(500 + i),
                    )
                    .catch(() => undefined);
            }

            expect(manager.createCircuit.getState()).toBe('CLOSED');
        });

        describe('after the breaker trips', () => {
            const trip = async () => {
                // The breaker keeps the Date.now it was built with; read the
                // (fake) clock at call time instead
                (manager.createCircuit as any).now = () => Date.now();
                sandboxProvider.createSandboxWithRepo.mockRejectedValue(
                    timeoutError(),
                );
                const orgs = ['a', 'b', 'c', 'a', 'b'] as const;
                for (const [i, org] of orgs.entries()) {
                    await manager
                        .acquire(
                            orgPrKeyFor(org, 600 + i),
                            'review',
                            undefined,
                            cloneParamsFor(600 + i),
                        )
                        .catch(() => undefined);
                }
                expect(manager.createCircuit.getState()).toBe('OPEN');
            };
            const acquireOnce = (pr: number) =>
                manager
                    .acquire(
                        orgPrKeyFor('d', pr),
                        'review',
                        undefined,
                        cloneParamsFor(pr),
                    )
                    .catch((e) => e);

            afterEach(() => jest.useRealTimers());

            it('closes once the probe create succeeds, logging the step back as a log line', async () => {
                jest.useFakeTimers({ now: 1_000_000 });
                await trip();
                const log = jest.spyOn((manager as any).logger, 'log');
                jest.setSystemTime(1_000_000 + 2 * 60_000);
                sandboxProvider.createSandboxWithRepo.mockReset();
                sandboxProvider.createSandboxWithRepo.mockResolvedValue({
                    sandboxId: 'sb-1',
                } as any);

                await acquireOnce(700);

                expect(manager.createCircuit.getState()).toBe('CLOSED');
                expect(log).toHaveBeenCalledWith(
                    expect.objectContaining({
                        message: expect.stringContaining(
                            'sandbox creation circuit OPEN -> HALF_OPEN',
                        ),
                    }),
                );
            });

            it('frees the probe for the next create when the probe hits a repository error', async () => {
                jest.useFakeTimers({ now: 1_000_000 });
                await trip();
                jest.setSystemTime(1_000_000 + 2 * 60_000);
                sandboxProvider.createSandboxWithRepo.mockReset();
                sandboxProvider.createSandboxWithRepo
                    .mockRejectedValueOnce(
                        new Error('remote: Repository not found.'),
                    )
                    .mockResolvedValue({ sandboxId: 'sb-2' } as any);

                await acquireOnce(701);
                const next = await acquireOnce(702);

                // The second create was admitted as the new probe
                expect(next).not.toBeInstanceOf(SandboxCircuitOpenError);
                expect(
                    sandboxProvider.createSandboxWithRepo,
                ).toHaveBeenCalledTimes(2);
                expect(manager.createCircuit.getState()).toBe('CLOSED');
            });
        });

        it('does not count repository-specific failures toward the circuit', async () => {
            sandboxProvider.createSandboxWithRepo.mockRejectedValue(
                new Error('remote: Repository not found.'),
            );

            // Enough failures from enough organizations to trip it, were
            // they counted: only the exclusion keeps it CLOSED
            const orgs = ['a', 'b', 'c', 'd', 'a', 'b'] as const;
            for (const [i, org] of orgs.entries()) {
                await manager
                    .acquire(
                        orgPrKeyFor(org, 400 + i),
                        'review',
                        undefined,
                        cloneParamsFor(400 + i),
                    )
                    .catch(() => undefined);
            }

            expect(sandboxProvider.createSandboxWithRepo).toHaveBeenCalledTimes(
                6,
            );
            expect(manager.createCircuit.getState()).toBe('CLOSED');
        });
    });

    // ─── Test 9c: release writes killAt on the lease doc ──────────────────

    it('release writes killAt = now + idleMs on the lease doc (multi-worker safe)', async () => {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:200';

        leaseRepo.upsertAcquire.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'CREATING',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);
        leaseRepo.findByPrKey.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'READY',
            sandboxId: '',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        const result = await manager.acquire(prKey, 'review');

        leaseRepo.decrementLease.mockResolvedValue({
            _id: prKey,
            leaseCount: 0,
            state: 'READY',
            sandboxId: 'idle-kill-sandbox',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        const before = Date.now();
        await manager.release(result.leaseId, { idleMs: 30_000 });

        // killAt scheduled in Mongo — the killIdleSandboxes cron will sweep it.
        // No in-memory timer involved, so any worker can pick up the kill.
        expect(leaseRepo.setKillAt).toHaveBeenCalledTimes(1);
        const [calledPrKey, calledKillAt] = (leaseRepo.setKillAt as jest.Mock)
            .mock.calls[0];
        expect(calledPrKey).toBe(prKey);
        expect(calledKillAt).toBeInstanceOf(Date);
        const expectedAt = before + 30_000;
        expect(calledKillAt.getTime()).toBeGreaterThanOrEqual(expectedAt - 50);
        expect(calledKillAt.getTime()).toBeLessThanOrEqual(expectedAt + 50);

        // E2B-side defence-in-depth setTimeout still applied
        expect(Sandbox.setTimeout).toHaveBeenCalledWith(
            'idle-kill-sandbox',
            30_000,
            { apiKey: 'test-e2b-key' },
        );
        // No synchronous kill — that's the cron's job
        expect(Sandbox.kill).not.toHaveBeenCalled();
        expect(leaseRepo.delete).not.toHaveBeenCalled();
    });

    // ─── Test 9c: single-use release stops compute now (#2626) ────────────

    async function acquireAndReleaseWith(
        idleMs: number,
        claim: Record<string, unknown> | null = {
            _id: 'claimed',
            leaseCount: 0,
            state: 'READY',
            sandboxId: 'graph-sandbox',
        },
    ) {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:202';

        leaseRepo.upsertAcquire.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'CREATING',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);
        leaseRepo.findByPrKey.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'READY',
            sandboxId: '',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        const result = await manager.acquire(prKey, 'graph-build');

        leaseRepo.decrementLease.mockResolvedValue({
            _id: prKey,
            leaseCount: 0,
            state: 'READY',
            sandboxId: 'graph-sandbox',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);
        leaseRepo.claimCleanup.mockResolvedValue(
            claim ? ({ ...claim, _id: prKey } as any) : null,
        );

        const before = Date.now();
        await manager.release(result.leaseId, { idleMs });

        return { prKey, before };
    }

    it('release with idleMs 0 claims the lease with killAt, kills and completes cleanup', async () => {
        const { prKey, before } = await acquireAndReleaseWith(0);

        // Claim and killAt are one write, and the claim only wins while
        // leaseCount is still 0.
        expect(leaseRepo.claimCleanup).toHaveBeenCalledTimes(1);
        const [claimedKey, claimedSandbox, requireZero, claimedKillAt] = (
            leaseRepo.claimCleanup as jest.Mock
        ).mock.calls[0];
        expect(claimedKey).toBe(prKey);
        expect(claimedSandbox).toBe('graph-sandbox');
        expect(requireZero).toBe(true);
        expect(claimedKillAt).toBeInstanceOf(Date);
        expect(claimedKillAt.getTime()).toBeGreaterThanOrEqual(before);
        expect(claimedKillAt.getTime()).toBeLessThanOrEqual(Date.now() + 50);

        expect(Sandbox.kill).toHaveBeenCalledWith('graph-sandbox', {
            apiKey: 'test-e2b-key',
        });
        expect(leaseRepo.completeCleanup).toHaveBeenCalledWith(
            prKey,
            'graph-sandbox',
        );
        // No idle window to defend: the provider timeout is not what stops it.
        expect(Sandbox.setTimeout).not.toHaveBeenCalled();
    });

    it('release with idleMs 0 keeps the claim and killAt when the kill fails', async () => {
        (Sandbox.kill as jest.Mock).mockRejectedValueOnce(
            new Error('provider unavailable'),
        );

        await acquireAndReleaseWith(0);

        // The kill is attempted; the lease stays for the cron to retry.
        expect(Sandbox.kill).toHaveBeenCalledWith('graph-sandbox', {
            apiKey: 'test-e2b-key',
        });
        expect(leaseRepo.completeCleanup).not.toHaveBeenCalled();
        expect(leaseRepo.delete).not.toHaveBeenCalled();
        expect(leaseRepo.retire).not.toHaveBeenCalled();
        // FAILED is the local-cleanup marker; stamping it would reject every
        // later acquire for the key.
        expect(leaseRepo.failCleanup).not.toHaveBeenCalled();
        const [, , , claimedKillAt] = (leaseRepo.claimCleanup as jest.Mock).mock
            .calls[0];
        expect(claimedKillAt.getTime()).toBeLessThanOrEqual(Date.now() + 50);
    });

    it('release with idleMs 0 leaves the sandbox alone when it loses the cleanup claim', async () => {
        // A concurrent acquire re-upped leaseCount before the claim: the doc is
        // no longer single-use, so nothing may be killed or deleted.
        const { prKey } = await acquireAndReleaseWith(0, null);

        expect(leaseRepo.claimCleanup).toHaveBeenCalledWith(
            prKey,
            'graph-sandbox',
            true,
            expect.any(Date),
        );
        expect(Sandbox.kill).not.toHaveBeenCalled();
        expect(leaseRepo.completeCleanup).not.toHaveBeenCalled();
        expect(leaseRepo.failCleanup).not.toHaveBeenCalled();
        expect(leaseRepo.delete).not.toHaveBeenCalled();
    });

    // ─── Test 9d: acquire clears killAt atomically (warm reuse) ───────────

    it('acquire clears killAt on the lease doc so any worker preserves warm reuse', async () => {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:201';

        // Scenario: worker A scheduled a kill (lease has killAt set). Worker
        // B receives a new @kody and calls acquire — must clear killAt
        // atomically so the cron doesn't kill the sandbox under us.
        leaseRepo.upsertAcquire.mockResolvedValue({
            _id: prKey,
            leaseCount: 2,
            state: 'READY',
            sandboxId: 'warm-sandbox',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        await manager.acquire(prKey, 'conversation');

        expect(leaseRepo.clearKillAt).toHaveBeenCalledWith(prKey);
        // Joiner connects to the still-running sandbox
        expect(Sandbox.connect).toHaveBeenCalledWith('warm-sandbox', {
            apiKey: 'test-e2b-key',
            timeoutMs: 300_000,
        });
    });

    // ─── Test 9e: stale connect → delete lease + cold-start ───────────────

    it('joiner falls back to cold-start when E2B sandbox no longer exists', async () => {
        // Scenario: review released and the idle-kill fired, but a slow @kody
        // arrives just after — the lease doc may still exist for a tick.
        // Sandbox.connect throws "sandbox not found" → we delete the stale
        // lease and re-acquire as creator with a fresh sandbox.
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:202';
        const cloneParams = {
            cloneUrl: 'https://github.com/org/repo.git',
            authToken: 'token',
            branch: 'feature',
            prNumber: 202,
            platform: 'GITHUB' as any,
        };

        // 1st upsertAcquire: existing lease pointing to a dead sandboxId
        // 2nd upsertAcquire (after delete): fresh CREATING (cold-start)
        leaseRepo.upsertAcquire
            .mockResolvedValueOnce({
                _id: prKey,
                leaseCount: 1,
                state: 'READY',
                sandboxId: 'dead-sandbox-id',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any)
            .mockResolvedValueOnce({
                _id: prKey,
                leaseCount: 1,
                state: 'CREATING',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);

        // findByPrKey called by handleCreatorPath post-create (READY check)
        leaseRepo.findByPrKey.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'READY',
            sandboxId: 'fresh-sandbox-id',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        // Sandbox.connect rejects on the dead id (E2B no longer has it)
        (Sandbox.connect as jest.Mock).mockRejectedValueOnce(
            new Error('sandbox not found'),
        );

        sandboxProvider.createSandboxWithRepo.mockResolvedValue({
            type: 'e2b',
            sandboxId: 'fresh-sandbox-id',
            cleanup: jest.fn(),
            remoteCommands: {} as any,
            run: jest.fn(),
            readFile: jest.fn(),
            writeFile: jest.fn(),
            repoDir: '/home/user/repo',
        } as any);

        const result = await manager.acquire(
            prKey,
            'conversation',
            undefined,
            cloneParams,
        );

        // Stale lease was retired (not dropped) before cold-start, so the
        // idle-kill cron still owns the old sandbox — if it is gone the
        // kill 404s and the retired doc is removed.
        expect(leaseRepo.delete).not.toHaveBeenCalled();
        expect(leaseRepo.retire).toHaveBeenCalledWith(
            prKey,
            'dead-sandbox-id',
            expect.objectContaining({ ownHolds: 1 }),
        );
        // A co-tenant may still be using it after a transient connect
        // error: it keeps the sandbox until the lease TTL.
        const { busyKillAt } = leaseRepo.retire.mock.calls[0][2] as any;
        expect(busyKillAt.getTime()).toBeGreaterThanOrEqual(
            Date.now() + 29 * 60 * 1000,
        );
        // Cold-start succeeded — fresh sandbox created
        expect(sandboxProvider.createSandboxWithRepo).toHaveBeenCalledWith(
            cloneParams,
        );
        expect(result.sandboxId).toBe('fresh-sandbox-id');
        expect(result.wasCreated).toBe(true);
    });

    // ─── Reconnect-path git sync (#1313 e2e validation, 2026-09-11) ───────
    // A reused sandbox's checkout must be brought up to date with the
    // CURRENT commit before it's handed back — see syncE2BSandboxRepo's
    // docstring in e2b-sandbox.service.ts for the stale-checkout bug this
    // closes.

    it('joiner WITH cloneParams syncs the reused sandbox to the current commit', async () => {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:301';
        const cloneParams = {
            cloneUrl: 'https://github.com/org/repo.git',
            authToken: 'token',
            branch: 'feature',
            prNumber: 301,
            platform: 'GITHUB' as any,
        };

        leaseRepo.upsertAcquire.mockResolvedValueOnce({
            _id: prKey,
            leaseCount: 2,
            state: 'READY',
            sandboxId: 'warm-sandbox-id',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        const run = jest
            .fn()
            .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
        (Sandbox.connect as jest.Mock).mockResolvedValueOnce({
            commands: { run },
        });

        const result = await manager.acquire(
            prKey,
            'review',
            undefined,
            cloneParams,
        );

        expect(result.sandbox).toBeDefined();
        expect(result.wasCreated).toBe(false);
        // The sync ran BEFORE the sandbox was handed back — exact command
        // built by syncE2BSandboxRepo for a PR-mode, authenticated GitHub sync.
        expect(run.mock.calls[0]).toEqual([
            "cd /home/user/repo && git fetch --depth=1 -- 'https://github.com/org/repo.git' 'refs/pull/301/head' && git checkout -f FETCH_HEAD && git clean -fd",
            {
                timeoutMs: 300000,
                envs: {
                    GIT_CONFIG_COUNT: '2',
                    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
                    GIT_CONFIG_VALUE_0:
                        'Authorization: Basic ' +
                        Buffer.from('x-access-token:token').toString('base64'),
                    GIT_CONFIG_KEY_1: 'core.hooksPath',
                    GIT_CONFIG_VALUE_1: '/dev/null',
                },
            },
        ]);
    });

    it('joiner WITH cloneParams skips the destructive sync when another consumer is still active', async () => {
        // leaseCount > 1 at connect time means some other in-flight run
        // (e.g. round N's AgentReviewStage still reading files) holds this
        // same lease — checkout -f + clean -fd would rewrite the ONE shared
        // working tree out from under it, so the sync must be skipped.
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:303';
        const cloneParams = {
            cloneUrl: 'https://github.com/org/repo.git',
            authToken: 'token',
            branch: 'feature',
            prNumber: 303,
            platform: 'GITHUB' as any,
        };

        leaseRepo.upsertAcquire.mockResolvedValueOnce({
            _id: prKey,
            leaseCount: 2,
            state: 'READY',
            sandboxId: 'warm-sandbox-id',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);
        leaseRepo.findByPrKey.mockResolvedValueOnce({
            _id: prKey,
            leaseCount: 2,
            state: 'READY',
            sandboxId: 'warm-sandbox-id',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        const run = jest
            .fn()
            .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
        (Sandbox.connect as jest.Mock).mockResolvedValueOnce({
            commands: { run },
        });

        const result = await manager.acquire(
            prKey,
            'review',
            undefined,
            cloneParams,
        );

        expect(result.sandbox).toBeDefined();
        expect(result.wasCreated).toBe(false);
        expect(run).not.toHaveBeenCalled();
    });

    it('joiner WITHOUT cloneParams never attempts a sync (nothing to sync to)', async () => {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:302';

        leaseRepo.upsertAcquire.mockResolvedValueOnce({
            _id: prKey,
            leaseCount: 2,
            state: 'READY',
            sandboxId: 'warm-sandbox-id',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        const run = jest.fn();
        (Sandbox.connect as jest.Mock).mockResolvedValueOnce({
            commands: { run },
        });

        // No 4th arg — e.g. a non-review consumer that never has clone info.
        const result = await manager.acquire(prKey, 'graph-build');

        expect(result.sandbox).toBeDefined();
        expect(run).not.toHaveBeenCalled();
    });

    it('a failed sync is non-fatal — the reused sandbox is still returned with its stale checkout', async () => {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:303';
        const cloneParams = {
            cloneUrl: 'https://github.com/org/repo.git',
            authToken: 'token',
            branch: 'feature',
            prNumber: 303,
            platform: 'GITHUB' as any,
        };

        leaseRepo.upsertAcquire.mockResolvedValueOnce({
            _id: prKey,
            leaseCount: 2,
            state: 'READY',
            sandboxId: 'warm-sandbox-id',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        // commands.run itself throws (e.g. transient E2B network error) —
        // must not propagate and fail the whole acquire.
        const run = jest.fn().mockRejectedValue(new Error('network blip'));
        (Sandbox.connect as jest.Mock).mockResolvedValueOnce({
            commands: { run },
        });

        const result = await manager.acquire(
            prKey,
            'review',
            undefined,
            cloneParams,
        );

        expect(result.sandbox).toBeDefined();
        expect(result.sandboxId).toBe('warm-sandbox-id');
        expect(run).toHaveBeenCalledTimes(1);
    });

    it('records whether the review user was locked down at creation', async () => {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:41';
        leaseRepo.upsertAcquire.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'CREATING',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);
        leaseRepo.findByPrKey.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'READY',
            sandboxId: 'mock-sandbox-id',
        } as any);
        sandboxProvider.createSandboxWithRepo.mockResolvedValueOnce({
            ...(await sandboxProvider.createSandboxWithRepo({} as any)),
            privilegesDropped: true,
        });
        await manager.acquire(prKey, 'review', undefined, {
            cloneUrl: 'https://github.com/org/repo.git',
            authToken: 'token',
            branch: 'feature',
            prNumber: 41,
            platform: 'GITHUB' as any,
        });
        expect(leaseRepo.updateReady).toHaveBeenCalledWith(
            prKey,
            'mock-sandbox-id',
            undefined,
            true,
            undefined,
            undefined,
        );
    });

    it.each([
        [true, true],
        [undefined, false],
        [false, false],
    ])(
        'a reconnected sandbox is locked down only when its creation recorded it (%s)',
        async (recorded, expected) => {
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:42';
            const doc = {
                _id: prKey,
                leaseCount: 2,
                state: 'READY',
                sandboxId: 'e2b-reused',
                privilegesDropped: recorded,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any;
            leaseRepo.upsertAcquire.mockResolvedValue(doc);
            leaseRepo.findByPrKey.mockResolvedValue(doc);
            const { sandbox } = await manager.acquire(prKey, 'conversation');
            expect(Sandbox.connect).toHaveBeenCalledWith('e2b-reused', {
                apiKey: 'test-e2b-key',
                timeoutMs: 300_000,
            });
            expect(sandbox.privilegesDropped).toBe(expected);
        },
    );

    // ─── Test 9a: release accepts custom idleMs (review uses 30s) ────────

    it('release(leaseId, { idleMs }) overrides the 5min default — review flow uses 30s', async () => {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:99';

        leaseRepo.upsertAcquire.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'CREATING',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);
        leaseRepo.findByPrKey.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'READY',
            sandboxId: '',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        const result = await manager.acquire(prKey, 'review');

        leaseRepo.decrementLease.mockResolvedValue({
            _id: prKey,
            leaseCount: 0,
            state: 'READY',
            sandboxId: 'review-sandbox-id',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        // Caller (CreateSandboxStage) passes 30s
        await manager.release(result.leaseId, { idleMs: 30_000 });

        expect(Sandbox.setTimeout).toHaveBeenCalledWith(
            'review-sandbox-id',
            30_000, // not the 5min default
            { apiKey: 'test-e2b-key' },
        );
    });

    // How long a checkout stays held after its last use (#2628)
    describe('sandbox usage', () => {
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:77';

        // A release waits for the holder's commands to stay quiet for 1s
        beforeEach(() => {
            jest.useFakeTimers({
                doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
            });
        });
        afterEach(() => jest.useRealTimers());
        const goQuiet = () => jest.advanceTimersByTimeAsync(1_000);

        const acquireCreated = async () => {
            leaseRepo.upsertAcquire.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'CREATING',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);
            leaseRepo.findByPrKey.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'READY',
                sandboxId: '',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);
            return manager.acquire(prKey, 'review', undefined, {
                cloneUrl: 'https://github.com/org/repo.git',
                authToken: 'token',
                branch: 'feature',
                platform: 'github' as any,
            });
        };

        const releasedWith = (leaseCount: number) =>
            leaseRepo.decrementLease.mockResolvedValue({
                _id: prKey,
                leaseCount,
                state: 'READY',
                sandboxId: 'review-sandbox-id',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);

        it('stamps the last command and records the release and the provider stop', async () => {
            const { sandbox, leaseId } = await acquireCreated();
            const provided = await (sandboxProvider.createSandboxWithRepo.mock
                .results[0].value as Promise<SandboxInstance>);

            expect(sandbox.usage?.()).toEqual({
                consumer: 'review',
                acquiredAt: expect.any(Date),
            });

            await sandbox.remoteCommands.read('src/a.ts', 1, 10);
            const firstUsedAt = sandbox.usage?.().firstUsedAt;
            await sandbox.run('git status');
            expect(provided.remoteCommands.read).toHaveBeenCalledWith(
                'src/a.ts',
                1,
                10,
            );
            const lastUsedAt = sandbox.usage?.().lastUsedAt;
            expect(firstUsedAt).toBeInstanceOf(Date);
            expect(sandbox.usage?.().firstUsedAt).toBe(firstUsedAt);
            expect(lastUsedAt).toBeInstanceOf(Date);
            await goQuiet();

            releasedWith(0);
            await manager.release(leaseId, { idleMs: 30_000 });

            const usage = sandbox.usage?.();
            expect(usage?.lastUsedAt).toEqual(lastUsedAt);
            expect(usage?.releasedAt).toBeInstanceOf(Date);
            const idleMs =
                usage!.stopAt!.getTime() - usage!.releasedAt!.getTime();
            expect(idleMs).toBeGreaterThanOrEqual(29_000);
            expect(idleMs).toBeLessThanOrEqual(30_000);
        });

        it('reports the sandbox on the job that held it', async () => {
            const emit = jest.fn();

            await runWithJobCost(async () => {
                const { sandbox, leaseId } = await acquireCreated();
                await sandbox.remoteCommands.read('src/a.ts', 1, 10);
                await sandbox.run('git status');
                await goQuiet();
                releasedWith(0);
                await manager.release(leaseId, { idleMs: 30_000 });
            }, emit);

            const [hold] = emit.mock.calls[0][0].sandboxes;
            expect(hold).toMatchObject({
                type: 'e2b',
                consumer: 'review',
                created: true,
                commands: 2,
            });
            expect(hold.busyMs).toBeLessThanOrEqual(hold.heldMs);
            expect(hold.idleMs).toBeGreaterThanOrEqual(29_000);
            expect(hold.idleMs).toBeLessThanOrEqual(30_000);
            expect(hold.open).toBeUndefined();
        });

        // The review does not await its release (#2628)
        it('stamps the release when it starts, before the Mongo writes', async () => {
            const { sandbox, leaseId } = await acquireCreated();
            leaseRepo.decrementLease.mockReturnValueOnce(
                new Promise(() => {}) as any,
            );

            void manager.release(leaseId, { idleMs: 30_000 });

            expect(sandbox.usage?.().releasedAt).toBeInstanceOf(Date);
        });

        it('stops stamping after the release, and logs a use after it once', async () => {
            const { sandbox, leaseId } = await acquireCreated();
            await sandbox.run('git status');
            const lastUsedAt = sandbox.usage?.().lastUsedAt;
            releasedWith(0);
            await manager.release(leaseId, { idleMs: 30_000 });
            const warn = (manager as any).logger.warn as jest.Mock;
            warn.mockClear();

            await sandbox.run('git log');
            await sandbox.remoteCommands.read('src/a.ts', 1, 10);

            expect(sandbox.usage?.().lastUsedAt).toBe(lastUsedAt);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0].message).toContain(
                'sandbox used after release',
            );
        });

        const settle = async () => {
            for (let i = 0; i < 5; i++) {
                await new Promise((r) => setImmediate(r));
            }
        };

        // An orchestrator that times out returns with an agent command still
        // running: the checkout must outlive it, and the caller (the
        // pipeline's end) must not wait for it (#2628)
        it('gives the sandbox back only once a command still running settles, without making the caller wait', async () => {
            const { sandbox, leaseId } = await acquireCreated();
            const provided = await (sandboxProvider.createSandboxWithRepo.mock
                .results[0].value as Promise<SandboxInstance>);
            let finish!: (content: string) => void;
            (provided.readFile as jest.Mock).mockReturnValueOnce(
                new Promise<string>((resolve) => (finish = resolve)),
            );

            const reading = sandbox.readFile('src/a.ts');
            releasedWith(0);
            await manager.release(leaseId, { idleMs: 30_000 });

            expect(sandbox.usage?.().releasedAt).toBeInstanceOf(Date);
            expect(leaseRepo.decrementLease).not.toHaveBeenCalled();
            expect((manager as any).prKeySlots.has(prKey)).toBe(true);

            finish('content');
            await reading;
            await settle();
            expect(leaseRepo.decrementLease).not.toHaveBeenCalled();

            await goQuiet();

            expect(leaseRepo.decrementLease).toHaveBeenCalledTimes(1);
            expect(leaseRepo.setKillAt).toHaveBeenCalledTimes(1);
            expect((manager as any).prKeySlots.has(prKey)).toBe(false);
            expect(sandbox.usage?.().firstUsedAt).toBeInstanceOf(Date);
            expect(sandbox.usage?.().lastUsedAt).toBeUndefined();
        });

        it('waits for a command started after the release too', async () => {
            const { sandbox, leaseId } = await acquireCreated();
            const provided = await (sandboxProvider.createSandboxWithRepo.mock
                .results[0].value as Promise<SandboxInstance>);
            let first!: (value?: unknown) => void;
            let second!: (value?: unknown) => void;
            (provided.run as jest.Mock)
                .mockReturnValueOnce(new Promise<any>((r) => (first = r)))
                .mockReturnValueOnce(new Promise<any>((r) => (second = r)));

            const a = sandbox.run('sleep 8; cat a.ts');
            releasedWith(0);
            await manager.release(leaseId, { idleMs: 30_000 });
            const b = sandbox.run('cat b.ts');

            first();
            await a;
            await settle();
            expect(leaseRepo.decrementLease).not.toHaveBeenCalled();

            second();
            await b;
            await goQuiet();
            expect(leaseRepo.decrementLease).toHaveBeenCalledTimes(1);
        });

        it('a second release of the same lease decrements nothing', async () => {
            const { sandbox, leaseId } = await acquireCreated();
            const provided = await (sandboxProvider.createSandboxWithRepo.mock
                .results[0].value as Promise<SandboxInstance>);
            let finish!: (value?: unknown) => void;
            (provided.run as jest.Mock).mockReturnValueOnce(
                new Promise<any>((r) => (finish = r)),
            );
            const running = sandbox.run('sleep 8');

            releasedWith(0);
            await Promise.all([
                manager.release(leaseId, { idleMs: 30_000 }),
                manager.release(leaseId, { idleMs: 30_000 }),
            ]);
            finish();
            await running;
            await goQuiet();

            expect(leaseRepo.decrementLease).toHaveBeenCalledTimes(1);
        });

        it('gives the sandbox back after the cap when a command never settles', async () => {
            const { sandbox, leaseId } = await acquireCreated();
            const provided = await (sandboxProvider.createSandboxWithRepo.mock
                .results[0].value as Promise<SandboxInstance>);
            (provided.run as jest.Mock).mockReturnValueOnce(
                new Promise(() => {}),
            );
            void sandbox.run('hangs');
            const warn = (manager as any).logger.warn as jest.Mock;

            jest.useFakeTimers({ doNotFake: ['setImmediate'] });
            try {
                releasedWith(0);
                await manager.release(leaseId, { idleMs: 30_000 });
                await settle();
                expect(leaseRepo.decrementLease).not.toHaveBeenCalled();

                jest.advanceTimersByTime(6 * 60 * 1000);
                await settle();
            } finally {
                jest.useRealTimers();
            }

            expect(leaseRepo.decrementLease).toHaveBeenCalledTimes(1);
            const gaveUp = warn.mock.calls.filter(
                ([entry]) =>
                    entry.message ===
                    `SandboxLeaseManager: release gave up waiting for the holder's running commands leaseId="${leaseId}" prKey="${prKey}"`,
            );
            expect(gaveUp).toHaveLength(1);
            expect(gaveUp[0][0].metadata).toEqual({
                leaseId,
                prKey,
                running: 1,
                stillRunning: 1,
                waitedMs: 6 * 60 * 1000,
            });
        });

        it('releases at once when the holder has been quiet', async () => {
            const { sandbox, leaseId } = await acquireCreated();
            await sandbox.run('git status');
            await goQuiet();

            releasedWith(0);
            await manager.release(leaseId, { idleMs: 30_000 });

            expect(leaseRepo.decrementLease).toHaveBeenCalledTimes(1);
        });

        // A tool can run two commands back to back (an outline-first read
        // reads the file, then reads it again): a running count of 0 between
        // them is not the holder being done (#2628)
        it('keeps the sandbox through a tool that runs two commands back to back', async () => {
            const { sandbox, leaseId } = await acquireCreated();
            const provided = await (sandboxProvider.createSandboxWithRepo.mock
                .results[0].value as Promise<SandboxInstance>);
            let finishFirst!: (content: string) => void;
            let finishSecond!: (content: string) => void;
            (provided.readFile as jest.Mock)
                .mockReturnValueOnce(
                    new Promise<string>((resolve) => (finishFirst = resolve)),
                )
                .mockReturnValueOnce(
                    new Promise<string>((resolve) => (finishSecond = resolve)),
                );

            const tool = (async () => {
                await sandbox.readFile('a.ts');
                return sandbox.readFile('a.ts');
            })();
            releasedWith(0);
            await manager.release(leaseId, { idleMs: 30_000 });

            finishFirst('first');
            await settle();
            // The second read runs 800ms: past where the first one's quiet
            // window would have ended
            await jest.advanceTimersByTimeAsync(800);
            finishSecond('again');
            await expect(tool).resolves.toBe('again');

            await jest.advanceTimersByTimeAsync(999);
            expect(leaseRepo.decrementLease).not.toHaveBeenCalled();

            await jest.advanceTimersByTimeAsync(1);
            expect(leaseRepo.decrementLease).toHaveBeenCalledTimes(1);
        });

        // astGrep writes its config, reads its rule file from the target
        // branch (not a sandbox command), then writes it and scans: the
        // release lands in the read and must not give the checkout back
        // before the scan (#2628)
        it('keeps the sandbox through a held call that waits on something else between its commands', async () => {
            const { sandbox, leaseId } = await acquireCreated();
            const provided = await (sandboxProvider.createSandboxWithRepo.mock
                .results[0].value as Promise<SandboxInstance>);
            let finishScan!: () => void;
            (provided.run as jest.Mock)
                .mockResolvedValueOnce({ stdout: '', exitCode: 0 })
                .mockReturnValueOnce(
                    new Promise<any>(
                        (resolve) =>
                            (finishScan = () =>
                                resolve({ stdout: 'match', exitCode: 0 })),
                    ),
                );
            let finishRead!: (rules: string) => void;
            const readRules = new Promise<string>(
                (resolve) => (finishRead = resolve),
            );

            const call = sandbox.remoteCommands.hold!(async () => {
                await sandbox.run('write sgconfig.yml');
                const rules = await readRules;
                return sandbox.run(`scan ${rules}`);
            });
            await settle();
            releasedWith(0);

            // The read takes 6s: well past the config write's quiet window
            await jest.advanceTimersByTimeAsync(1_000);
            await manager.release(leaseId, { idleMs: 30_000 });
            await jest.advanceTimersByTimeAsync(5_000);
            expect(leaseRepo.decrementLease).not.toHaveBeenCalled();

            finishRead('rules.yml');
            await settle();
            expect(provided.run).toHaveBeenLastCalledWith('scan rules.yml');
            await jest.advanceTimersByTimeAsync(2_000);
            expect(leaseRepo.decrementLease).not.toHaveBeenCalled();

            finishScan();
            await expect(call).resolves.toEqual({
                stdout: 'match',
                exitCode: 0,
            });
            await jest.advanceTimersByTimeAsync(999);
            expect(leaseRepo.decrementLease).not.toHaveBeenCalled();

            await jest.advanceTimersByTimeAsync(1);
            expect(leaseRepo.decrementLease).toHaveBeenCalledTimes(1);
        });

        it('does not stamp a held call as a use of the sandbox', async () => {
            const { sandbox, leaseId } = await acquireCreated();

            await expect(
                sandbox.remoteCommands.hold!(async () => 'read elsewhere'),
            ).resolves.toBe('read elsewhere');
            await goQuiet();
            releasedWith(0);
            await manager.release(leaseId, { idleMs: 30_000 });

            expect(sandbox.usage?.().firstUsedAt).toBeUndefined();
            expect(sandbox.usage?.().lastUsedAt).toBeUndefined();
            expect(leaseRepo.decrementLease).toHaveBeenCalledTimes(1);
        });

        const usesAfterRelease = () =>
            ((manager as any).logger.warn as jest.Mock).mock.calls.filter(
                ([entry]) =>
                    String(entry.message).includes(
                        'sandbox used after release',
                    ),
            );

        it('does not log a use after release for the commands of a call held since before it', async () => {
            const { sandbox, leaseId } = await acquireCreated();
            let finishRead!: () => void;
            const readRules = new Promise<void>(
                (resolve) => (finishRead = resolve),
            );
            const call = sandbox.remoteCommands.hold!(async () => {
                await sandbox.run('write sgconfig.yml');
                await readRules;
                await sandbox.run('write rules.yml');
                return sandbox.run('scan');
            });
            await settle();
            const lastUsedAt = sandbox.usage?.().lastUsedAt;

            await jest.advanceTimersByTimeAsync(1_000);
            releasedWith(0);
            await manager.release(leaseId, { idleMs: 30_000 });
            finishRead();
            await call;

            expect(usesAfterRelease()).toHaveLength(0);
            expect(sandbox.usage?.().lastUsedAt).toBe(lastUsedAt);

            await sandbox.run('git log');
            expect(usesAfterRelease()).toHaveLength(1);
        });

        it('logs a use after release for a call held only after it', async () => {
            const { sandbox, leaseId } = await acquireCreated();
            releasedWith(0);
            await manager.release(leaseId, { idleMs: 30_000 });

            await sandbox.remoteCommands.hold!(() => sandbox.run('git log'));

            expect(usesAfterRelease()).toHaveLength(1);
        });

        // A process that exits right after a release (a security-scan slice
        // child closes Nest, then exits) must still decrement the lease
        describe('at shutdown', () => {
            it('finishes a release still in its quiet window before Mongo closes', async () => {
                const { sandbox, leaseId } = await acquireCreated();
                await sandbox.run('git log -1');

                releasedWith(0);
                await manager.release(leaseId, { idleMs: 30_000 });
                expect(leaseRepo.decrementLease).not.toHaveBeenCalled();

                await manager.beforeApplicationShutdown();

                expect(leaseRepo.decrementLease).toHaveBeenCalledTimes(1);
                expect(leaseRepo.setKillAt).toHaveBeenCalledTimes(1);
            });

            it('stops waiting for a command that is still running', async () => {
                const { sandbox, leaseId } = await acquireCreated();
                const provided = await (sandboxProvider.createSandboxWithRepo
                    .mock.results[0].value as Promise<SandboxInstance>);
                (provided.run as jest.Mock).mockReturnValueOnce(
                    new Promise(() => {}),
                );
                void sandbox.run('hangs');

                releasedWith(0);
                await manager.release(leaseId, { idleMs: 30_000 });
                await manager.beforeApplicationShutdown();

                expect(leaseRepo.decrementLease).toHaveBeenCalledTimes(1);
                const warn = (manager as any).logger.warn as jest.Mock;
                expect(
                    warn.mock.calls.filter(
                        ([entry]) =>
                            entry.message ===
                            `SandboxLeaseManager: release stopped waiting for the holder's running commands at shutdown leaseId="${leaseId}" prKey="${prKey}"`,
                    ),
                ).toHaveLength(1);
            });

            it('gives back at once a release that arrives during shutdown', async () => {
                const { sandbox, leaseId } = await acquireCreated();
                await sandbox.run('git log -1');
                await manager.beforeApplicationShutdown();

                releasedWith(0);
                await manager.release(leaseId, { idleMs: 30_000 });

                expect(leaseRepo.decrementLease).toHaveBeenCalledTimes(1);
            });
        });

        it('decrements only the lease on the sandbox it was given', async () => {
            const { sandbox, leaseId } = await acquireCreated();
            await goQuiet();

            releasedWith(0);
            await manager.release(leaseId, { idleMs: 30_000 });

            expect(leaseRepo.decrementLease).toHaveBeenCalledWith(
                prKey,
                sandbox.sandboxId,
            );
        });

        // The lease was retired and a new one created for the prKey (a
        // joiner whose connect failed cold-created it): this release must
        // leave the new holder's lease alone (#2628)
        it('schedules nothing when its lease was replaced', async () => {
            const { sandbox, leaseId } = await acquireCreated();
            await goQuiet();
            leaseRepo.decrementLease.mockResolvedValueOnce(null);

            await manager.release(leaseId, { idleMs: 30_000 });

            expect(leaseRepo.setKillAt).not.toHaveBeenCalled();
            expect(sandbox.usage?.().stopAt).toBeUndefined();
        });

        it('stamps a command that fails too', async () => {
            const { sandbox } = await acquireCreated();
            const provided = await (sandboxProvider.createSandboxWithRepo.mock
                .results[0].value as Promise<SandboxInstance>);
            (provided.readFile as jest.Mock).mockRejectedValueOnce(
                new Error('ENOENT'),
            );

            await expect(sandbox.readFile('missing')).rejects.toThrow('ENOENT');

            expect(sandbox.usage?.().lastUsedAt).toBeInstanceOf(Date);
        });

        // A review releases before publishing: E2B must not hold its comments
        it("does not wait for E2B's idle timeout to release", async () => {
            const { leaseId } = await acquireCreated();
            jest.spyOn(Sandbox, 'setTimeout').mockReturnValueOnce(
                new Promise(() => {}),
            );

            releasedWith(0);
            await manager.release(leaseId, { idleMs: 30_000 });

            expect(Sandbox.setTimeout).toHaveBeenCalledWith(
                'review-sandbox-id',
                30_000,
                { apiKey: 'test-e2b-key' },
            );
            expect(leaseRepo.setKillAt).toHaveBeenCalled();
        });

        // A holder that joins between the decrement and killAt keeps the
        // sandbox: no kill, no E2B timeout (#2628)
        it('schedules nothing when a holder joined before killAt was written', async () => {
            const { sandbox, leaseId } = await acquireCreated();
            const setTimeoutSpy = jest
                .spyOn(Sandbox, 'setTimeout')
                .mockResolvedValue(undefined as any);
            leaseRepo.setKillAt.mockResolvedValueOnce(false);

            releasedWith(0);
            await manager.release(leaseId, { idleMs: 30_000 });
            await new Promise((r) => setImmediate(r));

            expect(sandbox.usage?.().stopAt).toBeUndefined();
            expect(setTimeoutSpy).not.toHaveBeenCalled();
        });

        it('gives a sandbox held again its time back when the idle timeout landed after the joiner', async () => {
            const { leaseId } = await acquireCreated();
            const setTimeoutSpy = jest
                .spyOn(Sandbox, 'setTimeout')
                .mockResolvedValue(undefined as any);
            const expiresAt = new Date(Date.now() + 20 * 60 * 1000);
            leaseRepo.findByPrKey.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'READY',
                sandboxId: 'review-sandbox-id',
                expiresAt,
            } as any);

            releasedWith(0);
            await manager.release(leaseId, { idleMs: 30_000 });
            await new Promise((r) => setImmediate(r));
            await new Promise((r) => setImmediate(r));

            expect(setTimeoutSpy).toHaveBeenCalledTimes(2);
            expect(setTimeoutSpy.mock.calls[0][1]).toBe(30_000);
            const restored = setTimeoutSpy.mock.calls[1][1];
            expect(restored).toBeGreaterThan(19 * 60 * 1000);
            expect(restored).toBeLessThanOrEqual(20 * 60 * 1000);
        });

        it('leaves the idle timeout when nobody joined', async () => {
            const { leaseId } = await acquireCreated();
            const setTimeoutSpy = jest
                .spyOn(Sandbox, 'setTimeout')
                .mockResolvedValue(undefined as any);
            leaseRepo.findByPrKey.mockResolvedValue({
                _id: prKey,
                leaseCount: 0,
                state: 'READY',
                sandboxId: 'review-sandbox-id',
                killAt: new Date(Date.now() + 30_000),
                expiresAt: new Date(Date.now() + 20 * 60 * 1000),
            } as any);

            releasedWith(0);
            await manager.release(leaseId, { idleMs: 30_000 });
            await new Promise((r) => setImmediate(r));
            await new Promise((r) => setImmediate(r));

            expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
            expect(setTimeoutSpy.mock.calls[0][1]).toBe(30_000);
        });

        it('records no stop when another holder keeps the sandbox', async () => {
            const { sandbox, leaseId } = await acquireCreated();

            releasedWith(1);
            await manager.release(leaseId, { idleMs: 30_000 });

            expect(sandbox.usage?.().releasedAt).toBeInstanceOf(Date);
            expect(sandbox.usage?.().stopAt).toBeUndefined();
            expect(leaseRepo.setKillAt).not.toHaveBeenCalled();
        });

        it('hands the null sandbox out as it is', async () => {
            manager = makeLeaseManager(
                leaseRepo,
                makeMockSandboxProvider(false),
                configService,
            );

            const { sandbox } = await acquireCreated();

            expect(sandbox.type).toBe('null');
            expect(sandbox.usage).toBeUndefined();
        });
    });

    // ─── Test 9: mid-create invalidation kills the sandbox ────────────────

    it('kills sandbox when lease was invalidated mid-create (Pitfall 5)', async () => {
        // PR-close arrives WHILE a sandbox is being created. The doc state
        // flips to INVALIDATED. After the provider returns, the manager
        // re-reads the lease, sees INVALIDATED, and must kill the just-
        // created sandbox so it doesn't run for the full ceiling.
        const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:88';
        const cloneParams = {
            cloneUrl: 'https://github.com/org/repo.git',
            authToken: 'token',
            branch: 'feature',
            prNumber: 88,
            platform: 'GITHUB' as any,
        };

        leaseRepo.upsertAcquire.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'CREATING',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        sandboxProvider.createSandboxWithRepo.mockResolvedValue({
            type: 'e2b',
            sandboxId: 'mid-create-sandbox-id',
            cleanup: jest.fn(),
            remoteCommands: {} as any,
            run: jest.fn(),
            readFile: jest.fn(),
            writeFile: jest.fn(),
            repoDir: '/home/user/repo',
        } as any);

        // Post-create check returns INVALIDATED (someone called invalidate())
        leaseRepo.findByPrKey.mockResolvedValue({
            _id: prKey,
            leaseCount: 1,
            state: 'INVALIDATED',
            sandboxId: 'mid-create-sandbox-id',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        } as any);

        await expect(
            manager.acquire(prKey, 'review', undefined, cloneParams),
        ).rejects.toThrow(/invalidated mid-create/);

        // The sandbox was killed (not left for the 35min ceiling)
        expect(Sandbox.kill).toHaveBeenCalledWith('mid-create-sandbox-id', {
            apiKey: 'test-e2b-key',
        });
        // Doc cleaned up
        expect(leaseRepo.delete).toHaveBeenCalledWith(prKey);
    });

    // ─── Local sandbox cleanup tests ─────────────────────────────────────

    describe('local sandbox joiner', () => {
        it('shares an existing local checkout with a joiner when E2B is not configured (#2418)', async () => {
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:2418';
            const os = require('os');
            const path = require('path');
            const localSandboxId = path.join(
                os.tmpdir(),
                'kodus-sandbox-shared2418',
            );
            const providerCleanup = jest.fn();
            const localInstance = {
                type: 'local',
                sandboxId: localSandboxId,
                repoDir: localSandboxId,
                cleanup: providerCleanup,
                remoteCommands: {} as any,
                run: jest.fn(),
                readFile: jest.fn(),
                writeFile: jest.fn(),
            } as any;
            configService.get.mockReturnValue(undefined);
            (sandboxProvider as any).reconnectSandbox = jest
                .fn()
                .mockResolvedValue(localInstance);

            leaseRepo.upsertAcquire.mockResolvedValue({
                _id: prKey,
                leaseCount: 2,
                state: 'READY',
                sandboxId: localSandboxId,
                baseBranch: 'main',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);
            leaseRepo.findByPrKey.mockResolvedValue({
                _id: prKey,
                leaseCount: 2,
                state: 'READY',
                sandboxId: localSandboxId,
                baseBranch: 'main',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);
            leaseRepo.decrementLease.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'READY',
                sandboxId: localSandboxId,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);

            const result = await manager.acquire(prKey, 'conversation');

            expect(
                (sandboxProvider as any).reconnectSandbox,
            ).toHaveBeenCalledWith(localSandboxId);
            expect(
                sandboxProvider.createSandboxWithRepo,
            ).not.toHaveBeenCalled();
            expect(Sandbox.connect).not.toHaveBeenCalled();
            expect(result.sandbox.type).toBe('local');
            expect(result.sandbox.sandboxId).toBe(localSandboxId);
            expect(result.sandbox.repoDir).toBe(localSandboxId);
            expect(result.sandbox.baseBranch).toBe('main');
            expect(result.sandbox.cleanup).not.toBe(providerCleanup);
            expect(result.wasCreated).toBe(false);

            await result.sandbox.cleanup();
            expect(leaseRepo.decrementLease).toHaveBeenCalledWith(
                prKey,
                localSandboxId,
            );
        });

        it('warns when an existing local checkout cannot be reconnected', async () => {
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:2419';
            const os = require('os');
            const path = require('path');
            const missingSandboxId = path.join(
                os.tmpdir(),
                'kodus-sandbox-missing2419',
            );
            const warn = jest.spyOn((manager as any).logger, 'warn');
            configService.get.mockReturnValue(undefined);
            (sandboxProvider as any).reconnectSandbox = jest
                .fn()
                .mockResolvedValue(null);

            leaseRepo.upsertAcquire.mockResolvedValue({
                _id: prKey,
                leaseCount: 2,
                state: 'READY',
                sandboxId: missingSandboxId,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);

            const result = await manager.acquire(prKey, 'conversation');

            expect(result.sandbox.type).toBe('null');
            expect(warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: expect.stringContaining(
                        'could not be reconnected',
                    ),
                }),
            );
        });

        it('does not reuse a local checkout created for a different commit (#2418)', async () => {
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:2420';
            const os = require('os');
            const path = require('path');
            const localSandboxId = path.join(
                os.tmpdir(),
                'kodus-sandbox-othercommit2420',
            );
            const freshSandboxId = path.join(
                os.tmpdir(),
                'kodus-sandbox-fresh2420',
            );
            const cloneParams = {
                cloneUrl: 'https://github.com/org/repo.git',
                authToken: 'token',
                branch: 'feature',
                platform: 'GITHUB' as any,
                checkoutSha: 'b'.repeat(40),
            };
            const localInstance = {
                type: 'local',
                sandboxId: localSandboxId,
                repoDir: localSandboxId,
                cleanup: jest.fn(),
                remoteCommands: {} as any,
                run: jest.fn(),
                readFile: jest.fn(),
                writeFile: jest.fn(),
            } as any;
            const freshInstance = {
                ...localInstance,
                sandboxId: freshSandboxId,
                repoDir: freshSandboxId,
            };
            configService.get.mockReturnValue(undefined);
            (sandboxProvider as any).reconnectSandbox = jest
                .fn()
                .mockResolvedValue(localInstance);
            sandboxProvider.createSandboxWithRepo.mockResolvedValue(
                freshInstance,
            );

            const existingLease = {
                _id: prKey,
                leaseCount: 2,
                state: 'READY',
                sandboxId: localSandboxId,
                baseBranch: 'main',
                checkoutSha: 'a'.repeat(40),
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 35 * 60 * 1000),
            };
            leaseRepo.upsertAcquire
                .mockResolvedValueOnce(existingLease as any)
                .mockResolvedValueOnce({
                    _id: prKey,
                    leaseCount: 1,
                    state: 'CREATING',
                    createdAt: new Date(),
                    expiresAt: new Date(Date.now() + 30 * 60 * 1000),
                } as any);
            leaseRepo.findByPrKey.mockResolvedValue(existingLease as any);

            const result = await manager.acquire(
                prKey,
                'review',
                undefined,
                cloneParams,
            );

            expect(
                (sandboxProvider as any).reconnectSandbox,
            ).not.toHaveBeenCalled();
            expect(sandboxProvider.createSandboxWithRepo).toHaveBeenCalledWith(
                cloneParams,
            );
            expect(leaseRepo.retire).toHaveBeenCalledWith(
                prKey,
                localSandboxId,
                expect.objectContaining({ ownHolds: 1 }),
            );
            expect(result.sandbox.sandboxId).toBe(freshSandboxId);
            expect(result.wasCreated).toBe(true);
        });

        it('reuses a local checkout created for the same commit (#2418)', async () => {
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:2421';
            const os = require('os');
            const path = require('path');
            const localSandboxId = path.join(
                os.tmpdir(),
                'kodus-sandbox-samecommit2421',
            );
            const checkoutSha = 'a'.repeat(40);
            const cloneParams = {
                cloneUrl: 'https://github.com/org/repo.git',
                authToken: 'token',
                branch: 'feature',
                platform: 'GITHUB' as any,
                checkoutSha,
            };
            const localInstance = {
                type: 'local',
                sandboxId: localSandboxId,
                repoDir: localSandboxId,
                cleanup: jest.fn(),
                remoteCommands: {} as any,
                run: jest.fn(),
                readFile: jest.fn(),
                writeFile: jest.fn(),
            } as any;
            configService.get.mockReturnValue(undefined);
            (sandboxProvider as any).reconnectSandbox = jest
                .fn()
                .mockResolvedValue(localInstance);

            const existingLease = {
                _id: prKey,
                leaseCount: 2,
                state: 'READY',
                sandboxId: localSandboxId,
                baseBranch: 'main',
                checkoutSha,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            };
            leaseRepo.upsertAcquire.mockResolvedValue(existingLease as any);
            leaseRepo.findByPrKey.mockResolvedValue(existingLease as any);

            const result = await manager.acquire(
                prKey,
                'review',
                undefined,
                cloneParams,
            );

            expect(
                (sandboxProvider as any).reconnectSandbox,
            ).toHaveBeenCalledWith(localSandboxId);
            expect(
                sandboxProvider.createSandboxWithRepo,
            ).not.toHaveBeenCalled();
            expect(leaseRepo.retire).not.toHaveBeenCalled();
            expect(result.sandbox.type).toBe('local');
            expect(result.sandbox.sandboxId).toBe(localSandboxId);
            expect(result.wasCreated).toBe(false);
        });

        it('does not reuse a local checkout with a different pending diff (#2418)', async () => {
            const crypto = require('crypto');
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:2422';
            const os = require('os');
            const path = require('path');
            const localSandboxId = path.join(
                os.tmpdir(),
                'kodus-sandbox-otherdiff2422',
            );
            const freshSandboxId = path.join(
                os.tmpdir(),
                'kodus-sandbox-fresh2422',
            );
            const checkoutSha = 'a'.repeat(40);
            const cloneParams = {
                cloneUrl: 'https://github.com/org/repo.git',
                authToken: 'token',
                branch: 'feature',
                platform: 'GITHUB' as any,
                checkoutSha,
                unifiedDiff: 'diff --git a/x b/x\n+second diff\n',
            };
            const localInstance = {
                type: 'local',
                sandboxId: localSandboxId,
                repoDir: localSandboxId,
                cleanup: jest.fn(),
                remoteCommands: {} as any,
                run: jest.fn(),
                readFile: jest.fn(),
                writeFile: jest.fn(),
            } as any;
            const freshInstance = {
                ...localInstance,
                sandboxId: freshSandboxId,
                repoDir: freshSandboxId,
            };
            configService.get.mockReturnValue(undefined);
            (sandboxProvider as any).reconnectSandbox = jest
                .fn()
                .mockResolvedValue(localInstance);
            sandboxProvider.createSandboxWithRepo.mockResolvedValue(
                freshInstance,
            );

            const existingLease = {
                _id: prKey,
                leaseCount: 2,
                state: 'READY',
                sandboxId: localSandboxId,
                baseBranch: 'main',
                checkoutSha,
                diffDigest: crypto
                    .createHash('sha256')
                    .update('diff --git a/x b/x\n+first diff\n')
                    .digest('hex'),
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 35 * 60 * 1000),
            };
            leaseRepo.upsertAcquire
                .mockResolvedValueOnce(existingLease as any)
                .mockResolvedValueOnce({
                    _id: prKey,
                    leaseCount: 1,
                    state: 'CREATING',
                    createdAt: new Date(),
                    expiresAt: new Date(Date.now() + 30 * 60 * 1000),
                } as any);
            leaseRepo.findByPrKey.mockResolvedValue(existingLease as any);

            const result = await manager.acquire(
                prKey,
                'review',
                undefined,
                cloneParams,
            );

            expect(
                (sandboxProvider as any).reconnectSandbox,
            ).not.toHaveBeenCalled();
            expect(sandboxProvider.createSandboxWithRepo).toHaveBeenCalledWith(
                cloneParams,
            );
            expect(result.sandbox.sandboxId).toBe(freshSandboxId);
            expect(result.wasCreated).toBe(true);
        });

        it('reuses a local checkout with the same pending diff (#2418)', async () => {
            const crypto = require('crypto');
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:2423';
            const os = require('os');
            const path = require('path');
            const localSandboxId = path.join(
                os.tmpdir(),
                'kodus-sandbox-samediff2423',
            );
            const checkoutSha = 'a'.repeat(40);
            const unifiedDiff = 'diff --git a/x b/x\n+same diff\n';
            const cloneParams = {
                cloneUrl: 'https://github.com/org/repo.git',
                authToken: 'token',
                branch: 'feature',
                platform: 'GITHUB' as any,
                checkoutSha,
                unifiedDiff,
            };
            const localInstance = {
                type: 'local',
                sandboxId: localSandboxId,
                repoDir: localSandboxId,
                cleanup: jest.fn(),
                remoteCommands: {} as any,
                run: jest.fn(),
                readFile: jest.fn(),
                writeFile: jest.fn(),
            } as any;
            configService.get.mockReturnValue(undefined);
            (sandboxProvider as any).reconnectSandbox = jest
                .fn()
                .mockResolvedValue(localInstance);

            const existingLease = {
                _id: prKey,
                leaseCount: 2,
                state: 'READY',
                sandboxId: localSandboxId,
                baseBranch: 'main',
                checkoutSha,
                diffDigest: crypto
                    .createHash('sha256')
                    .update(unifiedDiff)
                    .digest('hex'),
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            };
            leaseRepo.upsertAcquire.mockResolvedValue(existingLease as any);
            leaseRepo.findByPrKey.mockResolvedValue(existingLease as any);

            const result = await manager.acquire(
                prKey,
                'review',
                undefined,
                cloneParams,
            );

            expect(
                (sandboxProvider as any).reconnectSandbox,
            ).toHaveBeenCalledWith(localSandboxId);
            expect(
                sandboxProvider.createSandboxWithRepo,
            ).not.toHaveBeenCalled();
            expect(result.sandbox.type).toBe('local');
            expect(result.sandbox.sandboxId).toBe(localSandboxId);
            expect(result.wasCreated).toBe(false);
        });
    });

    describe('local sandbox cleanup', () => {
        it('cleans local dir immediately when leaseCount reaches zero on release', async () => {
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:42';
            const os = require('os');
            const path = require('path');
            const localSandboxId = path.join(
                os.tmpdir(),
                'kodus-sandbox-abc123',
            );

            leaseRepo.upsertAcquire.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'CREATING',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);
            leaseRepo.findByPrKey.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'READY',
                sandboxId: localSandboxId,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);

            sandboxProvider.createSandboxWithRepo.mockResolvedValue({
                type: 'local',
                sandboxId: localSandboxId,
                cleanup: jest.fn(),
                remoteCommands: {} as any,
                run: jest.fn(),
                readFile: jest.fn(),
                writeFile: jest.fn(),
                repoDir: localSandboxId,
            } as any);

            const result = await manager.acquire(prKey, 'review', undefined, {
                cloneUrl: 'https://github.com/org/repo.git',
                authToken: 'token',
                branch: 'feature',
                prNumber: 42,
                platform: 'GITHUB' as any,
            });

            leaseRepo.decrementLease.mockResolvedValue({
                _id: prKey,
                leaseCount: 0,
                state: 'READY',
                sandboxId: localSandboxId,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);
            leaseRepo.claimCleanup.mockResolvedValue({
                _id: prKey,
                sandboxId: localSandboxId,
                cleanupStatus: 'in_progress',
            } as any);
            leaseRepo.completeCleanup.mockResolvedValue(true);

            await manager.release(result.leaseId);

            expect(leaseRepo.claimCleanup).toHaveBeenCalledWith(
                prKey,
                localSandboxId,
                true,
            );
            expect(leaseRepo.completeCleanup).toHaveBeenCalledWith(
                prKey,
                localSandboxId,
            );
            expect(leaseRepo.setKillAt).not.toHaveBeenCalled();
            expect(Sandbox.setTimeout).not.toHaveBeenCalled();
        });

        it('does not delete a fresh lease with different sandboxId', async () => {
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:43';
            const os = require('os');
            const path = require('path');
            const oldSandboxId = path.join(os.tmpdir(), 'kodus-sandbox-old');

            leaseRepo.claimCleanup.mockResolvedValue(null);

            leaseRepo.decrementLease.mockResolvedValue({
                _id: prKey,
                leaseCount: 0,
                state: 'READY',
                sandboxId: oldSandboxId,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);

            leaseRepo.upsertAcquire.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'CREATING',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);
            leaseRepo.findByPrKey.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'READY',
                sandboxId: oldSandboxId,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);
            sandboxProvider.createSandboxWithRepo.mockResolvedValue({
                type: 'local',
                sandboxId: oldSandboxId,
                cleanup: jest.fn(),
                remoteCommands: {} as any,
                run: jest.fn(),
                readFile: jest.fn(),
                writeFile: jest.fn(),
                repoDir: oldSandboxId,
            } as any);

            const result = await manager.acquire(prKey, 'review', undefined, {
                cloneUrl: 'https://github.com/org/repo.git',
                authToken: 'token',
                branch: 'feature',
                prNumber: 43,
                platform: 'GITHUB' as any,
            });

            await manager.release(result.leaseId);

            expect(leaseRepo.claimCleanup).toHaveBeenCalledWith(
                prKey,
                oldSandboxId,
                true,
            );
            expect(leaseRepo.completeCleanup).not.toHaveBeenCalled();
            expect(leaseRepo.failCleanup).not.toHaveBeenCalled();
        });

        it('skips local cleanup when concurrent acquire bumps leaseCount before claimCleanup', async () => {
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:44';
            const os = require('os');
            const path = require('path');
            const localSandboxId = path.join(os.tmpdir(), 'kodus-sandbox-race');

            leaseRepo.upsertAcquire.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'CREATING',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);
            leaseRepo.findByPrKey.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'READY',
                sandboxId: localSandboxId,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);
            sandboxProvider.createSandboxWithRepo.mockResolvedValue({
                type: 'local',
                sandboxId: localSandboxId,
                cleanup: jest.fn(),
                remoteCommands: {} as any,
                run: jest.fn(),
                readFile: jest.fn(),
                writeFile: jest.fn(),
                repoDir: localSandboxId,
            } as any);

            const result = await manager.acquire(prKey, 'review', undefined, {
                cloneUrl: 'https://github.com/org/repo.git',
                authToken: 'token',
                branch: 'feature',
                prNumber: 44,
                platform: 'GITHUB' as any,
            });

            // After decrement, leaseCount is 0 but a concurrent acquire
            // already bumped it back to 1 — claimCleanup with
            // requireLeaseCountZero=true returns null (filter doesn't match).
            leaseRepo.decrementLease.mockResolvedValue({
                _id: prKey,
                leaseCount: 0,
                state: 'READY',
                sandboxId: localSandboxId,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);
            leaseRepo.claimCleanup.mockResolvedValue(null);

            await manager.release(result.leaseId);

            expect(leaseRepo.claimCleanup).toHaveBeenCalledWith(
                prKey,
                localSandboxId,
                true,
            );
            expect(leaseRepo.completeCleanup).not.toHaveBeenCalled();
        });

        it('invalidates a READY local lease when cleanup claim loses a race', async () => {
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:46';
            const os = require('os');
            const path = require('path');
            const localSandboxId = path.join(
                os.tmpdir(),
                'kodus-sandbox-invalidate-race',
            );

            leaseRepo.findByPrKey
                .mockResolvedValueOnce({
                    _id: prKey,
                    leaseCount: 0,
                    state: 'READY',
                    sandboxId: localSandboxId,
                } as any)
                .mockResolvedValueOnce({
                    _id: prKey,
                    leaseCount: 1,
                    state: 'READY',
                    sandboxId: localSandboxId,
                } as any);
            leaseRepo.claimCleanup.mockResolvedValue(null);

            await manager.invalidate(prKey);

            expect(leaseRepo.markInvalidated).toHaveBeenCalledWith(prKey);
        });

        it('creator failure on local sandbox preserves retry marker instead of deleting lease', async () => {
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:45';
            const os = require('os');
            const path = require('path');
            const localSandboxId = path.join(os.tmpdir(), 'kodus-sandbox-fail');
            const cloneParams = {
                cloneUrl: 'https://github.com/org/repo.git',
                authToken: 'token',
                branch: 'feature',
                prNumber: 45,
                platform: 'GITHUB' as any,
            };

            leaseRepo.upsertAcquire.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'CREATING',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);

            sandboxProvider.createSandboxWithRepo.mockResolvedValue({
                type: 'local',
                sandboxId: localSandboxId,
                cleanup: jest.fn(),
                remoteCommands: {} as any,
                run: jest.fn(),
                readFile: jest.fn(),
                writeFile: jest.fn(),
                repoDir: localSandboxId,
            } as any);

            // updateReady fails AFTER the local sandbox was created
            leaseRepo.updateReady.mockRejectedValue(
                new Error('Mongo connection lost'),
            );

            // Mock deleteLocalSandbox to throw so cleanup fails
            (localCleanup.deleteLocalSandbox as jest.Mock).mockRejectedValue(
                new Error('ENOENT: dir locked'),
            );

            // Mock claimCleanup to return a doc (sandboxId is on doc)
            leaseRepo.claimCleanup.mockResolvedValue({
                _id: prKey,
                sandboxId: localSandboxId,
                cleanupStatus: 'in_progress',
            } as any);

            await expect(
                manager.acquire(prKey, 'review', undefined, cloneParams),
            ).rejects.toThrow(/Mongo connection lost/);

            expect(leaseRepo.claimCleanup).toHaveBeenCalledWith(
                prKey,
                localSandboxId,
            );
            expect(leaseRepo.failCleanup).toHaveBeenCalledWith(
                prKey,
                localSandboxId,
                'ENOENT: dir locked',
            );
            expect(leaseRepo.delete).not.toHaveBeenCalled();
        });

        it('creator failure logs warning when sandboxId not on doc', async () => {
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:46';
            const os = require('os');
            const path = require('path');
            const localSandboxId = path.join(
                os.tmpdir(),
                'kodus-sandbox-orphan',
            );
            const cloneParams = {
                cloneUrl: 'https://github.com/org/repo.git',
                authToken: 'token',
                branch: 'feature',
                prNumber: 46,
                platform: 'GITHUB' as any,
            };

            leaseRepo.upsertAcquire.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'CREATING',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);

            sandboxProvider.createSandboxWithRepo.mockResolvedValue({
                type: 'local',
                sandboxId: localSandboxId,
                cleanup: jest.fn(),
                remoteCommands: {} as any,
                run: jest.fn(),
                readFile: jest.fn(),
                writeFile: jest.fn(),
                repoDir: localSandboxId,
            } as any);

            // updateReady fails AFTER the local sandbox was created
            leaseRepo.updateReady.mockRejectedValue(
                new Error('Mongo connection lost'),
            );

            // Mock deleteLocalSandbox to throw so cleanup fails
            (localCleanup.deleteLocalSandbox as jest.Mock).mockRejectedValue(
                new Error('ENOENT: dir locked'),
            );

            // Mock claimCleanup to return null (sandboxId not on doc)
            leaseRepo.claimCleanup.mockResolvedValue(null);

            await expect(
                manager.acquire(prKey, 'review', undefined, cloneParams),
            ).rejects.toThrow(/Mongo connection lost/);

            expect(leaseRepo.claimCleanup).toHaveBeenCalledWith(
                prKey,
                localSandboxId,
            );
            expect(leaseRepo.failCleanup).not.toHaveBeenCalled();
            expect(leaseRepo.delete).not.toHaveBeenCalled();
        });

        it('acquire on INVALIDATED decrements leaseCount without deleting doc', async () => {
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:47';
            const os = require('os');
            const path = require('path');
            const localSandboxId = path.join(
                os.tmpdir(),
                'kodus-sandbox-invalidated',
            );

            leaseRepo.upsertAcquire.mockResolvedValue({
                _id: prKey,
                leaseCount: 2,
                state: 'INVALIDATED',
                sandboxId: localSandboxId,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);

            leaseRepo.decrementLease.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'INVALIDATED',
            } as any);

            await expect(manager.acquire(prKey, 'review')).rejects.toThrow(
                /sandbox invalidated/,
            );

            // Must decrement the leaked leaseCount
            expect(leaseRepo.decrementLease).toHaveBeenCalledWith(prKey);
            // Must NOT delete the doc — creator may still need to observe INVALIDATED
            expect(leaseRepo.delete).not.toHaveBeenCalled();
            // Must NOT delete the local sandbox — active leases may still use it
            expect(localCleanup.deleteLocalSandbox).not.toHaveBeenCalled();
        });

        it('acquire rejects a local lease with FAILED cleanup', async () => {
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:48';
            const os = require('os');
            const path = require('path');
            const localSandboxId = path.join(
                os.tmpdir(),
                'kodus-sandbox-failed',
            );

            leaseRepo.upsertAcquire.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'READY',
                sandboxId: localSandboxId,
                cleanupStatus: 'failed',
            } as any);
            leaseRepo.decrementLease.mockResolvedValue({
                _id: prKey,
                leaseCount: 0,
                state: 'READY',
                sandboxId: localSandboxId,
                cleanupStatus: 'failed',
            } as any);

            await expect(manager.acquire(prKey, 'review')).rejects.toThrow(
                /cleanup previously failed/,
            );
            expect(leaseRepo.decrementLease).toHaveBeenCalledWith(prKey);
        });

        it('mid-create invalidation preserves lease doc when local cleanup fails', async () => {
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:88';
            const os = require('os');
            const path = require('path');
            const localSandboxId = path.join(
                os.tmpdir(),
                'kodus-sandbox-mid-create',
            );
            const cloneParams = {
                cloneUrl: 'https://github.com/org/repo.git',
                authToken: 'token',
                branch: 'feature',
                prNumber: 88,
                platform: 'GITHUB' as any,
            };

            leaseRepo.upsertAcquire.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'CREATING',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);

            sandboxProvider.createSandboxWithRepo.mockResolvedValue({
                type: 'local',
                sandboxId: localSandboxId,
                cleanup: jest.fn(),
                remoteCommands: {} as any,
                run: jest.fn(),
                readFile: jest.fn(),
                writeFile: jest.fn(),
                repoDir: localSandboxId,
            } as any);

            leaseRepo.findByPrKey.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'INVALIDATED',
                sandboxId: localSandboxId,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);

            (localCleanup.deleteLocalSandbox as jest.Mock).mockRejectedValue(
                new Error('Permission denied'),
            );

            await expect(
                manager.acquire(prKey, 'review', undefined, cloneParams),
            ).rejects.toThrow(/invalidated mid-create/);

            expect(localCleanup.deleteLocalSandbox).toHaveBeenCalledWith(
                localSandboxId,
            );
            // Finding 4 fix: lease doc preserved so reaper can retry
            expect(leaseRepo.delete).not.toHaveBeenCalled();
        });

        it('acquire waits for cleanup IN_PROGRESS then retries', async () => {
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:50';

            // First upsertAcquire returns doc with cleanupStatus IN_PROGRESS
            // Second call (retry) returns normal CREATING doc
            leaseRepo.upsertAcquire
                .mockResolvedValueOnce({
                    _id: prKey,
                    leaseCount: 1,
                    state: 'READY',
                    cleanupStatus: 'in_progress',
                    sandboxId: '/tmp/kodus-sandbox-cleanup-wait',
                    createdAt: new Date(),
                    expiresAt: new Date(Date.now() + 30 * 60 * 1000),
                } as any)
                .mockResolvedValueOnce({
                    _id: prKey,
                    leaseCount: 1,
                    state: 'CREATING',
                    createdAt: new Date(),
                    expiresAt: new Date(Date.now() + 30 * 60 * 1000),
                } as any);

            // Poll finds doc gone (cleanup completed)
            leaseRepo.findByPrKey.mockResolvedValue(null);

            // Post-create check: READY
            leaseRepo.findByPrKey.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'READY',
                sandboxId: '',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);

            jest.useFakeTimers();
            const acquirePromise = manager.acquire(prKey, 'review');
            await jest.runAllTimersAsync();
            const result = await acquirePromise;
            jest.useRealTimers();

            expect(result.sandbox).toBeDefined();
            // Two upsertAcquire calls: first hit IN_PROGRESS, second succeeded
            expect(leaseRepo.upsertAcquire).toHaveBeenCalledTimes(2);
        });

        it('acquire on IN_PROGRESS undoes the leaseCount increment before waiting', async () => {
            // Regression: upsertAcquire() increments leaseCount on a doc that is
            // being cleaned up. The wait path must decrement it immediately —
            // cleanup's claim requires leaseCount <= 0, so holding the increment
            // while polling would deadlock the very cleanup we're waiting for.
            const prKey = '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:51';

            leaseRepo.upsertAcquire
                .mockResolvedValueOnce({
                    _id: prKey,
                    leaseCount: 1,
                    state: 'READY',
                    cleanupStatus: 'in_progress',
                    sandboxId: '/tmp/kodus-sandbox-inprogress-undo',
                    createdAt: new Date(),
                    expiresAt: new Date(Date.now() + 30 * 60 * 1000),
                } as any)
                .mockResolvedValueOnce({
                    _id: prKey,
                    leaseCount: 1,
                    state: 'CREATING',
                    createdAt: new Date(),
                    expiresAt: new Date(Date.now() + 30 * 60 * 1000),
                } as any);

            // Cleanup completes: doc gone on first poll.
            leaseRepo.findByPrKey.mockResolvedValueOnce(null);
            // Post-create check for the retry's creator path: READY.
            leaseRepo.findByPrKey.mockResolvedValue({
                _id: prKey,
                leaseCount: 1,
                state: 'READY',
                sandboxId: '',
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any);

            jest.useFakeTimers();
            const acquirePromise = manager.acquire(prKey, 'review');
            await jest.runAllTimersAsync();
            await acquirePromise;
            jest.useRealTimers();

            // The IN_PROGRESS branch must have released its increment. The
            // creator retry (state CREATING, leaseCount 1) does not decrement,
            // so exactly one decrement — the IN_PROGRESS undo — is expected.
            expect(leaseRepo.decrementLease).toHaveBeenCalledWith(prKey);
            expect(leaseRepo.decrementLease).toHaveBeenCalledTimes(1);
        });
    });
});

// ─── Test 5: Reaper cleans crashed-worker lease ───────────────────────────

describe('SandboxLeaseReaperService', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        (Sandbox.kill as jest.Mock).mockReset();
        (Sandbox.kill as jest.Mock).mockResolvedValue(undefined);
        (localCleanup.deleteLocalSandbox as jest.Mock).mockResolvedValue(
            undefined,
        );
    });

    it('reaper cleans ALL expired leases regardless of leaseCount (crashed-worker scenario)', async () => {
        const leaseRepo = makeMockLeaseRepo();
        const configService = makeMockConfigService('test-e2b-key');

        // Expired lease with leaseCount:1 (crashed worker never called release)
        leaseRepo.findExpired.mockResolvedValue([
            {
                _id: 'org:repo:1',
                sandboxId: 'e2b-123',
                leaseCount: 1,
                state: 'READY',
                createdAt: new Date(Date.now() - 60 * 60 * 1000),
                expiresAt: new Date(Date.now() - 10 * 60 * 1000),
            } as any,
        ]);

        const mockLock = { release: jest.fn().mockResolvedValue(undefined) };
        const mockDistributedLockService = {
            acquire: jest.fn().mockResolvedValue(mockLock),
        };

        const reaper = new SandboxLeaseReaperService(
            leaseRepo,
            mockDistributedLockService as any,
            configService,
        );

        await reaper.reapExpiredLeases();

        // Sandbox.kill called with the expired sandbox ID
        expect(Sandbox.kill).toHaveBeenCalledWith('e2b-123', {
            apiKey: 'test-e2b-key',
        });

        // Mongo doc deleted
        expect(leaseRepo.delete).toHaveBeenCalledWith('org:repo:1');
    });

    // ─── Idle-kill cron tests ────────────────────────────────────────────

    it('killIdleSandboxes: kills + deletes leases past their killAt', async () => {
        const leaseRepo = makeMockLeaseRepo();
        const configService = makeMockConfigService('test-e2b-key');

        leaseRepo.findReadyToKill.mockResolvedValue([
            {
                _id: 'org-uuid:repo:1',
                sandboxId: 'e2b-idle-1',
                leaseCount: 0,
                state: 'READY',
                killAt: new Date(Date.now() - 1000),
                createdAt: new Date(Date.now() - 60 * 1000),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any,
            {
                _id: 'org-uuid:repo:2',
                sandboxId: 'e2b-idle-2',
                leaseCount: 0,
                state: 'READY',
                killAt: new Date(Date.now() - 2000),
                createdAt: new Date(Date.now() - 60 * 1000),
                expiresAt: new Date(Date.now() + 30 * 60 * 1000),
            } as any,
        ]);

        const mockLock = { release: jest.fn().mockResolvedValue(undefined) };
        const mockDistributedLockService = {
            acquire: jest.fn().mockResolvedValue(mockLock),
        };

        const reaper = new SandboxLeaseReaperService(
            leaseRepo,
            mockDistributedLockService as any,
            configService,
        );

        await reaper.killIdleSandboxes();

        // Acquired the dedicated idle-kill lock (NOT the reaper one)
        expect(mockDistributedLockService.acquire).toHaveBeenCalledWith(
            'CRON:SANDBOX:IDLE_KILL',
            { ttl: 25_000 },
        );
        expect(Sandbox.kill).toHaveBeenCalledWith('e2b-idle-1', {
            apiKey: 'test-e2b-key',
        });
        expect(Sandbox.kill).toHaveBeenCalledWith('e2b-idle-2', {
            apiKey: 'test-e2b-key',
        });
        expect(leaseRepo.delete).toHaveBeenCalledWith('org-uuid:repo:1');
        expect(leaseRepo.delete).toHaveBeenCalledWith('org-uuid:repo:2');
        expect(mockLock.release).toHaveBeenCalledTimes(1);
    });

    it('killIdleSandboxes: skips when another worker holds the lock', async () => {
        const leaseRepo = makeMockLeaseRepo();
        const configService = makeMockConfigService('test-e2b-key');

        // Lock service returns null — another worker is sweeping
        const mockDistributedLockService = {
            acquire: jest.fn().mockResolvedValue(null),
        };

        const reaper = new SandboxLeaseReaperService(
            leaseRepo,
            mockDistributedLockService as any,
            configService,
        );

        await reaper.killIdleSandboxes();

        // Did not query Mongo nor call E2B — clean exit
        expect(leaseRepo.findReadyToKill).not.toHaveBeenCalled();
        expect(Sandbox.kill).not.toHaveBeenCalled();
        expect(leaseRepo.delete).not.toHaveBeenCalled();
    });

    // ─── Concurrency and error isolation tests ──────────────────────────

    it('reapExpiredLeases: processes with bounded concurrency (max 5 in-flight)', async () => {
        const leaseRepo = makeMockLeaseRepo();
        const configService = makeMockConfigService('test-e2b-key');

        // Create 10 expired leases
        const leases = Array.from({ length: 10 }, (_, i) => ({
            _id: `org:repo:${i}`,
            sandboxId: `e2b-${i}`,
            state: 'READY',
        }));
        leaseRepo.findExpired.mockResolvedValue(leases as any);

        let maxConcurrent = 0;
        let currentConcurrent = 0;

        (Sandbox.kill as jest.Mock).mockImplementation(async () => {
            currentConcurrent++;
            maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
            await new Promise((r) => setTimeout(r, 10));
            currentConcurrent--;
        });

        const mockLock = { release: jest.fn().mockResolvedValue(undefined) };
        const mockDistributedLockService = {
            acquire: jest.fn().mockResolvedValue(mockLock),
        };

        const reaper = new SandboxLeaseReaperService(
            leaseRepo,
            mockDistributedLockService as any,
            configService,
        );

        await reaper.reapExpiredLeases();

        // Max concurrency never exceeded 5
        expect(maxConcurrent).toBeLessThanOrEqual(5);
        // All 10 leases were processed
        expect(leaseRepo.delete).toHaveBeenCalledTimes(10);
    });

    it('reapExpiredLeases: one item failing to kill does not block the other two, and its own lease is preserved for retry', async () => {
        const leaseRepo = makeMockLeaseRepo();
        const configService = makeMockConfigService('test-e2b-key');

        leaseRepo.findExpired.mockResolvedValue([
            { _id: 'org:repo:1', sandboxId: 'e2b-1', state: 'READY' },
            { _id: 'org:repo:2', sandboxId: 'e2b-2', state: 'READY' },
            { _id: 'org:repo:3', sandboxId: 'e2b-3', state: 'READY' },
        ] as any);

        // Second kill throws a non-"already-gone" error
        (Sandbox.kill as jest.Mock)
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('E2B 500'))
            .mockResolvedValueOnce(undefined);

        const mockLock = { release: jest.fn().mockResolvedValue(undefined) };
        const mockDistributedLockService = {
            acquire: jest.fn().mockResolvedValue(mockLock),
        };

        const reaper = new SandboxLeaseReaperService(
            leaseRepo,
            mockDistributedLockService as any,
            configService,
        );

        await reaper.reapExpiredLeases();

        // The two leases whose kill succeeded are deleted; the one whose
        // kill genuinely failed is left in place (still expired) so the
        // NEXT tick retries the kill instead of permanently orphaning the
        // E2B sandbox with no Mongo trace left to reconcile against.
        expect(leaseRepo.delete).toHaveBeenCalledTimes(2);
        expect(leaseRepo.delete).toHaveBeenCalledWith('org:repo:1');
        expect(leaseRepo.delete).toHaveBeenCalledWith('org:repo:3');
        expect(leaseRepo.delete).not.toHaveBeenCalledWith('org:repo:2');
    });

    it('reapExpiredLeases: skips Sandbox.kill when no API key is configured', async () => {
        const leaseRepo = makeMockLeaseRepo();
        const configService = makeMockConfigService();
        (configService.get as jest.Mock).mockReturnValue(undefined);

        leaseRepo.findExpired.mockResolvedValue([
            { _id: 'org:repo:1', sandboxId: 'e2b-1', state: 'READY' },
        ] as any);

        const mockLock = { release: jest.fn().mockResolvedValue(undefined) };
        const mockDistributedLockService = {
            acquire: jest.fn().mockResolvedValue(mockLock),
        };

        const reaper = new SandboxLeaseReaperService(
            leaseRepo,
            mockDistributedLockService as any,
            configService,
        );

        await reaper.reapExpiredLeases();

        // No kill attempted, but lease was still deleted
        expect(Sandbox.kill).not.toHaveBeenCalled();
        expect(leaseRepo.delete).toHaveBeenCalledWith('org:repo:1');
    });

    it('killIdleSandboxes: processes with bounded concurrency (max 5 in-flight)', async () => {
        const leaseRepo = makeMockLeaseRepo();
        const configService = makeMockConfigService('test-e2b-key');

        // Create 10 idle leases ready to kill
        const leases = Array.from({ length: 10 }, (_, i) => ({
            _id: `org-uuid:repo:${i}`,
            sandboxId: `e2b-idle-${i}`,
            leaseCount: 0,
            state: 'READY',
            killAt: new Date(Date.now() - 1000),
        }));
        leaseRepo.findReadyToKill.mockResolvedValue(leases as any);

        let maxConcurrent = 0;
        let currentConcurrent = 0;

        (Sandbox.kill as jest.Mock).mockImplementation(async () => {
            currentConcurrent++;
            maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
            await new Promise((r) => setTimeout(r, 10));
            currentConcurrent--;
        });

        const mockLock = { release: jest.fn().mockResolvedValue(undefined) };
        const mockDistributedLockService = {
            acquire: jest.fn().mockResolvedValue(mockLock),
        };

        const reaper = new SandboxLeaseReaperService(
            leaseRepo,
            mockDistributedLockService as any,
            configService,
        );

        await reaper.killIdleSandboxes();

        // Max concurrency never exceeded 5
        expect(maxConcurrent).toBeLessThanOrEqual(5);
        // All 10 leases were processed
        expect(leaseRepo.delete).toHaveBeenCalledTimes(10);
    });

    it('killIdleSandboxes: treats E2B "already gone" as successful cleanup', async () => {
        const leaseRepo = makeMockLeaseRepo();
        const configService = makeMockConfigService('test-e2b-key');

        leaseRepo.findReadyToKill.mockResolvedValue([
            {
                _id: 'org-uuid:repo:1',
                sandboxId: 'e2b-gone',
                leaseCount: 0,
                state: 'READY',
                killAt: new Date(Date.now() - 1000),
            } as any,
        ] as any);

        (Sandbox.kill as jest.Mock).mockRejectedValue(
            new Error('sandbox not found'),
        );

        const mockLock = { release: jest.fn().mockResolvedValue(undefined) };
        const mockDistributedLockService = {
            acquire: jest.fn().mockResolvedValue(mockLock),
        };

        const reaper = new SandboxLeaseReaperService(
            leaseRepo,
            mockDistributedLockService as any,
            configService,
        );

        await reaper.killIdleSandboxes();

        // Lease was deleted despite "not found" error
        expect(leaseRepo.delete).toHaveBeenCalledWith('org-uuid:repo:1');
    });

    it('killIdleSandboxes: one item failing to kill does not block the other two, and its own lease is preserved for retry', async () => {
        const leaseRepo = makeMockLeaseRepo();
        const configService = makeMockConfigService('test-e2b-key');

        leaseRepo.findReadyToKill.mockResolvedValue([
            {
                _id: 'org-uuid:repo:1',
                sandboxId: 'e2b-1',
                state: 'READY',
                killAt: new Date(),
            },
            {
                _id: 'org-uuid:repo:2',
                sandboxId: 'e2b-2',
                state: 'READY',
                killAt: new Date(),
            },
            {
                _id: 'org-uuid:repo:3',
                sandboxId: 'e2b-3',
                state: 'READY',
                killAt: new Date(),
            },
        ] as any);

        // Second kill throws a non-"already-gone" error
        (Sandbox.kill as jest.Mock)
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('E2B 500'))
            .mockResolvedValueOnce(undefined);

        const mockLock = { release: jest.fn().mockResolvedValue(undefined) };
        const mockDistributedLockService = {
            acquire: jest.fn().mockResolvedValue(mockLock),
        };

        const reaper = new SandboxLeaseReaperService(
            leaseRepo,
            mockDistributedLockService as any,
            configService,
        );

        await reaper.killIdleSandboxes();

        // The two leases whose kill succeeded are deleted; the one whose
        // kill genuinely failed is left in place (killAt still <= now) so
        // the NEXT 30s tick retries the kill instead of permanently
        // orphaning the E2B sandbox with no lease left to reconcile against.
        expect(leaseRepo.delete).toHaveBeenCalledTimes(2);
        expect(leaseRepo.delete).toHaveBeenCalledWith('org-uuid:repo:1');
        expect(leaseRepo.delete).toHaveBeenCalledWith('org-uuid:repo:3');
        expect(leaseRepo.delete).not.toHaveBeenCalledWith('org-uuid:repo:2');
    });

    it('reaper force-cleans expired local lease with leaked leaseCount', async () => {
        const leaseRepo = makeMockLeaseRepo();
        const configService = makeMockConfigService('test-e2b-key');
        const os = require('os');
        const path = require('path');
        const localSandboxId = path.join(os.tmpdir(), 'kodus-sandbox-stale');

        leaseRepo.findExpired.mockResolvedValue([
            {
                _id: 'org:repo:stale',
                sandboxId: localSandboxId,
                state: 'READY',
            } as any,
        ]);
        leaseRepo.findByPrKey.mockResolvedValue({
            _id: 'org:repo:stale',
            sandboxId: localSandboxId,
            leaseCount: 1,
            state: 'READY',
        } as any);
        leaseRepo.claimCleanup.mockResolvedValue({
            _id: 'org:repo:stale',
            sandboxId: localSandboxId,
            cleanupStatus: 'in_progress',
        } as any);
        leaseRepo.completeCleanup.mockResolvedValue(true);

        const mockLock = { release: jest.fn().mockResolvedValue(undefined) };
        const mockDistributedLockService = {
            acquire: jest.fn().mockResolvedValue(mockLock),
        };

        const reaper = new SandboxLeaseReaperService(
            leaseRepo,
            mockDistributedLockService as any,
            configService,
        );

        await reaper.reapExpiredLeases();

        expect(leaseRepo.findByPrKey).toHaveBeenCalledWith('org:repo:stale');
        expect(leaseRepo.resetStaleCleanup).toHaveBeenCalledTimes(1);
        expect(leaseRepo.resetStaleCleanup).toHaveBeenCalledWith(
            'org:repo:stale',
            expect.any(Date),
        );
        expect(leaseRepo.claimCleanup).toHaveBeenCalledWith(
            'org:repo:stale',
            localSandboxId,
            false,
        );
        expect(leaseRepo.completeCleanup).toHaveBeenCalledWith(
            'org:repo:stale',
            localSandboxId,
        );
    });

    it('idle local cleanup skips when concurrent acquire bumped leaseCount', async () => {
        const leaseRepo = makeMockLeaseRepo();
        const configService = makeMockConfigService('test-e2b-key');
        const os = require('os');
        const path = require('path');
        const localSandboxId = path.join(os.tmpdir(), 'kodus-sandbox-race');

        leaseRepo.findReadyToKill.mockResolvedValue([
            {
                _id: 'org:repo:race',
                sandboxId: localSandboxId,
                state: 'READY',
            } as any,
        ]);
        // Concurrent acquire bumped leaseCount to 1
        leaseRepo.findByPrKey.mockResolvedValue({
            _id: 'org:repo:race',
            sandboxId: localSandboxId,
            leaseCount: 1,
            state: 'READY',
        } as any);

        const mockLock = { release: jest.fn().mockResolvedValue(undefined) };
        const mockDistributedLockService = {
            acquire: jest.fn().mockResolvedValue(mockLock),
        };

        const reaper = new SandboxLeaseReaperService(
            leaseRepo,
            mockDistributedLockService as any,
            configService,
        );

        await reaper.killIdleSandboxes();

        expect(leaseRepo.findByPrKey).toHaveBeenCalledWith('org:repo:race');
        expect(leaseRepo.claimCleanup).not.toHaveBeenCalled();
        expect(leaseRepo.completeCleanup).not.toHaveBeenCalled();
    });
});

// ─── Reconnect-path RemoteCommands (regression: blind reads bug) ──────────────
//
// The joiner/reconnect path (buildSandboxInstance) used to run sed/rg/find with
// relative paths from the sandbox default CWD (/home/user) instead of the repo
// root (/home/user/repo), and swallowed errors with `2>/dev/null || true` with
// no log. Net effect: every reconnected review pass read '' for real files and
// approved PRs blind. These tests pin the corrected behavior.
describe('SandboxLeaseManager reconnect RemoteCommands (blind-read fix)', () => {
    const REPO_DIR = '/home/user/repo';

    function makeFakeE2bSandbox(
        run: (cmd: string, opts?: any) => Promise<any>,
    ): any {
        return {
            sandboxId: 'sbx-reconnect-1',
            commands: { run: jest.fn(run) },
            files: { read: jest.fn(), write: jest.fn() },
        };
    }

    function buildReconnectCommands(fake: any) {
        const manager = makeLeaseManager(
            makeMockLeaseRepo(),
            makeMockSandboxProvider(true),
            makeMockConfigService('test-e2b-key'),
        );
        const instance = (manager as any).buildSandboxInstance(
            fake,
            'org:repo:225',
            'lease-1',
        );
        return { manager, remoteCommands: instance.remoteCommands };
    }

    it('read resolves relative paths against the repo root, not the sandbox CWD', async () => {
        const relPath = 'src/components/Button/Button.tsx';
        // Simulate a real sandbox: the file only exists under REPO_DIR.
        const fake = makeFakeE2bSandbox(async (cmd: string) => {
            if (cmd.includes(`${REPO_DIR}/${relPath}`)) {
                return {
                    stdout: 'export function Button() {}\n',
                    stderr: '',
                    exitCode: 0,
                };
            }
            return { stdout: '', stderr: '', exitCode: 0 }; // wrong CWD → nothing
        });
        const { remoteCommands } = buildReconnectCommands(fake);

        const out = await remoteCommands.read(relPath, 100, 130);

        expect(out).toContain('export function Button');
        expect(fake.commands.run).toHaveBeenCalledWith(
            expect.stringContaining(`${REPO_DIR}/${relPath}`),
            expect.anything(),
        );
    });

    it('grep runs inside the repo dir (cd $REPO_DIR)', async () => {
        const fake = makeFakeE2bSandbox(async (cmd: string) =>
            cmd.startsWith(`cd ${REPO_DIR} &&`)
                ? { stdout: 'src/a.ts:1:hit\n', stderr: '', exitCode: 0 }
                : { stdout: '', stderr: '', exitCode: 1 },
        );
        const { remoteCommands } = buildReconnectCommands(fake);

        const out = await remoteCommands.grep('hit', '.', undefined);

        expect(out).toContain('src/a.ts');
        expect(fake.commands.run).toHaveBeenCalledWith(
            expect.stringMatching(new RegExp(`^cd ${REPO_DIR} &&`)),
            expect.anything(),
        );
    });

    it('listDir cds into the repo root and lists RELATIVE paths', async () => {
        // The reconnect path shares buildE2BRemoteCommands with the creator, so
        // it inherits the shape `grep` already used: `cd <repo> && ... '<rel>'`.
        // This test used to pin the ABSOLUTE form, which is exactly what made
        // RepoLookup.exists — it compares repo-relative paths — answer false
        // for every file that was in fact there (issue #1826).
        const fake = makeFakeE2bSandbox(async (cmd: string) =>
            cmd.startsWith(`cd ${REPO_DIR} &&`) && cmd.includes("'src'")
                ? { stdout: 'src/a.ts\n', stderr: '', exitCode: 0 }
                : { stdout: '', stderr: '', exitCode: 0 },
        );
        const { remoteCommands } = buildReconnectCommands(fake);

        const out = await remoteCommands.listDir('src', 2);

        expect(out).toBe('src/a.ts\n');
        expect(out).not.toContain(REPO_DIR);
    });

    it('read propagates real errors instead of silently returning empty', async () => {
        // Previously `2>/dev/null || true` masked this as empty stdout, exit 0.
        const fake = makeFakeE2bSandbox(async () => ({
            stdout: '',
            stderr: "sed: can't read /home/user/repo/nope.ts: No such file or directory",
            exitCode: 2,
        }));
        const { remoteCommands } = buildReconnectCommands(fake);

        await expect(remoteCommands.read('nope.ts', 1, 10)).rejects.toThrow(
            /No such file/,
        );
    });

    it('read emits a [SANDBOX-READ] warning on an empty result (observability)', async () => {
        const fake = makeFakeE2bSandbox(async () => ({
            stdout: '',
            stderr: '',
            exitCode: 0,
        }));
        const { manager, remoteCommands } = buildReconnectCommands(fake);
        const warnSpy = jest
            .spyOn((manager as any).logger, 'warn')
            .mockImplementation(() => undefined);

        await remoteCommands.read('empty.ts', 1, 10);

        expect(warnSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringContaining('[SANDBOX-READ] Empty result'),
            }),
        );
    });

    it('read rejects absolute paths and ".." traversal (security guard)', async () => {
        const { remoteCommands } = buildReconnectCommands(
            makeFakeE2bSandbox(async () => ({
                stdout: '',
                stderr: '',
                exitCode: 0,
            })),
        );

        await expect(remoteCommands.read('/etc/passwd', 0, 0)).rejects.toThrow(
            /Absolute/,
        );
        await expect(remoteCommands.read('../secrets', 0, 0)).rejects.toThrow(
            /\.\./,
        );
    });

    it('grep rejects absolute paths and ".." traversal (security guard)', async () => {
        const run = jest.fn(async () => ({
            stdout: '',
            stderr: '',
            exitCode: 1,
        }));
        const { remoteCommands } = buildReconnectCommands(
            makeFakeE2bSandbox(run),
        );

        await expect(
            remoteCommands.grep('x', '/etc', undefined),
        ).rejects.toThrow(/Absolute/);
        await expect(
            remoteCommands.grep('x', '../secrets', undefined),
        ).rejects.toThrow(/\.\./);
        // The command must never have run for a rejected path.
        expect(run).not.toHaveBeenCalled();
    });

    it('empty read warning carries structured metadata (path, exitCode, org)', async () => {
        const fake = makeFakeE2bSandbox(async () => ({
            stdout: '',
            stderr: 'boom',
            exitCode: 3,
        }));
        const { manager, remoteCommands } = buildReconnectCommands(fake);
        const warnSpy = jest
            .spyOn((manager as any).logger, 'warn')
            .mockImplementation(() => undefined);

        // prKey passed by buildReconnectCommands is 'org:repo:225'.
        await expect(remoteCommands.read('x.ts', 1, 10)).rejects.toThrow(
            /boom/,
        );
        expect(warnSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    organizationId: 'org',
                    path: 'x.ts',
                    exitCode: 3,
                }),
            }),
        );
    });
});
