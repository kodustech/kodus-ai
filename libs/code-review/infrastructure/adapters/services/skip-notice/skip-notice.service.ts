import { Inject, Injectable } from '@nestjs/common';

import {
    AUTOMATION_EXECUTION_SERVICE_TOKEN,
    IAutomationExecutionService,
} from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import {
    CODE_BASE_CONFIG_SERVICE_TOKEN,
    ICodeBaseConfigService,
} from '@libs/code-review/domain/contracts/CodeBaseConfigService.contract';
import {
    IPullRequestManagerService,
    PULL_REQUEST_MANAGER_SERVICE_TOKEN,
} from '@libs/code-review/domain/contracts/PullRequestManagerService.contract';
import { SkipReason } from '@libs/code-review/pipeline/constants/skip-reason';
import { PlatformType } from '@libs/core/domain/enums';
import { createLogger } from '@libs/core/log/logger';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';

import { SkipNoticeContext, skipNoticeBody } from './skip-notices';

/** The `dataExecution` key an execution that posted a notice stores its reason under. */
export const SKIP_NOTICE_REASON_KEY = 'skipNoticeReason';

export type SkipNoticeOutcome =
    | { status: 'posted'; reason: SkipReason; postedAt: string }
    /** An earlier run of the PR already explained this reason. */
    | { status: 'already_posted' }
    /** The repository's settings turn skip feedback off. */
    | { status: 'silenced' }
    /** The settings could not be read: nothing is posted, the next run tries again. */
    | { status: 'held' }
    | { status: 'failed' };

/**
 * Tells a PR why Kody skipped its review (#2089): once per reason for
 * automatic runs, every time for a review command, which someone is waiting
 * on. The caller has already applied the run's own feedback settings; a skip
 * decided before the review loaded its config reads them here first.
 */
@Injectable()
export class SkipNoticeService {
    private readonly logger = createLogger(SkipNoticeService.name);

    constructor(
        private readonly codeManagementService: CodeManagementService,
        @Inject(AUTOMATION_EXECUTION_SERVICE_TOKEN)
        private readonly automationExecutionService: IAutomationExecutionService,
        @Inject(CODE_BASE_CONFIG_SERVICE_TOKEN)
        private readonly codeBaseConfigService: ICodeBaseConfigService,
        @Inject(PULL_REQUEST_MANAGER_SERVICE_TOKEN)
        private readonly pullRequestManagerService: IPullRequestManagerService,
    ) {}

    async notify(
        context: SkipNoticeContext,
        reason: SkipReason,
    ): Promise<SkipNoticeOutcome> {
        const metadata = this.logMetadata(context, reason);
        const isCommand = Boolean(context.origin?.startsWith('command'));

        // Read before the earlier-notice check: settings changed since that
        // notice still silence the 👀 the handler would add.
        if (!context.codeReviewConfig) {
            let settings: Awaited<
                ReturnType<ICodeBaseConfigService['getSkipFeedbackSettings']>
            >;
            try {
                const files =
                    await this.pullRequestManagerService.getChangedFilesMetadata(
                        context.organizationAndTeamData,
                        context.repository,
                        context.pullRequest,
                    );
                settings =
                    await this.codeBaseConfigService.getSkipFeedbackSettings(
                        context.organizationAndTeamData,
                        {
                            id: context.repository.id,
                            name: context.repository.name,
                        },
                        files ?? [],
                    );
            } catch (error) {
                this.logger.warn({
                    message:
                        'Skip feedback held until the next run: the repository settings could not be read',
                    context: SkipNoticeService.name,
                    error,
                    metadata,
                });
                return { status: 'held' };
            }

            if (
                settings?.showStatusFeedback === false ||
                settings?.automatedReviewActive === false
            ) {
                this.logger.log({
                    message:
                        'Skip notice not posted: the repository silences skip feedback',
                    context: SkipNoticeService.name,
                    metadata: {
                        ...metadata,
                        showStatusFeedback: settings.showStatusFeedback,
                        automatedReviewActive: settings.automatedReviewActive,
                    },
                });
                return { status: 'silenced' };
            }
        }

        if (!isCommand && (await this.alreadyPosted(context, reason))) {
            this.logger.log({
                message: 'Skip notice already on the PR for this reason',
                context: SkipNoticeService.name,
                metadata,
            });
            return { status: 'already_posted' };
        }

        try {
            const posted = await this.post(context, reason);
            if (!posted) {
                this.logger.warn({
                    message: 'The platform did not take the skip notice',
                    context: SkipNoticeService.name,
                    metadata,
                });
                return { status: 'failed' };
            }
        } catch (error) {
            this.logger.error({
                message: 'Error posting the skip notice on the PR',
                context: SkipNoticeService.name,
                error,
                metadata,
            });
            return { status: 'failed' };
        }

        this.logger.log({
            message: 'Skip notice posted on the PR',
            context: SkipNoticeService.name,
            metadata,
        });
        return { status: 'posted', reason, postedAt: new Date().toISOString() };
    }

    private async alreadyPosted(
        context: SkipNoticeContext,
        reason: SkipReason,
    ): Promise<boolean> {
        const { teamAutomationId, repository, pullRequest } = context;
        if (!teamAutomationId || !repository?.id || !pullRequest?.number) {
            return false;
        }

        try {
            return await this.automationExecutionService.hasPullRequestExecutionWithDataValue(
                {
                    teamAutomationId,
                    repositoryId: repository.id,
                    pullRequestNumber: pullRequest.number,
                    key: SKIP_NOTICE_REASON_KEY,
                    value: reason,
                },
            );
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not check for an earlier skip notice on the PR, posting it',
                context: SkipNoticeService.name,
                error,
                metadata: this.logMetadata(context, reason),
            });
            return false;
        }
    }

    private async post(
        context: SkipNoticeContext,
        reason: SkipReason,
    ): Promise<unknown> {
        const {
            organizationAndTeamData,
            repository,
            pullRequest,
            platformType,
            triggerCommentId,
        } = context;
        const target = {
            organizationAndTeamData,
            repository,
            prNumber: pullRequest.number,
            body: skipNoticeBody(reason, context),
        };

        // Bitbucket answers a command in its thread, as its 👀 reply does.
        if (triggerCommentId && platformType === PlatformType.BITBUCKET) {
            return this.codeManagementService.createResponseToComment({
                ...target,
                inReplyToId:
                    typeof triggerCommentId === 'string'
                        ? parseInt(triggerCommentId, 10) || triggerCommentId
                        : triggerCommentId,
            });
        }

        return this.codeManagementService.createIssueComment(target);
    }

    private logMetadata(context: SkipNoticeContext, reason: SkipReason) {
        return {
            organizationId: context.organizationAndTeamData?.organizationId,
            teamId: context.organizationAndTeamData?.teamId,
            repositoryId: context.repository?.id,
            prNumber: context.pullRequest?.number,
            platformType: context.platformType,
            reason,
            origin: context.origin,
        };
    }
}
