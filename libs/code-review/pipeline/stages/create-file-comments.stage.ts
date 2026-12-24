import { storedSingleCommentFindings } from '@libs/code-review/infrastructure/agents/custom-agents/custom-agent-presentation';
import { reviewedCommitIn } from '@libs/code-review/utils/reviewed-commit';
import { createLogger } from '@libs/core/log/logger';
import {
    COMMENT_MANAGER_SERVICE_TOKEN,
    ICommentManagerService,
} from '@libs/code-review/domain/contracts/CommentManagerService.contract';
import {
    ISuggestionService,
    SUGGESTION_SERVICE_TOKEN,
} from '@libs/code-review/domain/contracts/SuggestionService.contract';
import {
    calculateCommentEndLine,
    calculateCommentStartLine,
} from '@libs/common/utils/comment-builder.utils';
import { resolveAddedLineAnchor } from '@libs/common/utils/resolve-added-line-anchor';
import { resolveGitlabRange } from '@libs/common/utils/gitlab-line-range';
import { PlatformType } from '@libs/core/domain/enums';
import {
    CodeReviewConfig,
    CodeSuggestion,
    Comment,
    CommentResult,
    FileChange,
    FallbackSuggestionsBySeverity,
    Repository,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { Commit } from '@libs/core/infrastructure/config/types/general/commit.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { BasePipelineStage } from '@libs/core/infrastructure/pipeline/abstracts/base-stage.abstract';
import { StageVisibility } from '@libs/core/infrastructure/pipeline/enums/stage-visibility.enum';
import {
    IPullRequestsService,
    PULL_REQUESTS_SERVICE_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import { PriorityStatus } from '@libs/platformData/domain/pullRequests/enums/priorityStatus.enum';
import {
    IPullRequestManagerService,
    PULL_REQUEST_MANAGER_SERVICE_TOKEN,
} from '@libs/code-review/domain/contracts/PullRequestManagerService.contract';
import { Inject, Injectable } from '@nestjs/common';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { ICommit } from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import { stampExecution } from '../services/kody-rules-reuse.service';

@Injectable()
export class CreateFileCommentsStage extends BasePipelineStage<CodeReviewPipelineContext> {
    readonly stageName = 'CreateFileCommentsStage';
    readonly label = 'Posting File Comments';
    readonly visibility = StageVisibility.PRIMARY;
    private readonly logger = createLogger(CreateFileCommentsStage.name);

    constructor(
        @Inject(COMMENT_MANAGER_SERVICE_TOKEN)
        private readonly commentManagerService: ICommentManagerService,

        @Inject(PULL_REQUESTS_SERVICE_TOKEN)
        private readonly pullRequestService: IPullRequestsService,

        @Inject(SUGGESTION_SERVICE_TOKEN)
        private readonly suggestionService: ISuggestionService,

        @Inject(PULL_REQUEST_MANAGER_SERVICE_TOKEN)
        private readonly pullRequestManagerService: IPullRequestManagerService,
    ) {
        super();
    }

    /**
     * GitLab checks a range's line codes against the merge request's
     * base-to-head diff. An incremental review without PR-wide settings never
     * fetched that diff (`context.fullPrFiles`), so it is fetched here, once,
     * and only when a GitLab note spans more than one line. If it cannot be
     * read, the notes keep their single line.
     */
    private async fullDiffForGitlabRanges(
        context: CodeReviewPipelineContext,
        suggestions: Partial<CodeSuggestion>[],
    ): Promise<FileChange[] | undefined> {
        if (context.fullPrFiles) return context.fullPrFiles;
        if (context.platformType !== PlatformType.GITLAB) return undefined;
        if (
            // A single line has no start line; only a range does.
            !suggestions.some(
                (suggestion) =>
                    calculateCommentStartLine(suggestion) !== undefined,
            )
        )
            return undefined;
        try {
            return await this.pullRequestManagerService.getChangedFilesMetadata(
                context.organizationAndTeamData,
                context.repository,
                context.pullRequest,
            );
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not read the merge request diff; GitLab notes keep a single line',
                context: this.stageName,
                error,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    prNumber: context.pullRequest?.number,
                },
            });
            return undefined;
        }
    }

    protected async executeStage(
        context: CodeReviewPipelineContext,
    ): Promise<CodeReviewPipelineContext> {
        // Validações fundamentais de segurança
        if (!context?.organizationAndTeamData) {
            this.logger.error({
                message: 'Missing organizationAndTeamData in context',
                context: this.stageName,
            });
            return context;
        }

        if (!context?.pullRequest?.number) {
            this.logger.error({
                message: 'Missing pullRequest data in context',
                context: this.stageName,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                },
            });
            return context;
        }

        if (!context?.repository?.name || !context?.repository?.id) {
            this.logger.error({
                message: 'Missing repository data in context',
                context: this.stageName,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    prNumber: context.pullRequest.number,
                },
            });
            return context;
        }

        // Verificar se há sugestões para processar
        const validSuggestions = context?.validSuggestions || [];
        const discardedSuggestions = context?.discardedSuggestions || [];
        const changedFiles = context?.changedFiles || [];

        // Resolve comments that refer to suggestions partially or fully implemented
        await this.suggestionService.resolveImplementedSuggestionsOnPlatform({
            organizationAndTeamData: context.organizationAndTeamData,
            repository: context.repository,
            prNumber: context.pullRequest.number,
            platformType: context.platformType as PlatformType,
        });

        if (validSuggestions.length === 0) {
            this.logger.log({
                message: `No file-level suggestions to process for PR#${context.pullRequest.number}`,
                context: this.stageName,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    prNumber: context.pullRequest.number,
                    discardedSuggestionsCount: discardedSuggestions.length,
                },
            });

            // Even without valid suggestions, we need to save discarded suggestions to database
            // Usar todos os commits para determinar o lastAnalyzedCommit
            const allCommits = context.prAllCommits;

            if (!allCommits?.length) {
                return context;
            }

            // The head this review read, while the PR still has it: a
            // date-sorted list can end on another commit after a rebase.
            const lastAnalyzedCommit =
                reviewedCommitIn(allCommits, context.pullRequest?.head?.sha) ??
                allCommits[allCommits.length - 1];

            // Persist changed files (and any discarded suggestions) even when
            // there are no valid suggestions — otherwise PRs with nothing to
            // comment on land in Mongo with files: [].
            let fileSuggestionsSaved = false;
            try {
                fileSuggestionsSaved = await this.savePullRequestSuggestions(
                    context.organizationAndTeamData,
                    context.pullRequest,
                    context.repository,
                    changedFiles,
                    [], // No comment results since no suggestions were sent
                    [], // No prioritized suggestions
                    discardedSuggestions,
                    context.platformType,
                    context.fileMetadata,
                    allCommits,
                    context.heavy === true,
                    context.pipelineMetadata?.lastExecution?.uuid,
                    this.singleCommentFindingsToSave(context),
                );

                this.logger.log({
                    message: `Saved PR#${context.pullRequest.number} with ${changedFiles.length} files and ${discardedSuggestions.length} discarded suggestions`,
                    context: this.stageName,
                    metadata: {
                        organizationAndTeamData:
                            context.organizationAndTeamData,
                        prNumber: context.pullRequest.number,
                        changedFilesCount: changedFiles.length,
                        discardedSuggestionsCount: discardedSuggestions.length,
                    },
                });
            } catch (error) {
                this.logger.error({
                    message: `Error saving PR#${context.pullRequest.number} (no valid suggestions branch)`,
                    context: this.stageName,
                    error,
                    metadata: {
                        organizationAndTeamData:
                            context.organizationAndTeamData,
                        prNumber: context.pullRequest.number,
                    },
                });
            }

            return this.updateContext(context, (draft) => {
                draft.lineComments = [];
                draft.lastAnalyzedCommit = lastAnalyzedCommit;
                draft.fileSuggestionsSaved = fileSuggestionsSaved;
            });
        }

        try {
            this.logger.log({
                message: `Starting file comments creation for PR#${context.pullRequest.number}`,
                context: this.stageName,
                metadata: {
                    validSuggestionsCount: validSuggestions.length,
                    discardedSuggestionsCount: discardedSuggestions.length,
                    organizationAndTeamData: context.organizationAndTeamData,
                    prNumber: context.pullRequest.number,
                },
            });

            const {
                lineComments,
                lastAnalyzedCommit,
                promptReplyErrors,
                suggestionsSaved,
            } = await this.finalizeReviewProcessing(
                context,
                changedFiles,
                validSuggestions,
                discardedSuggestions,
            );

            this.logger.log({
                message: `Successfully processed file comments for PR#${context.pullRequest.number}`,
                context: this.stageName,
                metadata: {
                    lineCommentsCreated: lineComments.length,
                    organizationAndTeamData: context.organizationAndTeamData,
                    prNumber: context.pullRequest.number,
                },
            });

            return this.updateContext(context, (draft) => {
                draft.errors ??= [];
                for (const error of promptReplyErrors) {
                    draft.errors.push({
                        stage: this.stageName,
                        substage: 'bitbucket-prompt-reply',
                        severity: 'partial',
                        error,
                    });
                }
                draft.lineComments = lineComments;
                draft.lastAnalyzedCommit = lastAnalyzedCommit;
                draft.fileSuggestionsSaved = suggestionsSaved;
            });
        } catch (error) {
            this.logger.error({
                message: `Error during file comments creation for PR#${context.pullRequest.number}`,
                context: this.stageName,
                error,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    validSuggestionsCount: validSuggestions.length,
                },
            });

            // Em caso de erro, retorna contexto com valores padrão
            return this.updateContext(context, (draft) => {
                draft.lineComments = [];
                draft.lastAnalyzedCommit = null;
            });
        }
    }

    /**
     * Finalizes the code review process by generating comments and saving suggestions
     * @param context Pipeline context
     * @param changedFiles Files changed in the PR
     * @param validSuggestionsToAnalyze Valid suggestions found
     * @param discardedSuggestionsBySafeGuard Discarded suggestions
     * @returns Processing result with comments and suggestions
     */
    private async finalizeReviewProcessing(
        context: CodeReviewPipelineContext,
        changedFiles: FileChange[],
        validSuggestionsToAnalyze: Partial<CodeSuggestion>[],
        discardedSuggestionsBySafeGuard: Partial<CodeSuggestion>[],
    ): Promise<{
        lineComments: Array<CommentResult>;
        lastAnalyzedCommit: any;
        promptReplyErrors: Error[];
        suggestionsSaved: boolean;
    }> {
        const {
            organizationAndTeamData,
            pullRequest,
            codeReviewConfig,
            repository,
            platformType,
        } = context;

        // v3 pipeline: suggestions are already severity-normalized and deduplicated
        // by agent-review.stage. No additional severity/quantity filtering needed.
        //
        // Sort before posting so all comments for the same file land together on
        // GitHub, and within a file the most severe ones surface first.
        const severityOrder: Record<string, number> = {
            critical: 4,
            high: 3,
            medium: 2,
            low: 1,
        };
        const rank = (severity?: string) => {
            const key = (severity || '').toLowerCase();
            return Object.hasOwn(severityOrder, key) ? severityOrder[key] : 0;
        };
        // Ids are given before anything is posted, so the comment, the stored
        // suggestion and a change request over it all name the same finding.
        const withId = (suggestion: Partial<CodeSuggestion>) =>
            suggestion.id
                ? suggestion
                : {
                      ...suggestion,
                      id: this.pullRequestService.newSuggestionId(),
                  };
        const sortedPrioritizedSuggestions = validSuggestionsToAnalyze
            .map(withId)
            .sort((a, b) => {
                const fileA = a.relevantFile || '';
                const fileB = b.relevantFile || '';
                if (fileA < fileB) return -1;
                if (fileA > fileB) return 1;
                return rank(b.severity) - rank(a.severity);
            });
        const allDiscardedSuggestions =
            discardedSuggestionsBySafeGuard.map(withId);

        const fallbackSuggestionsBySeverity =
            this.groupDiscardedByQuantitySuggestions(allDiscardedSuggestions);

        const promptReplyErrors: Error[] = [];

        // Create line comments
        const { commentResults, lastAnalyzedCommit } =
            await this.createLineComments(
                organizationAndTeamData,
                pullRequest,
                sortedPrioritizedSuggestions,
                repository,
                codeReviewConfig,
                context.pipelineMetadata?.lastExecution?.dataExecution
                    ?.lastAnalyzedCommit || null,
                context.pullRequestMessagesConfig?.globalSettings
                    ?.suggestionCopyPrompt,
                fallbackSuggestionsBySeverity,
                allDiscardedSuggestions,
                changedFiles,
                platformType,
                (error) => promptReplyErrors.push(error),
                pullRequest?.head?.sha,
                await this.fullDiffForGitlabRanges(
                    context,
                    sortedPrioritizedSuggestions,
                ),
            );

        // Save pull request suggestions — comments already posted at this point
        let suggestionsSaved = false;
        try {
            suggestionsSaved = await this.savePullRequestSuggestions(
                organizationAndTeamData,
                pullRequest,
                repository,
                changedFiles,
                commentResults,
                sortedPrioritizedSuggestions,
                allDiscardedSuggestions,
                platformType,
                context.fileMetadata,
                context.prAllCommits,
                context.heavy === true,
                context.pipelineMetadata?.lastExecution?.uuid,
                this.singleCommentFindingsToSave(context),
            );
        } catch (error) {
            this.logger.error({
                message: `Error saving suggestions for PR#${pullRequest.number} — comments were already posted`,
                context: this.stageName,
                error,
                metadata: {
                    organizationAndTeamData,
                    prNumber: pullRequest.number,
                    commentResultsCount: commentResults.length,
                },
            });
        }

        return {
            lineComments: commentResults,
            lastAnalyzedCommit,
            promptReplyErrors,
            suggestionsSaved,
        };
    }

    private groupDiscardedByQuantitySuggestions(
        allDiscardedSuggestions: Partial<CodeSuggestion>[],
    ): FallbackSuggestionsBySeverity {
        const fallbackSuggestions: FallbackSuggestionsBySeverity = {
            critical: [],
            high: [],
            medium: [],
            low: [],
        };

        for (const suggestion of allDiscardedSuggestions) {
            if (
                suggestion.priorityStatus ===
                PriorityStatus.DISCARDED_BY_QUANTITY
            ) {
                const severity =
                    (suggestion.severity?.toLowerCase() as keyof FallbackSuggestionsBySeverity) ||
                    'low';
                if (fallbackSuggestions[severity]) {
                    fallbackSuggestions[severity].push(suggestion);
                }
            }
        }

        return fallbackSuggestions;
    }

    private async createLineComments(
        organizationAndTeamData: OrganizationAndTeamData,
        pullRequest: { number: number },
        sortedPrioritizedSuggestions: any[],
        repository: Partial<Repository>,
        codeReviewConfig: CodeReviewConfig,
        lastAnalyzedCommitFromContext: any,
        suggestionCopyPrompt?: boolean,
        fallbackSuggestionsBySeverity?: FallbackSuggestionsBySeverity,
        allDiscardedSuggestions?: Partial<CodeSuggestion>[],
        changedFiles: FileChange[] = [],
        platformType?: PlatformType,
        onPromptReplyError?: (error: Error) => void,
        reviewedCommit?: string,
        fullPrFiles?: FileChange[],
    ) {
        try {
            // Skip suggestions pointing at files deleted in this PR — posting
            // a comment on a removed file fails on every git provider (no line
            // to attach to) and creates misleading reviews.
            const removedFiles = new Set(
                changedFiles
                    .filter((f) => f?.status === 'removed')
                    .map((f) => f.filename),
            );

            const candidateSuggestions = sortedPrioritizedSuggestions.filter(
                (suggestion) => !removedFiles.has(suggestion.relevantFile),
            );

            // GitLab only: a discussion anchored on a context (unchanged) line
            // loses its "Resolve" control once its diff version is superseded by
            // a rebase/force-push, while an added-line anchor survives. Snap each
            // comment onto an added line within the span it already covers; if the
            // span has no added line, the comment is about unchanged code — discard
            // it (as `discarded-by-code-diff`) rather than post a fragile note.
            // Other providers are left untouched: GitHub already rejects
            // non-added-line comments, and Bitbucket/Azure have no such reports.
            const isGitlab = platformType === PlatformType.GITLAB;
            const patchByFile = new Map(
                changedFiles.map((file) => [file.filename, file.patch]),
            );
            // GitLab checks a range's line codes against the merge request's
            // base-to-head diff, not the diff since the last reviewed commit
            // that `changedFiles` holds on an incremental review. Without the
            // full diff the note keeps its single line.
            const fullPatchByFile = new Map(
                (fullPrFiles ?? []).map((file) => [file.filename, file.patch]),
            );

            const lineComments: Comment[] = [];
            for (const suggestion of candidateSuggestions) {
                let startLine = calculateCommentStartLine(suggestion);
                let line = calculateCommentEndLine(suggestion);
                let gitlabRange: Comment['gitlabRange'];

                if (isGitlab && typeof line === 'number') {
                    const patch = patchByFile.get(suggestion.relevantFile);
                    if (patch) {
                        const anchor = resolveAddedLineAnchor(
                            patch,
                            suggestion.relevantFile,
                            { startLine, line },
                        );

                        if (!anchor) {
                            this.logger.log({
                                message: `Discarded finding for ${suggestion.relevantFile}: lines ${startLine ?? line}-${line} hold no added line (GitLab)`,
                                context: CreateFileCommentsStage.name,
                                metadata: {
                                    organizationAndTeamData,
                                    prNumber: pullRequest?.number,
                                },
                            });
                            allDiscardedSuggestions?.push({
                                ...suggestion,
                                priorityStatus:
                                    PriorityStatus.DISCARDED_BY_CODE_DIFF,
                                deliveryStatus: DeliveryStatus.NOT_SENT,
                            });
                            // Remove it from the prioritized list too, so it isn't
                            // persisted a second time as a phantom `failed` (it's
                            // never posted, so verifyIfSuggestionsWereSent would
                            // otherwise stamp it FAILED). Safe to splice: this array
                            // is a fresh copy built in finalizeReviewProcessing; we
                            // drop the entry, we don't mutate the frozen suggestion.
                            const prioritizedIndex =
                                sortedPrioritizedSuggestions.indexOf(
                                    suggestion,
                                );
                            if (prioritizedIndex !== -1) {
                                sortedPrioritizedSuggestions.splice(
                                    prioritizedIndex,
                                    1,
                                );
                            }
                            continue;
                        }

                        startLine = anchor.startLine;
                        line = anchor.line;
                        // The note cannot be pinned to the defect when the
                        // range's ends are all GitLab takes, so it highlights
                        // the range, as GitHub and Azure do.
                        gitlabRange = resolveGitlabRange(
                            fullPatchByFile.get(suggestion.relevantFile) ?? '',
                            { startLine, line },
                        );
                    }
                }

                lineComments.push({
                    path: suggestion.relevantFile,
                    body: {
                        language: repository?.language,
                        improvedCode: suggestion?.improvedCode,
                        suggestionContent: suggestion?.suggestionContent,
                        actionStatement:
                            suggestion?.clusteringInformation
                                ?.actionStatement || '',
                    },
                    start_line: startLine,
                    line,
                    side: 'RIGHT',
                    suggestion,
                    ...(gitlabRange && { gitlabRange }),
                });
            }

            const { lastAnalyzedCommit, commentResults } =
                await this.commentManagerService.createLineComments(
                    organizationAndTeamData,
                    pullRequest?.number,
                    {
                        name: repository.name,
                        id: repository.id,
                        language: repository.language,
                    },
                    lineComments,
                    codeReviewConfig?.languageResultPrompt,
                    suggestionCopyPrompt,
                    fallbackSuggestionsBySeverity,
                    platformType,
                    onPromptReplyError,
                    reviewedCommit,
                );

            return { lastAnalyzedCommit, commentResults };
        } catch (error) {
            this.logger.error({
                message: `Error when trying to create line comments for PR#${pullRequest.number}`,
                error: error,
                context: this.stageName,
                metadata: {
                    organizationAndTeamData,
                    prNumber: pullRequest.number,
                    repositoryName: repository?.name,
                },
            });
            return {
                lastAnalyzedCommit: lastAnalyzedCommitFromContext,
                commentResults: [],
            };
        }
    }

    /**
     * Findings of `single-comment` custom agents, stored beside the file
     * suggestions with the delivery of the PR-level comment that carried
     * them, so the implementation check judges each one (#2964).
     */
    private singleCommentFindingsToSave(
        context: CodeReviewPipelineContext,
    ): Partial<CodeSuggestion>[] {
        return storedSingleCommentFindings(
            context.singleCommentFindings ?? [],
            context.prLevelCommentResults,
        ).map((s) =>
            s.id ? s : { ...s, id: this.pullRequestService.newSuggestionId() },
        );
    }

    private async savePullRequestSuggestions(
        organizationAndTeamData: OrganizationAndTeamData,
        pullRequest: { number: number },
        repository: Partial<Repository>,
        changedFiles: FileChange[],
        commentResults: CommentResult[],
        sortedPrioritizedSuggestions: Partial<CodeSuggestion>[],
        discardedSuggestions: Partial<CodeSuggestion>[],
        platformType: string,
        fileMetadata?: Map<string, any>,
        prCommits?: Commit[],
        heavy?: boolean,
        executionId?: string,
        singleCommentFindings: Partial<CodeSuggestion>[] = [],
    ): Promise<boolean> {
        const enrichedFiles = changedFiles.map((file) => {
            const metadata = fileMetadata?.get(file.filename);
            if (metadata) {
                return {
                    ...file,
                    reviewMode: metadata.reviewMode,
                    codeReviewModelUsed: metadata.codeReviewModelUsed,
                };
            }
            return file;
        });

        // Update status for originally prioritized suggestions based on comment results
        const suggestionsWithStatus =
            await this.suggestionService.verifyIfSuggestionsWereSent(
                organizationAndTeamData,
                pullRequest,
                sortedPrioritizedSuggestions,
                commentResults,
            );

        // Extract repriorized suggestions (fallback suggestions that were sent)
        // and remove them from discarded to avoid duplicate saves
        const { repriorizedSuggestions, filteredDiscardedSuggestions } =
            this.suggestionService.extractRepriorizedSuggestions(
                commentResults,
                discardedSuggestions,
            );

        // Combine original prioritized suggestions with repriorized ones
        const allPrioritizedSuggestions = stampExecution(
            [
                ...suggestionsWithStatus,
                ...repriorizedSuggestions,
                ...singleCommentFindings,
            ],
            executionId,
        );

        // Reutilizar commits do context (buscados no ValidateNewCommitsStage)
        const pullRequestCommits = prCommits || [];

        // Carry the heavy flag on the PR object so the persisted record reflects
        // how the LAST review ran.
        // `pullRequest` comes from the Immer-frozen pipeline context, so it
        // must be copied, not mutated — a direct `pullRequest.heavy = …`
        // threw "Cannot assign to read only property" here, which skipped
        // aggregateAndSaveDataStructure on EVERY review (comments posted,
        // zero suggestions ever persisted). Same failure class as the
        // `context.heavy` write fixed in agent-review.stage (#1522).
        const pullRequestWithHeavy = { ...pullRequest, heavy };

        // `null` when the save was skipped (too many files) or failed; a
        // rejected file write still returns the PR.
        let writeErrors = 0;
        const saved =
            await this.pullRequestService.aggregateAndSaveDataStructure(
                pullRequestWithHeavy,
                repository,
                enrichedFiles,
                allPrioritizedSuggestions,
                stampExecution(filteredDiscardedSuggestions, executionId),
                platformType,
                organizationAndTeamData,
                pullRequestCommits as unknown as ICommit[],
                undefined,
                // `pullRequest` is the PR as the review found it: a close or merge
                // processed while the review ran stays.
                {
                    keepStoredState: true,
                    onWriteErrors: (count) => {
                        writeErrors += count;
                    },
                },
            );
        return !!saved && writeErrors === 0;
    }
}
