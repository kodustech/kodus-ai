import { Injectable, Inject } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { IJobProcessorService } from '@libs/core/workflow/domain/contracts/job-processor.service.contract';
import {
    IAutomationExecutionService,
    AUTOMATION_EXECUTION_SERVICE_TOKEN,
} from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import {
    ITeamAutomationService,
    TEAM_AUTOMATION_SERVICE_TOKEN,
} from '@libs/automation/domain/teamAutomation/contracts/team-automation.service';
import { AutomationType } from '@libs/automation/domain/automation/enum/automation-type';
import { WorkflowType } from '@libs/core/workflow/domain/enums/workflow-type.enum';
import {
    IWorkflowJobRepository,
    WORKFLOW_JOB_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/workflow-job.repository.contract';
import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { ErrorClassification } from '@libs/core/workflow/domain/enums/error-classification.enum';
import { createLogger } from '@libs/core/log/logger';
import {
    ISuggestionService,
    SUGGESTION_SERVICE_TOKEN,
} from '../domain/contracts/SuggestionService.contract';
import { CheckImplementationJobPayload } from '../domain/interfaces/check-implementation-job.interface';
import {
    IPullRequestsService,
    PULL_REQUESTS_SERVICE_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import {
    ChangedFilesSource,
    IPullRequestManagerService,
    PULL_REQUEST_MANAGER_SERVICE_TOKEN,
} from '../domain/contracts/PullRequestManagerService.contract';
import { ImplementationStatus } from '@libs/platformData/domain/pullRequests/enums/implementationStatus.enum';
import {
    DeliveryStatus,
    isDeliveredForMeasurement,
} from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import { countByReason } from '@libs/platformData/domain/pullRequests/implementation-status';
import { PR_EXECUTION_UPDATED_EVENT } from '@libs/automation/infrastructure/adapters/services/automationExecution.service';
import { raceWithAbortSignal } from '@libs/core/workflow/infrastructure/abort-signal-race';
import { reviewedBaseOf } from '@libs/code-review/utils/reviewed-commit';
import { suggestionLocations } from '@libs/code-review/infrastructure/agents/engine/suggestion-locations';
import { FileChange } from '@libs/core/infrastructure/config/types/general/codeReview.type';

@Injectable()
export class ImplementationVerificationProcessor implements IJobProcessorService {
    private readonly logger = createLogger(
        ImplementationVerificationProcessor.name,
    );

    constructor(
        @Inject(SUGGESTION_SERVICE_TOKEN)
        private readonly suggestionService: ISuggestionService,
        @Inject(WORKFLOW_JOB_REPOSITORY_TOKEN)
        private readonly jobRepository: IWorkflowJobRepository,
        @Inject(PULL_REQUESTS_SERVICE_TOKEN)
        private readonly pullRequestsService: IPullRequestsService,
        @Inject(PULL_REQUEST_MANAGER_SERVICE_TOKEN)
        private readonly pullRequestManagerService: IPullRequestManagerService,
        @Inject(AUTOMATION_EXECUTION_SERVICE_TOKEN)
        private readonly automationExecutionService: IAutomationExecutionService,
        @Inject(TEAM_AUTOMATION_SERVICE_TOKEN)
        private readonly teamAutomationService: ITeamAutomationService,
        private readonly eventEmitter: EventEmitter2,
    ) {}

    async process(jobId: string, signal?: AbortSignal): Promise<void> {
        const job = await this.jobRepository.findOne(jobId);

        if (!job) {
            throw new Error(`Job ${jobId} not found`);
        }

        if (job.workflowType !== WorkflowType.CHECK_SUGGESTION_IMPLEMENTATION) {
            throw new Error(`Invalid workflow type ${job.workflowType}`);
        }

        if (signal?.aborted) {
            throw new Error(`Job ${jobId} aborted before start`);
        }

        try {
            // Race the entire verification work against the parent's
            // AbortSignal. The block contains several sequential GitHub
            // /platform calls — any of them can stall on a retry-after,
            // and without this race the worker slot stays held past the
            // router timeout. The inner IIFE keeps all original local
            // variables in scope without refactoring into a separate
            // private method.
            await raceWithAbortSignal(
                (async () => {
                    const payload =
                        job.payload as unknown as CheckImplementationJobPayload;

                    // The organization pins the tenant (and the whole unique index);
                    // the check reads only the suggestions, not the patches.
                    const savedPr = await this.pullRequestsService.findOne(
                        {
                            'number': payload.pullRequestNumber,
                            'repository.id': payload.repository.id,
                            'organizationId':
                                payload.organizationAndTeamData.organizationId,
                        } as any,
                        { 'files.suggestions': 1 },
                    );

                    if (!savedPr) {
                        this.logger.warn({
                            message: `Pull Request not found in DB for implementation check`,
                            context: ImplementationVerificationProcessor.name,
                            metadata: {
                                prNumber: payload.pullRequestNumber,
                                repositoryId: payload.repository.id,
                            },
                        });

                        await this.markCompleted(jobId, {
                            reason: 'PR_NOT_FOUND',
                        });
                        return;
                    }

                    const savedSuggestions = (savedPr.files || []).flatMap(
                        (file) => file.suggestions || [],
                    );

                    // Skip the platform calls when nothing delivered is left to check.
                    const suggestionsToCheck = savedSuggestions.filter(
                        (s) =>
                            isDeliveredForMeasurement(s.deliveryStatus) &&
                            s.implementationStatus !==
                                ImplementationStatus.IMPLEMENTED,
                    );

                    if (suggestionsToCheck.length === 0) {
                        await this.markCompleted(jobId, {
                            reason: 'NO_SUGGESTIONS',
                        });
                        return;
                    }

                    // 2. Fetch Pull Request Details from Platform (to get latest state)
                    const platformPr =
                        payload.payload?.pull_request ||
                        payload.payload?.resource ||
                        (await this.pullRequestManagerService.getPullRequestDetails(
                            payload.organizationAndTeamData,
                            {
                                name: payload.repository.name,
                                id: payload.repository.id,
                                fullName: payload.repository.fullName,
                            },
                            payload.pullRequestNumber,
                        ));

                    // null when the provider can't serve the PR (deleted, revoked
                    // access) — nothing to verify against.
                    if (!platformPr) {
                        this.logger.warn({
                            message: `PR#${payload.pullRequestNumber} not available on the platform; implementation check did not run`,
                            context: ImplementationVerificationProcessor.name,
                            metadata: {
                                organizationAndTeamData:
                                    payload.organizationAndTeamData,
                                prNumber: payload.pullRequestNumber,
                                repositoryId: payload.repository.id,
                                jobId,
                            },
                        });
                        await this.markCompleted(jobId, {
                            reason: 'PLATFORM_PR_NOT_FOUND',
                        });
                        return;
                    }

                    const teamAutomations =
                        await this.teamAutomationService.find({
                            team: {
                                uuid: payload.organizationAndTeamData.teamId,
                            },
                            status: true,
                        });

                    const teamAutomation = teamAutomations?.find(
                        (ta) =>
                            ta.automation?.automationType ===
                            AutomationType.AUTOMATION_CODE_REVIEW,
                    );

                    // Retrieve last analyzed commit from the last code review that
                    // posted its comments. PARTIAL_ERROR posts them too (only an
                    // auxiliary stage failed), and its suggestions are the ones to check.
                    const lastExecution =
                        await this.automationExecutionService.findLatestExecutionByFilters(
                            {
                                pullRequestNumber: payload.pullRequestNumber,
                                repositoryId: payload.repository.id,
                                status: [
                                    AutomationStatus.SUCCESS,
                                    AutomationStatus.PARTIAL_ERROR,
                                ],
                                teamAutomation: { uuid: teamAutomation?.uuid },
                            },
                        );

                    const lastAnalyzedCommit =
                        lastExecution?.dataExecution?.lastAnalyzedCommit;

                    platformPr.number = payload.pullRequestNumber;

                    // 3. Fetch Changed Files (Diff)
                    // Which diff came back: only the changes since the last review
                    // say what the developer did about its suggestions.
                    let diffSource: ChangedFilesSource | undefined;
                    let removedFiles: string[] = [];
                    const changedFiles =
                        await this.pullRequestManagerService.getChangedFiles(
                            payload.organizationAndTeamData,
                            {
                                name: payload.repository.name,
                                id: payload.repository.id,
                                fullName: payload.repository.fullName,
                                project: {
                                    id: platformPr.repository?.project?.id,
                                },
                            },
                            platformPr,
                            [],
                            lastAnalyzedCommit,
                            reviewedBaseOf(lastExecution?.dataExecution),
                            {
                                onDiffSource: (source) => (diffSource = source),
                                onRemovedFiles: (filenames) =>
                                    (removedFiles = filenames),
                            },
                        );

                    // 3b. A diff that cannot say what changed in a suggestion's file
                    // (the whole PR after a base-branch merge past the provider's
                    // compare cap, a file the provider sent without its patch): read
                    // that file at the reviewed commit and at the head instead.
                    let filesToCheck: Pick<FileChange, 'filename' | 'patch'>[] =
                        changedFiles;
                    const fromSha =
                        typeof lastAnalyzedCommit === 'string'
                            ? lastAnalyzedCommit
                            : (
                                  lastAnalyzedCommit as
                                      { sha?: string } | undefined
                              )?.sha;
                    const toSha = platformPr?.head?.sha || payload.commitSha;
                    const anchorFiles = [
                        ...new Set(
                            suggestionsToCheck.flatMap((s) =>
                                s.relevantFile
                                    ? suggestionLocations(s).map((l) => l.file)
                                    : [],
                            ),
                        ),
                    ];
                    const withoutPatch = new Set(
                        changedFiles
                            .filter((f) => !f.patch)
                            .map((f) => f.filename),
                    );
                    const unreadable =
                        diffSource === 'full'
                            ? anchorFiles
                            : anchorFiles.filter((f) => withoutPatch.has(f));
                    let readAtCommits = 0;
                    if (
                        fromSha &&
                        toSha &&
                        fromSha !== toSha &&
                        unreadable.length
                    ) {
                        const read =
                            await this.pullRequestManagerService.getFilePatchesBetweenCommits(
                                {
                                    organizationAndTeamData:
                                        payload.organizationAndTeamData,
                                    repository: {
                                        id: payload.repository.id,
                                        name: payload.repository.name,
                                        fullName: payload.repository.fullName,
                                    },
                                    filenames: unreadable,
                                    fromSha,
                                    toSha,
                                },
                            );
                        if (read) {
                            readAtCommits = unreadable.length;
                            removedFiles = [
                                ...new Set([...removedFiles, ...read.removed]),
                            ];
                            if (diffSource === 'full') {
                                // A file that could not be read stays without a
                                // patch, so its suggestions are recorded as not
                                // measured instead of left unchecked.
                                filesToCheck = [
                                    ...read.files,
                                    ...read.unreadable.map((filename) => ({
                                        filename,
                                        patch: undefined,
                                    })),
                                ];
                                diffSource = 'contents';
                            } else {
                                const patched = new Map(
                                    read.files.map((f) => [
                                        f.filename,
                                        f.patch,
                                    ]),
                                );
                                filesToCheck = changedFiles.map((f) =>
                                    patched.has(f.filename)
                                        ? {
                                              ...f,
                                              patch: patched.get(f.filename),
                                          }
                                        : f,
                                );
                            }
                        }
                    }

                    // 4. Verify Implementation
                    const check =
                        await this.suggestionService.checkImplementedSuggestions(
                            {
                                organizationAndTeamData:
                                    payload.organizationAndTeamData,
                                prNumber: payload.pullRequestNumber,
                                changedFiles: filesToCheck,
                                savedSuggestions,
                                diffSource,
                                removedFiles,
                                pullRequestId: savedPr.uuid,
                            },
                        );

                    if (check.skipped) {
                        await this.markCompleted(jobId, {
                            reason: check.skipped,
                        });
                        return;
                    }

                    const implementedSuggestions = check.persisted;

                    await this.suggestionService.resolveImplementedSuggestionsOnPlatform(
                        {
                            organizationAndTeamData:
                                payload.organizationAndTeamData,
                            repository: {
                                id: payload.repository.id,
                                name: payload.repository.name,
                                fullName: payload.repository.fullName,
                            },
                            prNumber: payload.pullRequestNumber,
                            platformType: payload.platformType,
                        },
                    );

                    // 6. Broadcast so the dashboard's facet counts (Needs attention /
                    // Awaiting cards) refetch right after statuses are persisted. The
                    // verification pass is what flips implementationStatus, but unlike
                    // the review run it never touches an automation execution — so
                    // without this emit the SSE stream wouldn't tell the frontend a
                    // suggestion was resolved, and the card could stay stale. Emit only
                    // when at least one status was actually persisted (the service
                    // returns only the suggestions it actually persisted); a no-op
                    // verification shouldn't churn the API.
                    if (implementedSuggestions?.length) {
                        try {
                            this.eventEmitter.emit(PR_EXECUTION_UPDATED_EVENT, {
                                organizationId:
                                    payload.organizationAndTeamData
                                        ?.organizationId,
                                executionUuid: undefined,
                                status: AutomationStatus.SUCCESS,
                                timestamp: new Date().toISOString(),
                            });
                        } catch (error) {
                            // The statuses are already persisted — a failing listener
                            // must never fail the whole verification job.
                            this.logger.warn({
                                message: `Failed to broadcast execution update after verification for PR#${payload.pullRequestNumber}`,
                                context:
                                    ImplementationVerificationProcessor.name,
                                error,
                                metadata: {
                                    organizationId:
                                        payload.organizationAndTeamData
                                            ?.organizationId,
                                    prNumber: payload.pullRequestNumber,
                                },
                            });
                        }
                    }

                    await this.markCompleted(jobId, {
                        checkedCount: check.checked,
                        decided: check.decided,
                        raised: check.persisted.length,
                        unmeasured: countByReason(check.unmeasured),
                        diffSource,
                        readAtCommits,
                    });
                })(),
                signal,
            );
        } catch (error) {
            this.logger.error({
                message: `Failed to process implementation check for job ${jobId}`,
                error: error instanceof Error ? error : undefined,
                context: ImplementationVerificationProcessor.name,
                metadata: {
                    jobId,
                    workflowType: job.workflowType,
                },
            });

            await this.handleFailure(jobId, error);
            throw error;
        }
    }

    async handleFailure(jobId: string, error: Error): Promise<void> {
        await this.jobRepository.update(jobId, {
            status: JobStatus.FAILED,
            errorClassification: ErrorClassification.PERMANENT,
            lastError: error.message,
            failedAt: new Date(),
        });
    }

    /**
     * The result goes in `metadata.result`, next to what the consumer keeps
     * there: the job row has no `result` column, so a top-level `result` was
     * dropped by the repository and no check's outcome could be read back.
     */
    async markCompleted(jobId: string, result?: unknown): Promise<void> {
        const job = await this.jobRepository.findOne(jobId);
        await this.jobRepository.update(jobId, {
            status: JobStatus.COMPLETED,
            completedAt: new Date(),
            metadata: { ...(job?.metadata || {}), result },
        });
    }
}
