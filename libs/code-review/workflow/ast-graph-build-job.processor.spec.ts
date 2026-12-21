import { ErrorClassification } from '@libs/core/workflow/domain/enums/error-classification.enum';
import { RecordedJobFailure } from '@libs/core/workflow/domain/errors/recorded-job-failure.error';
import { StaleGraphJobError } from '@libs/code-review/domain/graph-job-attempt';
import { GraphJobSandbox } from './graph-job-sandbox';
import { ShallowGitCheckouts } from '../../../test/fixtures/shallow-git-checkout';
jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
    }),
}));

import { AstGraphBuildJobProcessor } from './ast-graph-build-job.processor';
import { AstGraphStatus } from '@libs/code-review/infrastructure/adapters/repositories/schemas/repository.model';
import { KODUS_GRAPH_VERSION } from '@libs/code-review/infrastructure/adapters/services/graph/kodus-graph-cli';
import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';

// This session found the production bug this pins: a worker crash between
// createSandboxWithRepo() and the finally-block cleanup left an untracked
// E2B sandbox that no lease/reaper cron could ever find (no Mongo doc
// referenced it at all). The fix routes creation through the lease manager
// with a job-unique prKey, so a crash mid-build still leaves a lease doc the
// existing 30min TTL + 5min reaper cron cleans up on its own.
describe('AstGraphBuildJobProcessor — sandbox creation via lease manager', () => {
    let processor: AstGraphBuildJobProcessor;

    const jobRepository = {
        findOne: jest.fn(),
        update: jest.fn().mockResolvedValue(undefined),
    };

    const sandbox = {
        repoDir: '/home/user/repo',
        sandboxId: 'sbx-1',
        type: 'e2b',
        cleanup: jest.fn().mockResolvedValue(undefined),
        run: jest
            .fn()
            .mockResolvedValue({ stdout: 'abc123\n', stderr: '', exitCode: 0 }),
    };

    const leaseManager = {
        acquire: jest.fn().mockResolvedValue({
            sandbox,
            leaseId: 'lease-1',
            sandboxId: 'sbx-1',
            wasCreated: true,
        }),
        release: jest.fn(),
        invalidate: jest.fn(),
        retireSingleUseCheckout: jest.fn(),
    };

    const codeManagementService = {
        getCloneParams: jest.fn().mockResolvedValue({
            url: 'https://x/r.git',
            auth: { token: 'tok', username: 'x-access-token' },
        }),
    };

    const graphIndexer = {
        failBuildForAttempt: jest.fn(),
        fullBuild: jest.fn().mockResolvedValue(undefined),
    };

    const repositoryService = {
        findById: jest.fn().mockResolvedValue({
            externalId: 'ext-1',
            defaultBranch: 'main',
            fullName: 'org/repo',
        }),
        updateGraphStatus: jest.fn().mockResolvedValue(undefined),
        clearMergeDeferredDuringBuild: jest.fn().mockResolvedValue(undefined),
    };
    const jobQueue = { enqueue: jest.fn() };

    const job = {
        id: 'job-1',
        correlationId: 'corr-1',
        status: JobStatus.PENDING,
        payload: {
            repositoryId: 'repo-1',
            cloneUrl: 'https://x/r.git',
            defaultBranch: 'main',
            fullName: 'org/repo',
            platform: 'GITHUB',
            organizationAndTeamData: {
                organizationId: 'org-uuid',
                teamId: 'team-1',
            },
        },
    };

    beforeEach(() => {
        jest.clearAllMocks();
        jobRepository.findOne.mockResolvedValue(job);
        jobRepository.update.mockResolvedValue(undefined);
        sandbox.cleanup.mockResolvedValue(undefined);
        sandbox.run.mockResolvedValue({
            stdout: 'abc123\n',
            stderr: '',
            exitCode: 0,
        });
        leaseManager.acquire.mockResolvedValue({
            sandbox,
            leaseId: 'lease-1',
            sandboxId: 'sbx-1',
            wasCreated: true,
        });
        codeManagementService.getCloneParams.mockResolvedValue({
            url: 'https://x/r.git',
            auth: { token: 'tok', username: 'x-access-token' },
        });
        graphIndexer.fullBuild.mockResolvedValue(undefined);
        repositoryService.findById.mockResolvedValue({
            externalId: 'ext-1',
            defaultBranch: 'main',
            fullName: 'org/repo',
        });

        processor = new AstGraphBuildJobProcessor(
            jobRepository as any,
            leaseManager as any,
            codeManagementService as any,
            graphIndexer as any,
            repositoryService as any,
            new GraphJobSandbox(),
            jobQueue as any,
        );
    });

    it('queues the catch-up for a deferred merge before completing the job', async () => {
        graphIndexer.fullBuild.mockResolvedValueOnce('unknown:1');
        const completed = () =>
            jobRepository.update.mock.calls.some(
                ([, data]) => data?.status === JobStatus.COMPLETED,
            );
        jobQueue.enqueue.mockImplementationOnce(async () => {
            expect(completed()).toBe(false);
            return 'catch-up';
        });

        await processor.process('job-1');

        expect(jobQueue.enqueue).toHaveBeenCalledTimes(1);
        expect(jobQueue.enqueue.mock.calls[0][0]).toEqual({
            workflowType: 'AST_GRAPH_INCREMENTAL',
            handlerType: 'SIMPLE_FUNCTION',
            correlationId: 'repo-1',
            payload: {
                repositoryId: 'repo-1',
                changedFiles: [],
                newSha: undefined,
                cloneUrl: '',
                defaultBranch: 'main',
                fullName: 'org/repo',
                platform: 'GITHUB',
                organizationAndTeamData: {
                    organizationId: 'org-uuid',
                    teamId: 'team-1',
                },
            },
            status: JobStatus.PENDING,
            priority: 0,
            retryCount: 0,
            maxRetries: 3,
        });
        expect(
            repositoryService.clearMergeDeferredDuringBuild,
        ).toHaveBeenCalledWith('repo-1', 'unknown:1');
        expect(completed()).toBe(true);
    });

    describe('a rebuild queued for the parser version', () => {
        const merge = 'a'.repeat(40);
        const queued = (payload: Record<string, unknown>) =>
            jobRepository.findOne.mockResolvedValue({
                ...job,
                payload: { ...job.payload, ...payload },
            });
        const stored = (repo: Record<string, unknown>) =>
            repositoryService.findById.mockResolvedValue({
                externalId: 'ext-1',
                defaultBranch: 'main',
                fullName: 'org/repo',
                ...repo,
            });
        const completed = () =>
            jobRepository.update.mock.calls.find(
                ([, data]) => data?.status === JobStatus.COMPLETED,
            );

        it('runs an incremental instead once an earlier rebuild moved the graph to this version', async () => {
            queued({ reason: 'parser-version', newSha: merge });
            stored({
                astGraphStatus: AstGraphStatus.READY,
                astGraphParserVersion: KODUS_GRAPH_VERSION,
            });

            await processor.process('job-1');

            expect(codeManagementService.getCloneParams).not.toHaveBeenCalled();
            expect(leaseManager.acquire).not.toHaveBeenCalled();
            expect(graphIndexer.fullBuild).not.toHaveBeenCalled();
            expect(jobQueue.enqueue).toHaveBeenCalledTimes(1);
            expect(jobQueue.enqueue.mock.calls[0][0]).toMatchObject({
                workflowType: 'AST_GRAPH_INCREMENTAL',
                correlationId: 'repo-1',
                payload: {
                    repositoryId: 'repo-1',
                    changedFiles: [],
                    newSha: merge,
                },
            });
            expect(completed()?.[1].result).toEqual({
                repositoryId: 'repo-1',
                skipped: 'graph already built by this parser version',
            });
        });

        it.each([
            [
                'the stored graph is still on another version',
                { reason: 'parser-version' },
                {
                    astGraphStatus: AstGraphStatus.READY,
                    astGraphParserVersion: '0.3.0',
                },
            ],
            [
                'another build is publishing the graph',
                { reason: 'parser-version' },
                {
                    astGraphStatus: AstGraphStatus.BUILDING,
                    astGraphParserVersion: KODUS_GRAPH_VERSION,
                },
            ],
            [
                'the rebuild was queued for something else',
                {},
                {
                    astGraphStatus: AstGraphStatus.READY,
                    astGraphParserVersion: KODUS_GRAPH_VERSION,
                },
            ],
        ])('builds in full when %s', async (_case, payload, repo) => {
            queued(payload);
            stored(repo);

            await processor.process('job-1');

            expect(graphIndexer.fullBuild).toHaveBeenCalledTimes(1);
            expect(jobQueue.enqueue).not.toHaveBeenCalled();
        });
    });

    it('acquires the sandbox through the lease manager with a job-unique prKey', async () => {
        await processor.process('job-1');

        expect(leaseManager.acquire).toHaveBeenCalledTimes(1);
        const [prKey, consumer, ttl, cloneParams] =
            leaseManager.acquire.mock.calls[0];

        expect(prKey).toBe('org-uuid:repo-1:graph:job-1');
        expect(consumer).toBe('graph-build');
        // Explicit, well past the lease manager's own 30-min default: a
        // full-repo AST build can legitimately run long, and the reaper
        // kills any lease past its expiresAt regardless of leaseCount, so
        // the default would kill an actively building sandbox mid-index.
        expect(ttl).toBe(2 * 60 * 60 * 1000);
        expect(cloneParams).toMatchObject({
            cloneUrl: 'https://x/r.git',
            authToken: 'tok',
            authUsername: 'x-access-token',
            branch: 'main',
            sandboxMetadata: { stage: 'graph-build' },
        });
    });

    it('cleans up the leased sandbox on completion', async () => {
        await processor.process('job-1');

        // Single-use graph sandbox: the final release stops compute now,
        // instead of leaving it warm for the 5-minute default (#2626).
        expect(leaseManager.release).toHaveBeenCalledWith('lease-1', {
            idleMs: 0,
        });
        expect(sandbox.cleanup).not.toHaveBeenCalled();
    });

    it('still cleans up the leased sandbox when the build fails after acquire', async () => {
        graphIndexer.fullBuild.mockRejectedValue(new Error('boom'));

        await processor.process('job-1');

        // Single-use graph sandbox: the final release stops compute now,
        // instead of leaving it warm for the 5-minute default (#2626).
        expect(leaseManager.release).toHaveBeenCalledWith('lease-1', {
            idleMs: 0,
        });
        expect(sandbox.cleanup).not.toHaveBeenCalled();
    });

    it.each([
        [
            'invalid parser output quoting 503 timeout ECONNRESET',
            ErrorClassification.PERMANENT,
            'Repository graph build failed',
        ],
        [
            'ECONNRESET',
            ErrorClassification.RETRYABLE,
            'Repository graph build failed temporarily',
        ],
    ])(
        'keeps provider details out of the stored and rethrown %s error',
        async (reason, classification, message) => {
            graphIndexer.fullBuild.mockRejectedValueOnce(
                Object.assign(
                    new Error(`${reason}: private-provider-query`),
                    reason === 'ECONNRESET'
                        ? { cause: { code: 'ECONNRESET' } }
                        : {},
                ),
            );
            const result = processor.process('job-1');
            if (classification === ErrorClassification.RETRYABLE) {
                await expect(result).rejects.toBeInstanceOf(RecordedJobFailure);
                await expect(result).rejects.toMatchObject({ message });
            } else {
                await result;
            }
            const attemptId =
                jobRepository.update.mock.calls[0][1].metadata.attemptId;
            expect(jobRepository.update).toHaveBeenLastCalledWith(
                'job-1',
                {
                    status: JobStatus.FAILED,
                    errorClassification: classification,
                    lastError: message,
                    completedAt: expect.any(Date),
                    currentStage: 'FAILED',
                    metadata: {
                        attemptId,
                        sandboxId: 'sbx-1',
                        stage: 'FAILED',
                    },
                },
                [JobStatus.PROCESSING, JobStatus.FAILED],
                attemptId,
            );
        },
    );

    it('replaces a stale joined checkout within the same delivery', async () => {
        leaseManager.acquire.mockResolvedValueOnce({
            sandbox,
            leaseId: 'reused',
            sandboxId: 'existing',
            wasCreated: false,
        });
        await processor.process('job-1');
        expect(leaseManager.retireSingleUseCheckout).toHaveBeenCalledWith(
            'org-uuid:repo-1:graph:job-1',
            'existing',
        );
        expect(leaseManager.release.mock.calls.map(([id]) => id)).toEqual([
            'reused',
            'lease-1',
        ]);
        expect(graphIndexer.fullBuild).toHaveBeenCalledTimes(1);
    });

    it('bounds stale checkout replacements per delivery', async () => {
        const joined = {
            sandbox,
            leaseId: 'reused',
            sandboxId: 'existing',
            wasCreated: false,
        };
        leaseManager.acquire
            .mockResolvedValueOnce(joined)
            .mockResolvedValueOnce(joined);
        await expect(processor.process('job-1')).rejects.toBeInstanceOf(
            RecordedJobFailure,
        );
        expect(leaseManager.acquire).toHaveBeenCalledTimes(2);
        expect(graphIndexer.fullBuild).not.toHaveBeenCalled();
    });

    // The build runs clone + many /contents reads + indexing, any of which
    // can stall on a retry-after; without the race the worker slot stayed
    // held past the router timeout.
    describe('AbortSignal', () => {
        it('keeps FAILED when indexing returns after cancellation', async () => {
            let finishIndexing: () => void;
            const indexing = new Promise<void>((started) => {
                graphIndexer.fullBuild.mockImplementationOnce(
                    () =>
                        new Promise<void>((finish) => {
                            finishIndexing = finish;
                            started();
                        }),
                );
            });
            const controller = new AbortController();
            const job = processor.process('job-1', controller.signal);
            await indexing;
            controller.abort();
            await job;
            finishIndexing();
            await new Promise<void>((resolve) => setImmediate(resolve));

            const statuses = jobRepository.update.mock.calls.map(
                ([, update]) => update.status,
            );
            expect(statuses.at(-1)).toBe(JobStatus.FAILED);
            expect(statuses).not.toContain(JobStatus.COMPLETED);
            expect(graphIndexer.fullBuild).toHaveBeenCalledWith(
                expect.objectContaining({ signal: controller.signal }),
            );
            expect(leaseManager.release).toHaveBeenCalledTimes(1);
        });

        it('fails promptly if cancellation arrives during the completion write', async () => {
            let finishCompletion: () => void;
            let persisted = JobStatus.PENDING;
            const writing = new Promise<void>((started) => {
                jobRepository.update.mockImplementation(
                    async (_id, patch, expected) => {
                        if (patch.status === JobStatus.COMPLETED) {
                            await new Promise<void>((finish) => {
                                finishCompletion = finish;
                                started();
                            });
                        }
                        if (
                            patch.status &&
                            (!expected || [expected].flat().includes(persisted))
                        )
                            persisted = patch.status;
                    },
                );
            });
            const controller = new AbortController();
            const job = processor.process('job-1', controller.signal);
            await writing;
            controller.abort();
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(persisted).toBe(JobStatus.FAILED);
            finishCompletion();
            await job;
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(persisted).toBe(JobStatus.FAILED);
        });

        it('leaves a replacement attempt running when the graph write loses ownership', async () => {
            graphIndexer.fullBuild.mockRejectedValueOnce(
                new StaleGraphJobError('job-1'),
            );
            await processor.process('job-1');
            expect(
                jobRepository.update.mock.calls.map(
                    ([, patch]) => patch.status,
                ),
            ).not.toContain(JobStatus.FAILED);
            expect(graphIndexer.failBuildForAttempt).not.toHaveBeenCalled();
            expect(leaseManager.release).toHaveBeenCalledTimes(1);
        });

        it('only lets a processing job write its completion', async () => {
            await processor.process('job-1');
            expect(jobRepository.update).toHaveBeenCalledWith(
                'job-1',
                expect.objectContaining({ status: JobStatus.COMPLETED }),
                JobStatus.PROCESSING,
                expect.any(String),
            );
        });

        it('unblocks when the signal fires mid-work', async () => {
            repositoryService.findById.mockImplementation(
                () => new Promise(() => {}),
            );
            const controller = new AbortController();
            const work = processor.process('job-1', controller.signal);

            await new Promise((r) => setTimeout(r, 20));
            expect(repositoryService.findById).toHaveBeenCalledTimes(1);

            controller.abort();

            await expect(work).resolves.toBeUndefined();
        });

        it('does not start when the signal is already aborted', async () => {
            const controller = new AbortController();
            controller.abort();

            await expect(
                processor.process('job-1', controller.signal),
            ).rejects.toThrow(/aborted before start/);
            expect(repositoryService.findById).not.toHaveBeenCalled();
        });
    });

    // QA #2626: on E2B a merge missing from the build's checkout failed the
    // job PERMANENT, with no catch-up and the deferred marker left set.
    describe('deferred merge on a real shallow checkout', () => {
        let git: ShallowGitCheckouts;
        const e2bSandbox = (repoDir: string) => ({
            ...sandbox,
            repoDir,
            run: git.e2bRun(),
        });

        beforeEach(() => {
            git = new ShallowGitCheckouts();
            git.commit('a');
            git.commit('b');
        });

        afterEach(() => git.remove());

        it('queues the catch-up and completes when the merge landed after the clone', async () => {
            const built = e2bSandbox(git.clone(1));
            const merge = git.commit('merged');
            leaseManager.acquire.mockResolvedValueOnce({
                sandbox: built,
                leaseId: 'lease-1',
                sandboxId: 'sbx-1',
                wasCreated: true,
            });
            graphIndexer.fullBuild.mockResolvedValueOnce(merge);

            await processor.process('job-1');

            expect(jobQueue.enqueue).toHaveBeenCalledTimes(1);
            expect(jobQueue.enqueue.mock.calls[0][0].payload.newSha).toBe(
                merge,
            );
            expect(
                repositoryService.clearMergeDeferredDuringBuild,
            ).toHaveBeenCalledWith('repo-1', merge);
            expect(
                jobRepository.update.mock.calls.some(
                    ([, data]) => data?.status === JobStatus.COMPLETED,
                ),
            ).toBe(true);
        });

        it('queues the catch-up for a merge in the checkout that the build does not contain', async () => {
            const repo = git.clone(1);
            const head = git.git(repo, 'rev-parse', 'HEAD');
            const merge = git.commit('beside');
            git.git(repo, 'fetch', '-q', '--depth=1', `file://${git.remote}`);

            await processor.enqueueCatchUp(
                job.payload,
                e2bSandbox(repo) as any,
                head,
                merge,
            );

            expect(jobQueue.enqueue).toHaveBeenCalledTimes(1);
        });

        it('skips the catch-up when the build contains the merge', async () => {
            const repo = git.clone(2);
            const head = git.git(repo, 'rev-parse', 'HEAD');
            const merge = git.git(repo, 'rev-parse', 'HEAD~1');

            await processor.enqueueCatchUp(
                job.payload,
                e2bSandbox(repo) as any,
                head,
                merge,
            );

            expect(jobQueue.enqueue).not.toHaveBeenCalled();
            expect(
                repositoryService.clearMergeDeferredDuringBuild,
            ).toHaveBeenCalledWith('repo-1', merge);
        });
    });
});
