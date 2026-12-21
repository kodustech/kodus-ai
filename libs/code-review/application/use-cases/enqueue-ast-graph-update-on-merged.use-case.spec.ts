import { AstGraphStatus } from '@libs/code-review/infrastructure/adapters/repositories/schemas/repository.model';
import { KODUS_GRAPH_VERSION } from '@libs/code-review/infrastructure/adapters/services/graph/kodus-graph-cli';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { HandlerType } from '@libs/core/workflow/domain/enums/handler-type.enum';
import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { WorkflowType } from '@libs/core/workflow/domain/enums/workflow-type.enum';

import { EnqueueAstGraphUpdateOnMergedUseCase } from './enqueue-ast-graph-update-on-merged.use-case';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

describe('EnqueueAstGraphUpdateOnMergedUseCase', () => {
    const repo = {
        uuid: 'repo-1',
        defaultBranch: 'main',
        fullName: 'org/repo',
        platform: PlatformType.GITHUB,
        astGraphStatus: AstGraphStatus.READY,
        astGraphParserVersion: KODUS_GRAPH_VERSION as string | null,
    };
    const input = {
        prNumber: 7,
        repoExternalId: 'ext-1',
        repoName: 'repo',
        platform: PlatformType.GITHUB,
        baseBranch: 'main',
        newSha: 'a'.repeat(40),
        organizationAndTeamData: { organizationId: 'org', teamId: 'team' },
    };

    function useCase(
        pending: unknown[],
        stored = repo,
        files = [{ filename: 'src/a.ts' }],
    ) {
        const enqueue = jest.fn().mockResolvedValue('job-new');
        const findMany = jest.fn().mockResolvedValue({ data: pending });
        const subject = new EnqueueAstGraphUpdateOnMergedUseCase(
            { findByExternalId: jest.fn().mockResolvedValue(stored) } as never,
            { enqueue } as never,
            {
                getFilesByPullRequestId: jest.fn().mockResolvedValue(files),
            } as never,
            { findMany } as never,
        );
        return { subject, enqueue, findMany };
    }

    it('does not queue a second incremental while one has not started', async () => {
        const { subject, enqueue, findMany } = useCase([
            { id: 'job-queued', createdAt: new Date() },
        ]);

        const result = await subject.execute(input);

        expect(result.enqueued).toBe(false);
        expect(enqueue).not.toHaveBeenCalled();
        expect(findMany).toHaveBeenCalledWith({
            status: JobStatus.PENDING,
            workflowType: WorkflowType.AST_GRAPH_INCREMENTAL,
            correlationId: 'repo-1',
            limit: 1,
        });
    });

    it('queues an incremental when the waiting one was lost long ago', async () => {
        const { subject, enqueue } = useCase([
            { id: 'job-lost', createdAt: new Date(Date.now() - 3 * 3600_000) },
        ]);

        const result = await subject.execute(input);

        expect(result).toEqual({
            enqueued: true,
            jobType: 'incremental',
            jobId: 'job-new',
            filesCount: 1,
        });
        expect(enqueue).toHaveBeenCalledTimes(1);
    });

    it('queues an incremental when none is waiting', async () => {
        const { subject, enqueue } = useCase([]);

        const result = await subject.execute(input);

        expect(result).toEqual({
            enqueued: true,
            jobType: 'incremental',
            jobId: 'job-new',
            filesCount: 1,
        });
        expect(enqueue).toHaveBeenCalledWith({
            correlationId: 'repo-1',
            workflowType: WorkflowType.AST_GRAPH_INCREMENTAL,
            handlerType: HandlerType.SIMPLE_FUNCTION,
            payload: {
                repositoryId: 'repo-1',
                changedFiles: ['src/a.ts'],
                newSha: input.newSha,
                cloneUrl: '',
                defaultBranch: 'main',
                fullName: 'org/repo',
                platform: PlatformType.GITHUB,
                organizationAndTeamData: input.organizationAndTeamData,
            },
            status: JobStatus.PENDING,
            priority: 0,
            retryCount: 0,
            maxRetries: 3,
        });
    });
    it.each([
        ['recorded no parser version', null],
        ['was built by another parser version', '0.3.0'],
    ])(
        'rebuilds the whole graph when it %s',
        async (_case, astGraphParserVersion) => {
            const { subject, enqueue, findMany } = useCase([], {
                ...repo,
                astGraphParserVersion,
            });

            const result = await subject.execute(input);

            expect(result).toEqual({
                enqueued: true,
                jobType: 'full-rebuild',
                jobId: 'job-new',
                filesCount: 1,
            });
            expect(enqueue).toHaveBeenCalledWith(
                expect.objectContaining({
                    correlationId: 'repo-1',
                    workflowType: WorkflowType.AST_GRAPH_BUILD,
                    payload: expect.objectContaining({
                        reason: 'parser-version',
                        newSha: input.newSha,
                    }),
                }),
            );
            expect(findMany).toHaveBeenCalledWith({
                status: JobStatus.PENDING,
                workflowType: WorkflowType.AST_GRAPH_BUILD,
                correlationId: 'repo-1',
                limit: 1,
            });
        },
    );

    it('does not queue a second rebuild while one has not started', async () => {
        const { subject, enqueue } = useCase(
            [{ id: 'job-queued', createdAt: new Date() }],
            { ...repo, astGraphParserVersion: '0.3.0' },
        );

        const result = await subject.execute(input);

        expect(result).toEqual({
            enqueued: false,
            reason: 'a full rebuild for this repository is already queued',
        });
        expect(enqueue).not.toHaveBeenCalled();
    });
    it('does not mark a rebuild for too many files as a parser-version one', async () => {
        const { subject, enqueue } = useCase(
            [],
            { ...repo, astGraphParserVersion: '0.3.0' },
            Array.from({ length: 501 }, (_, i) => ({ filename: `f${i}.ts` })),
        );

        await subject.execute(input);

        expect(enqueue.mock.calls[0][0].workflowType).toBe(
            WorkflowType.AST_GRAPH_BUILD,
        );
        expect(enqueue.mock.calls[0][0].payload).not.toHaveProperty('reason');
    });
});
