import { BasePipelineStage } from '@libs/core/infrastructure/pipeline/abstracts/base-stage.abstract';
import { Inject, Injectable } from '@nestjs/common';
import { StageVisibility } from '@libs/core/infrastructure/pipeline/enums/stage-visibility.enum';
import {
    COMMENT_MANAGER_SERVICE_TOKEN,
    ICommentManagerService,
} from '@libs/code-review/domain/contracts/CommentManagerService.contract';
import { createLogger } from '@libs/core/log/logger';
import { PlatformType } from '@libs/core/domain/enums';
import { PullRequestMessageStatus } from '@libs/core/infrastructure/config/types/general/pullRequestMessages.type';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { INITIAL_COMMENT_STAGE_NAME } from '../constants/error-reasons';

@Injectable()
export class InitialCommentStage extends BasePipelineStage<CodeReviewPipelineContext> {
    stageName = INITIAL_COMMENT_STAGE_NAME;
    readonly label = 'Preparing Initial Feedback';
    readonly visibility = StageVisibility.PRIMARY;
    // The review runs without it. The end of the review posts its result in a
    // comment of its own and then drops this error; when that fails too, the
    // review does not count as a success.
    readonly errorSeverity = 'partial' as const;

    private readonly logger = createLogger(InitialCommentStage.name);

    constructor(
        @Inject(COMMENT_MANAGER_SERVICE_TOKEN)
        private commentManagerService: ICommentManagerService,
    ) {
        super();
    }

    protected async executeStage(
        context: CodeReviewPipelineContext,
    ): Promise<CodeReviewPipelineContext> {
        const pullRequestMessagesConfig = context.pullRequestMessagesConfig;

        if (
            context.lastExecution &&
            context.platformType === PlatformType.GITHUB
        ) {
            this.logger.log({
                message: `Minimizing previous review comment for subsequent review on PR#${context.pullRequest.number}`,
                context: this.stageName,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    prNumber: context.pullRequest.number,
                    repository: context.repository.name,
                    // Where the comment is, not what the run decided: the run
                    // also carries risk and the model's eligibility text.
                    lastExecution: {
                        commentId: context.lastExecution.commentId,
                        noteId: context.lastExecution.noteId,
                        threadId: context.lastExecution.threadId,
                        lastAnalyzedCommit:
                            context.lastExecution.lastAnalyzedCommit,
                    },
                },
            });

            try {
                await this.commentManagerService.minimizeLastReviewComment(
                    context.organizationAndTeamData,
                    context.pullRequest.number,
                    context.repository,
                    context.platformType,
                );
            } catch (error) {
                this.logger.warn({
                    message: `Failed to minimize previous review comment for PR#${context.pullRequest.number}, continuing with new review`,
                    context: this.stageName,
                    error: error.message,
                    metadata: {
                        organizationAndTeamData:
                            context.organizationAndTeamData,
                        prNumber: context.pullRequest.number,
                    },
                });
            }
        }

        const startReviewMessage =
            pullRequestMessagesConfig?.startReviewMessage;

        if (
            startReviewMessage?.status === PullRequestMessageStatus.OFF ||
            startReviewMessage?.status === PullRequestMessageStatus.INACTIVE
        ) {
            this.logger.log({
                message: `Skipping initial comment for PR#${context.pullRequest.number} because start review message is off or inactive`,
                context: this.stageName,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    prNumber: context.pullRequest.number,
                    repository: context.repository.name,
                    status: startReviewMessage.status,
                },
            });

            return this.updateContext(context, (draft) => {
                draft.pullRequestMessagesConfig = pullRequestMessagesConfig;
            });
        }

        if (
            startReviewMessage?.status ===
                PullRequestMessageStatus.ONLY_WHEN_OPENED &&
            context.lastExecution
        ) {
            this.logger.log({
                message: `Skipping initial comment for PR#${context.pullRequest.number} because it's a subsequent review (ONLY_WHEN_OPENED mode)`,
                context: this.stageName,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    prNumber: context.pullRequest.number,
                    repository: context.repository.name,
                    hasLastExecution: !!context.lastExecution,
                },
            });

            return this.updateContext(context, (draft) => {
                draft.pullRequestMessagesConfig = pullRequestMessagesConfig;
            });
        }

        // A partial run's note too, not only the last SUCCESS (#1721).
        const previous = context.previousStatusNote ?? context.lastExecution;
        const previousCommentId = Number(previous?.commentId);
        const previousNoteId = Number(previous?.noteId);
        // A later run with an opening-only end message never writes its
        // summary back. Reusing that note would erase the first run's summary.
        const previousGitlabNote =
            context.platformType === PlatformType.GITLAB &&
            pullRequestMessagesConfig?.endReviewMessage?.status !==
                PullRequestMessageStatus.ONLY_WHEN_OPENED &&
            !previous?.threadId &&
            Number.isSafeInteger(previousCommentId) &&
            previousCommentId > 0 &&
            previousCommentId === previousNoteId
                ? {
                      commentId: previousCommentId,
                      noteId: previousNoteId,
                  }
                : undefined;

        const result = await this.commentManagerService.createInitialComment(
            context.organizationAndTeamData,
            context.pullRequest.number,
            context.repository,
            context.changedFiles,
            context.codeReviewConfig?.languageResultPrompt ?? 'en-US',
            context.platformType,
            context.codeReviewConfig,
            pullRequestMessagesConfig,
            previousGitlabNote,
        );

        return this.updateContext(context, (draft) => {
            draft.initialCommentData = result;
        });
    }
}
