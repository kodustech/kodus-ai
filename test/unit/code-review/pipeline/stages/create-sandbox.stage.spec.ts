import { Test, TestingModule } from '@nestjs/testing';
import { CloneParamsResolverService } from '@libs/code-review/pipeline/services/clone-params-resolver.service';
import { CreateSandboxStage } from '@/code-review/pipeline/stages/create-sandbox.stage';
import {
    ISandboxLeaseManager,
    SANDBOX_LEASE_MANAGER_TOKEN,
    AcquireResult,
    SandboxCircuitOpenError,
    SandboxWaitAbortedError,
    SandboxInvalidatedError,
} from '@libs/sandbox/domain/contracts/sandbox-lease-manager.contract';
import { NULL_SANDBOX_INSTANCE } from '@libs/sandbox/infrastructure/providers/null-sandbox.service';
import { CodeManagementService } from '@/platform/infrastructure/adapters/services/codeManagement.service';
import { CodeReviewPipelineContext } from '@/code-review/pipeline/context/code-review-pipeline.context';
import { PlatformType } from '@/core/domain/enums';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
    }),
}));

describe('CreateSandboxStage', () => {
    let stage: CreateSandboxStage;
    let mockLeaseManager: jest.Mocked<ISandboxLeaseManager>;
    let mockCodeManagementService: jest.Mocked<CodeManagementService>;

    let mockCloneParamsResolver: any;

    const makeMockAcquireResult = (): AcquireResult => ({
        sandbox: {
            ...NULL_SANDBOX_INSTANCE,
            type: 'e2b',
            repoDir: '/home/user/repo',
            cleanup: jest.fn().mockResolvedValue(undefined),
            remoteCommands: {
                grep: jest.fn(),
                read: jest.fn(),
                listDir: jest.fn(),
            },
            run: jest.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
            readFile: jest.fn().mockResolvedValue(''),
            writeFile: jest.fn().mockResolvedValue(undefined),
        },
        leaseId: 'test-lease-id',
        sandboxId: 'test-sandbox-id',
        wasCreated: true,
    });

    const createBaseContext = (
        overrides: Partial<CodeReviewPipelineContext> = {},
    ): CodeReviewPipelineContext =>
        ({
            organizationAndTeamData: {
                organizationId: '7e2e97b8-aefa-422e-92d4-30b378c0332e',
                teamId: 'team-456',
            } as any,
            repository: {
                id: 'repo-1',
                name: 'test-repo',
                fullName: 'org/test-repo',
                defaultBranch: 'main',
            } as any,
            branch: 'feature-branch',
            pullRequest: {
                number: 42,
                title: 'Test PR',
                base: { repo: { fullName: 'org/repo' }, ref: 'main' },
                repository: {} as any,
                isDraft: false,
                stats: {
                    total_additions: 10,
                    total_deletions: 5,
                    total_files: 2,
                    total_lines_changed: 15,
                },
            },
            teamAutomationId: 'team-auto-1',
            origin: 'github',
            action: 'opened',
            platformType: PlatformType.GITHUB,
            preparedFileContexts: [],
            validSuggestions: [],
            discardedSuggestions: [],
            correlationId: 'test-correlation-id',
            ...overrides,
        }) as CodeReviewPipelineContext;

    beforeEach(async () => {
        mockLeaseManager = {
            acquire: jest.fn().mockResolvedValue(makeMockAcquireResult()),
            release: jest.fn().mockResolvedValue(undefined),
            invalidate: jest.fn().mockResolvedValue(undefined),
            retireSingleUseCheckout: jest.fn().mockResolvedValue(undefined),
        };

        mockCodeManagementService = {
            getCloneParams: jest.fn().mockResolvedValue({
                url: 'https://github.com/org/test-repo.git',
                auth: { token: 'ghp_test_token' },
            }),
        } as any;

        mockCloneParamsResolver = {
            resolve: jest.fn().mockResolvedValue({
                url: 'https://github.com/org/test-repo.git',
                authToken: 'ghp_test_token',
                branch: 'feature-branch',
                prNumber: 42,
                platform: PlatformType.GITHUB,
            }),
        };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                CreateSandboxStage,
                {
                    provide: SANDBOX_LEASE_MANAGER_TOKEN,
                    useValue: mockLeaseManager,
                },
                {
                    provide: CodeManagementService,
                    useValue: mockCodeManagementService,
                },
                {
                    provide: CloneParamsResolverService,
                    useValue: mockCloneParamsResolver,
                },
            ],
        }).compile();

        stage = module.get<CreateSandboxStage>(CreateSandboxStage);
    });

    describe('guard conditions', () => {
        it('should skip if sandbox already exists in context', async () => {
            const context = createBaseContext({
                changedFiles: [{ filename: 'test.ts' } as any],
                sandboxHandle: {
                    type: 'e2b' as const,
                    sandboxId: 'mock-sandbox-id',
                    remoteCommands: {
                        grep: jest.fn(),
                        read: jest.fn(),
                        listDir: jest.fn(),
                    },
                    cleanup: jest.fn(),
                    repoDir: '/home/user/repo',
                    run: jest.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
                    readFile: jest.fn().mockResolvedValue(''),
                    writeFile: jest.fn().mockResolvedValue(undefined),
                },
            });

            const result = await (stage as any).executeStage(context);

            expect(mockLeaseManager.acquire).not.toHaveBeenCalled();
            expect(result.sandboxHandle).toBeDefined();
        });

        it('should proceed and acquire lease even when sandbox provider type is null', async () => {
            // With the lease manager, availability is no longer a guard in the stage.
            // The manager returns a null sandbox when E2B is not configured.
            const nullAcquireResult: AcquireResult = {
                sandbox: { ...NULL_SANDBOX_INSTANCE, cleanup: jest.fn().mockResolvedValue(undefined) },
                leaseId: 'null-lease-id',
                sandboxId: '',
                wasCreated: true,
            };
            mockLeaseManager.acquire.mockResolvedValue(nullAcquireResult);

            const context = createBaseContext({
                changedFiles: [{ filename: 'test.ts' } as any],
            });

            const result = await (stage as any).executeStage(context);

            expect(mockLeaseManager.acquire).toHaveBeenCalledWith(
                '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo-1:42',
                'review',
                undefined,
                expect.objectContaining({
                    cloneUrl: 'https://github.com/org/test-repo.git',
                    platform: 'GITHUB',
                    branch: 'feature-branch',
                    prNumber: 42,
                    sandboxMetadata: { stage: 'review' },
                }),
                { signal: undefined },
            );
            // Null sandbox is stored in context — review runs in self-contained mode
            expect(result.sandboxHandle).toBeDefined();
            expect(result.sandboxHandle.type).toBe('null');
        });
    });

    describe('sandbox creation', () => {
        it('should acquire lease and store sandbox in context', async () => {
            const context = createBaseContext({
                changedFiles: [{ filename: 'test.ts' } as any],
            });

            const result = await (stage as any).executeStage(context);

            expect(mockLeaseManager.acquire).toHaveBeenCalledWith(
                '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo-1:42',
                'review',
                undefined,
                expect.objectContaining({
                    cloneUrl: 'https://github.com/org/test-repo.git',
                    platform: 'GITHUB',
                    branch: 'feature-branch',
                    prNumber: 42,
                    sandboxMetadata: { stage: 'review' },
                }),
                { signal: undefined },
            );

            expect(result.sandboxHandle).toBeDefined();
            expect(result.sandboxHandle.remoteCommands).toBeDefined();
            expect(result.getFreshCloneParams).toBeDefined();

            const freshParams = await result.getFreshCloneParams!();
            expect(freshParams.cloneUrl).toBe(
                'https://github.com/org/test-repo.git',
            );
        });

        it('cleanup closure calls leaseManager.release with correct leaseId', async () => {
            const context = createBaseContext({
                changedFiles: [{ filename: 'test.ts' } as any],
            });

            const result = await (stage as any).executeStage(context);

            expect(result.sandboxHandle).toBeDefined();
            // Invoke cleanup — should call release, not kill
            await result.sandboxHandle.cleanup();
            // Review flow shrinks the idle window to 30s (REVIEW_IDLE_TIMEOUT_MS)
            // so the sandbox pauses fast when no @kody arrives.
            expect(mockLeaseManager.release).toHaveBeenCalledWith(
                'test-lease-id',
                { idleMs: 30_000 },
            );
        });

        // AgentReviewStage releases after its last read (#2628) and the
        // observer calls cleanup again at pipeline end.
        it('releases the lease once when cleanup runs twice', async () => {
            const result = await (stage as any).executeStage(
                createBaseContext({
                    changedFiles: [{ filename: 'test.ts' } as any],
                }),
            );

            await result.sandboxHandle.cleanup();
            await result.sandboxHandle.cleanup();

            expect(mockLeaseManager.release).toHaveBeenCalledTimes(1);
        });

        it('releases the lease once when two cleanups overlap', async () => {
            let finish!: () => void;
            mockLeaseManager.release.mockReturnValueOnce(
                new Promise<void>((resolve) => (finish = resolve)),
            );
            const result = await (stage as any).executeStage(
                createBaseContext({
                    changedFiles: [{ filename: 'test.ts' } as any],
                }),
            );

            const first = result.sandboxHandle.cleanup();
            const second = result.sandboxHandle.cleanup();
            finish();
            await Promise.all([first, second]);

            expect(mockLeaseManager.release).toHaveBeenCalledTimes(1);
        });

        it('an overlapping cleanup sees the in-flight release fail', async () => {
            let fail!: (error: Error) => void;
            mockLeaseManager.release.mockReturnValueOnce(
                new Promise<void>((_, reject) => (fail = reject)),
            );
            const result = await (stage as any).executeStage(
                createBaseContext({
                    changedFiles: [{ filename: 'test.ts' } as any],
                }),
            );

            const first = result.sandboxHandle.cleanup();
            const second = result.sandboxHandle.cleanup();
            fail(new Error('mongo down'));

            await expect(first).rejects.toThrow('mongo down');
            await expect(second).rejects.toThrow('mongo down');
            expect(mockLeaseManager.release).toHaveBeenCalledTimes(1);
        });

        // release() is not idempotent: a retry after a write that applied
        // could take a co-holder's lease count
        it('does not retry a failed release at the next cleanup', async () => {
            mockLeaseManager.release.mockRejectedValueOnce(
                new Error('mongo down'),
            );
            const result = await (stage as any).executeStage(
                createBaseContext({
                    changedFiles: [{ filename: 'test.ts' } as any],
                }),
            );

            await expect(result.sandboxHandle.cleanup()).rejects.toThrow(
                'mongo down',
            );
            await expect(result.sandboxHandle.cleanup()).rejects.toThrow(
                'mongo down',
            );

            expect(mockLeaseManager.release).toHaveBeenCalledTimes(1);
        });

        it('logs an invalidation as a supersede (warn, not error) and continues', async () => {
            // A PR closed / force-pushed mid-acquire surfaces as
            // SandboxInvalidatedError — a supersede, not a failure. The stage
            // must log it at warn (so it doesn't pollute error rates/alerts)
            // and still continue self-contained.
            mockLeaseManager.acquire.mockRejectedValue(
                new SandboxInvalidatedError(
                    '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:5',
                    true,
                ),
            );

            const context = createBaseContext({
                changedFiles: [{ filename: 'test.ts' } as any],
            });

            const result = await (stage as any).executeStage(context);
            const logger = (stage as any).logger;

            expect(result.sandboxHandle).toBeUndefined();
            expect(logger.warn).toHaveBeenCalled();
            expect(logger.error).not.toHaveBeenCalled();
            // The review is moot, so it is not reported as one that lost its
            // checkout (#2066).
            expect(result.sandboxSuperseded).toBe(true);
        });

        it('continues without a sandbox on an open circuit, as a warn and not an error', async () => {
            mockLeaseManager.acquire.mockRejectedValue(
                new SandboxCircuitOpenError(
                    '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo:5',
                    30_000,
                ),
            );
            const context = createBaseContext({
                changedFiles: [{ filename: 'test.ts' } as any],
            });

            const result = await (stage as any).executeStage(context);
            const logger = (stage as any).logger;

            expect(result.sandboxHandle).toBeUndefined();
            expect(result.sandboxSuperseded).toBeUndefined();
            expect(logger.error).not.toHaveBeenCalled();
            expect(logger.warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: expect.stringContaining(
                        'Sandbox creation circuit open',
                    ),
                    metadata: expect.objectContaining({ prNumber: 42 }),
                }),
            );
        });

        it('logs an open circuit for a CLI review, which has no pull request', async () => {
            mockLeaseManager.acquire.mockRejectedValue(
                new SandboxCircuitOpenError('org:repo-1:cli:feat', 30_000),
            );
            const context = createBaseContext({
                origin: 'cli',
                pullRequest: undefined,
                changedFiles: [{ filename: 'test.ts' } as any],
            } as any);
            (context as any).gitContext = {
                branch: 'feat',
                remote: 'https://github.com/org/test-repo.git',
            };

            const result = await (stage as any).executeStage(context);
            const logger = (stage as any).logger;

            expect(result).toBe(context);
            expect(logger.error).not.toHaveBeenCalled();
            expect(logger.warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: expect.stringContaining(
                        'circuit open for branch feat',
                    ),
                    metadata: expect.objectContaining({ prNumber: undefined }),
                }),
            );
        });

        it('marks the run partial when the job aborts while waiting for a sandbox', async () => {
            mockLeaseManager.acquire.mockRejectedValue(
                new SandboxWaitAbortedError(
                    '7e2e97b8-aefa-422e-92d4-30b378c0332e:repo-1:42',
                    90_000,
                    'a sandbox slot on this worker',
                ),
            );
            const context = createBaseContext({
                changedFiles: [{ filename: 'test.ts' } as any],
            });

            const result = await (stage as any).executeStage(context);

            expect(result.sandboxHandle).toBeUndefined();
            expect(result.errors).toEqual([
                expect.objectContaining({
                    severity: 'partial',
                    error: expect.any(SandboxWaitAbortedError),
                    metadata: { waitedMs: 90_000, prNumber: 42 },
                }),
            ]);
            expect((stage as any).logger.error).not.toHaveBeenCalled();
        });

        it("passes the job's signal so a timed-out job leaves the capacity line", async () => {
            const job = new AbortController();
            const context = createBaseContext({
                changedFiles: [{ filename: 'test.ts' } as any],
            });
            (context as any).parentSignal = job.signal;

            await (stage as any).executeStage(context);

            expect(mockLeaseManager.acquire.mock.calls[0][4]).toEqual({
                signal: job.signal,
            });
        });

        it('does not retry acquire itself — retry+backoff lives inside the lease manager', async () => {
            // The stage used to retry once on failure; that responsibility moved
            // to SandboxLeaseManager.createWithRetry (3 attempts, 60s/120s backoff).
            // The stage now makes a single acquire() call and falls back to a
            // null context if it throws.
            mockLeaseManager.acquire.mockRejectedValue(
                new Error('Network timeout'),
            );

            const context = createBaseContext({
                changedFiles: [{ filename: 'test.ts' } as any],
            });

            const result = await (stage as any).executeStage(context);

            expect(mockLeaseManager.acquire).toHaveBeenCalledTimes(1);
            expect(result.sandboxHandle).toBeUndefined();
            expect(result.sandboxSuperseded).toBeUndefined();
        });
    });
});
