import {
    AST_GRAPH_BUILD_TIMEOUT_MS,
    AST_GRAPH_INCREMENTAL_TIMEOUT_MS,
    MAX_GRAPH_INCREMENTAL_FILES,
} from '@libs/code-review/domain/graph-job-attempt';
import { createLogger } from '@libs/core/log/logger';
import { Inject, Injectable } from '@nestjs/common';

import {
    IRepositoryService,
    REPOSITORY_SERVICE_TOKEN,
} from '@libs/code-review/domain/contracts/RepositoryService.contract';
import { AstGraphStatus } from '@libs/code-review/infrastructure/adapters/repositories/schemas/repository.model';
import { KODUS_GRAPH_VERSION } from '@libs/code-review/infrastructure/adapters/services/graph/kodus-graph-cli';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import {
    IJobQueueService,
    JOB_QUEUE_SERVICE_TOKEN,
} from '@libs/core/workflow/domain/contracts/job-queue.service.contract';
import {
    IWorkflowJobRepository,
    WORKFLOW_JOB_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/workflow-job.repository.contract';
import { HandlerType } from '@libs/core/workflow/domain/enums/handler-type.enum';
import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { WorkflowType } from '@libs/core/workflow/domain/enums/workflow-type.enum';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';

export interface EnqueueAstGraphUpdateInput {
    prNumber: number;
    repoExternalId: string;
    repoName: string;
    platform: PlatformType;
    baseBranch: string;
    /**
     * SHA representing the new state of the default branch after the merge.
     * Used for tracking/auditing the graph version; the incremental
     * processor tolerates missing values.
     */
    newSha?: string;
    organizationAndTeamData: OrganizationAndTeamData;
}

export type EnqueueAstGraphUpdateResult =
    | { enqueued: false; reason: string }
    | {
          enqueued: true;
          jobType: 'incremental' | 'full-rebuild';
          jobId: string;
          filesCount: number;
      };

/**
 * Triggered when a PR is merged into the default branch.
 *
 * Fetches the PR's changed files via the platform API (same
 * getFilesByPullRequestId used by the code review pipeline), then
 * enqueues an AST graph update job to keep the persisted baseline
 * in sync.
 *
 * Strategy:
 *   - While a full build runs, defer to the build's catch-up
 *   - Skip if repo has no graph yet (astGraphStatus !== READY)
 *   - Skip if baseBranch !== repo.defaultBranch
 *   - > 500 files, or a graph built by another kodus-graph version (or by
 *     one before the version was recorded) → full rebuild, unless one is
 *     already queued. Rebuilds that pile up behind the first one find the
 *     graph on this version and run as incrementals instead
 *   - Otherwise → incremental update
 */
@Injectable()
export class EnqueueAstGraphUpdateOnMergedUseCase implements IUseCase {
    private readonly logger = createLogger(
        EnqueueAstGraphUpdateOnMergedUseCase.name,
    );

    constructor(
        @Inject(REPOSITORY_SERVICE_TOKEN)
        private readonly repositoryService: IRepositoryService,
        @Inject(JOB_QUEUE_SERVICE_TOKEN)
        private readonly jobQueueService: IJobQueueService,
        private readonly codeManagementService: CodeManagementService,
        @Inject(WORKFLOW_JOB_REPOSITORY_TOKEN)
        private readonly jobRepository: IWorkflowJobRepository,
    ) {}

    async execute(
        input: EnqueueAstGraphUpdateInput,
    ): Promise<EnqueueAstGraphUpdateResult> {
        const {
            prNumber,
            repoExternalId,
            repoName,
            platform,
            baseBranch,
            newSha,
            organizationAndTeamData,
        } = input;

        let repo;
        try {
            repo = await this.repositoryService.findByExternalId(
                platform,
                repoExternalId,
            );
        } catch (error) {
            this.logger.warn({
                message: `[AST-GRAPH] Failed to lookup repository for merged PR#${prNumber}`,
                context: EnqueueAstGraphUpdateOnMergedUseCase.name,
                error,
                metadata: { repoExternalId, platform, prNumber },
            });
            return { enqueued: false, reason: 'repo lookup failed' };
        }

        if (!repo) {
            return { enqueued: false, reason: 'repo not tracked' };
        }

        if (baseBranch !== repo.defaultBranch) {
            return {
                enqueued: false,
                reason: `base branch ${baseBranch} is not default (${repo.defaultBranch})`,
            };
        }

        if (repo.astGraphStatus === AstGraphStatus.BUILDING) {
            // The full build owns the graph until it publishes, then enqueues
            // one catch-up incremental for every merge deferred here.
            try {
                const deferred =
                    await this.repositoryService.deferMergeDuringBuild(
                        repo.uuid,
                        newSha,
                    );
                if (deferred) {
                    return {
                        enqueued: false,
                        reason: 'deferred until graph build finishes',
                    };
                }
                // The build finished in between: read the state it left.
                repo = await this.repositoryService.findById(repo.uuid);
            } catch (error) {
                this.logger.warn({
                    message: `[AST-GRAPH] Failed to defer merged PR#${prNumber} during graph build`,
                    context: EnqueueAstGraphUpdateOnMergedUseCase.name,
                    error,
                    metadata: { repoExternalId, platform, prNumber },
                });
                return { enqueued: false, reason: 'defer failed' };
            }
        }

        if (repo?.astGraphStatus !== AstGraphStatus.READY) {
            return {
                enqueued: false,
                reason: `graph not ready (${repo?.astGraphStatus})`,
            };
        }

        let changedFiles: string[];
        try {
            const files =
                (await this.codeManagementService.getFilesByPullRequestId(
                    {
                        organizationAndTeamData,
                        repository: { id: repoExternalId, name: repoName },
                        prNumber,
                    },
                    platform as any,
                )) ?? [];

            changedFiles = files
                .map((f: any) => f.filename as string)
                .filter(Boolean);
        } catch (error) {
            this.logger.warn({
                message: `[AST-GRAPH] Failed to fetch PR files for PR#${prNumber}`,
                context: EnqueueAstGraphUpdateOnMergedUseCase.name,
                error,
                metadata: { repoExternalId, platform, prNumber },
            });
            return { enqueued: false, reason: 'failed to fetch PR files' };
        }

        if (changedFiles.length === 0) {
            return { enqueued: false, reason: 'no changed files' };
        }

        // An incremental keeps the rows of every file it does not parse, so
        // a graph from another parser version stays stale in unchanged files.
        const parserOutdated =
            repo.astGraphParserVersion !== KODUS_GRAPH_VERSION;
        const tooManyFiles = changedFiles.length > MAX_GRAPH_INCREMENTAL_FILES;
        const useFullRebuild = parserOutdated || tooManyFiles;

        // The processor diffs the checkout it clones against the stored
        // revision, not this merge's file list. A job that has not started
        // yet will clone this merge too, so a second one would only rewrite
        // the same rows again.
        const queued = useFullRebuild
            ? await this.hasPendingJob(
                  repo.uuid,
                  WorkflowType.AST_GRAPH_BUILD,
                  AST_GRAPH_BUILD_TIMEOUT_MS,
              )
            : await this.hasPendingJob(
                  repo.uuid,
                  WorkflowType.AST_GRAPH_INCREMENTAL,
                  AST_GRAPH_INCREMENTAL_TIMEOUT_MS,
              );
        if (queued) {
            return {
                enqueued: false,
                reason: useFullRebuild
                    ? 'a full rebuild for this repository is already queued'
                    : 'an incremental update for this repository is already queued',
            };
        }

        try {
            const jobId = useFullRebuild
                ? await this.jobQueueService.enqueue({
                      correlationId: repo.uuid,
                      workflowType: WorkflowType.AST_GRAPH_BUILD,
                      handlerType: HandlerType.SIMPLE_FUNCTION,
                      payload: {
                          repositoryId: repo.uuid,
                          cloneUrl: '',
                          defaultBranch: repo.defaultBranch,
                          fullName: repo.fullName,
                          platform: repo.platform,
                          organizationAndTeamData,
                          // Only the version asked for it: a rebuild that
                          // finds the graph already on this version runs an
                          // incremental instead (see AstGraphBuildJobProcessor).
                          ...(!tooManyFiles && {
                              reason: 'parser-version',
                              newSha,
                          }),
                      },
                      status: JobStatus.PENDING,
                      priority: 0,
                      retryCount: 0,
                      maxRetries: 3,
                  })
                : await this.jobQueueService.enqueue({
                      correlationId: repo.uuid,
                      workflowType: WorkflowType.AST_GRAPH_INCREMENTAL,
                      handlerType: HandlerType.SIMPLE_FUNCTION,
                      payload: {
                          repositoryId: repo.uuid,
                          changedFiles,
                          newSha,
                          cloneUrl: '',
                          defaultBranch: repo.defaultBranch,
                          fullName: repo.fullName,
                          platform: repo.platform,
                          organizationAndTeamData,
                      },
                      status: JobStatus.PENDING,
                      priority: 0,
                      retryCount: 0,
                      maxRetries: 3,
                  });

            this.logger.log({
                message: `[AST-GRAPH] Enqueued ${useFullRebuild ? 'full rebuild' : 'incremental update'} for ${repo.fullName} after PR#${prNumber} merge: ${changedFiles.length} files`,
                context: EnqueueAstGraphUpdateOnMergedUseCase.name,
                metadata: {
                    repoExternalId,
                    platform,
                    prNumber,
                    fullName: repo.fullName,
                    jobType: useFullRebuild ? 'full-rebuild' : 'incremental',
                    filesCount: changedFiles.length,
                    jobId,
                    graphParserVersion: repo.astGraphParserVersion,
                    parserVersion: KODUS_GRAPH_VERSION,
                },
            });

            return {
                enqueued: true,
                jobType: useFullRebuild ? 'full-rebuild' : 'incremental',
                jobId,
                filesCount: changedFiles.length,
            };
        } catch (error) {
            this.logger.warn({
                message: `[AST-GRAPH] Failed to enqueue graph update for ${repo.fullName} after PR#${prNumber} merge`,
                context: EnqueueAstGraphUpdateOnMergedUseCase.name,
                error,
                metadata: { repoExternalId, platform, prNumber },
            });
            return { enqueued: false, reason: 'enqueue failed' };
        }
    }

    private async hasPendingJob(
        repositoryId: string,
        workflowType:
            WorkflowType.AST_GRAPH_BUILD | WorkflowType.AST_GRAPH_INCREMENTAL,
        timeoutMs: number,
    ): Promise<boolean> {
        try {
            // Newest first. A job left PENDING longer than one run takes was
            // lost, and must not hold back every later merge.
            const { data } = await this.jobRepository.findMany({
                status: JobStatus.PENDING,
                workflowType,
                correlationId: repositoryId,
                limit: 1,
            });
            const queuedAt = new Date(data[0]?.createdAt ?? 0).getTime();
            return Date.now() - queuedAt < timeoutMs;
        } catch (error) {
            // Enqueueing an extra update is the old behavior; losing one is worse.
            this.logger.warn({
                message: `[AST-GRAPH] Could not check for a queued graph update`,
                context: EnqueueAstGraphUpdateOnMergedUseCase.name,
                error,
                metadata: { repositoryId, workflowType },
            });
            return false;
        }
    }
}
