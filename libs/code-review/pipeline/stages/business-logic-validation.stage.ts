import { Inject, Injectable, Optional } from '@nestjs/common';

import { BusinessValidationService } from '@libs/agents/business-validation/business-validation.service';
import type { BusinessValidationOutcome } from '@libs/agents/business-validation/business-validation.types';
import { formatPullRequestDiff } from '@libs/agents/business-validation/pull-request-diff';
import { RERUN_COMMAND } from '@libs/agents/business-validation/render';
import { referenceLabel } from '@libs/agents/business-validation/task-references';
import {
    type BusinessLogicConfig,
    resolveBusinessLogicSettings,
} from '@libs/agents/business-validation/settings';
import { BasePipelineStage } from '@libs/core/infrastructure/pipeline/abstracts/base-stage.abstract';
import { StageVisibility } from '@libs/core/infrastructure/pipeline/enums/stage-visibility.enum';
import { PipelineError } from '@libs/core/infrastructure/pipeline/interfaces/pipeline-context.interface';
import { createLogger } from '@libs/core/log/logger';
import { isBotUser } from '@libs/common/utils/bot-user';
import { isFileMatchingGlob } from '@libs/common/utils/glob-utils';
import { isBotAuthor } from '@libs/platform/application/use-cases/codeManagement/implicit-reply';
import { BusinessLogicPublisher } from '@libs/platform/application/services/business-logic-publisher.service';
import {
    type IPullRequestManagerService,
    PULL_REQUEST_MANAGER_SERVICE_TOKEN,
} from '@libs/code-review/domain/contracts/PullRequestManagerService.contract';

import { reviewsOnlyIgnoredFiles } from '@libs/code-review/infrastructure/agents/custom-agents/custom-agent-scope';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import {
    BUSINESS_LOGIC_SETTLE_STAGE,
    BUSINESS_LOGIC_STAGE,
    PendingBusinessLogicValidations,
    type SettledValidation,
} from './business-logic-pending-validations';

/**
 * Checks the PR against the task it references, through BusinessValidationService,
 * and puts the outcome on the PR through BusinessLogicPublisher.
 *
 * The review posts only what the author can act on: the verdict, a task too
 * thin to judge, or a reference that looks like a typo. Everything else (no
 * task referenced, a tracker that can't read it, a tracker that is down) is
 * silent on the PR: the check says "skipped" and the run records why.
 *
 * Automatic validation runs on the first review, then only on request
 * (#1812), unless the team chose to re-check each push while the last check
 * failed, or every push. `@kody -v business-logic` and `@kody review --force`
 * re-run it on demand.
 * A re-run edits the same comment.
 *
 * It runs beside the review (#2747): this stage starts the validation, which
 * publishes its own comment and check, and the review goes on.
 * AwaitBusinessLogicValidationStage, before the PR-level comments, hands the
 * review its outcome. The review waits only for what the validation takes
 * beyond it.
 */
@Injectable()
export class BusinessLogicValidationStage extends BasePipelineStage<CodeReviewPipelineContext> {
    private readonly logger = createLogger(BusinessLogicValidationStage.name);
    readonly stageName = BUSINESS_LOGIC_STAGE;
    readonly label = 'Validating Business Logic';
    readonly visibility = StageVisibility.PRIMARY;
    readonly errorSeverity = 'partial' as const;

    // The whole check, when the service can't say: the judge's 5 min, then
    // the gap checks. Beside the review, a long limit costs little.
    private static readonly DEFAULT_TIMEOUT_MS = 600_000;
    /** How long past its limit the review waits for a validation to publish. */
    private static readonly SETTLE_GRACE_MS = 5 * 60_000;
    constructor(
        private readonly businessValidationService: BusinessValidationService,
        private readonly publisher: BusinessLogicPublisher,
        @Optional()
        @Inject(PULL_REQUEST_MANAGER_SERVICE_TOKEN)
        private readonly pullRequests?: IPullRequestManagerService,
        /** Validations this worker started beside its reviews (#2747). */
        @Optional()
        private readonly pending: PendingBusinessLogicValidations = new PendingBusinessLogicValidations(),
    ) {
        super();
    }

    protected async executeStage(
        context: CodeReviewPipelineContext,
    ): Promise<CodeReviewPipelineContext> {
        // IMPORTANT: do NOT mutate context.statusInfo from this stage. The
        // executor treats SKIPPED as "abort the pipeline"; the outcome travels
        // in businessLogicOutcome instead.
        const skip = await this.evaluateSkip(context);
        if (skip) {
            return this.skipped(context, skip.reason, skip.message);
        }

        const id = this.pending.add((gaveUp) =>
            this.validateAndPublish(context, gaveUp),
        );
        return this.updateContext(context, (draft) => {
            draft.businessLogicPendingId = id;
            draft.businessLogicOutcome = {
                kind: 'pending',
                message: 'Checking the pull request against its task.',
            };
        });
    }

    /**
     * The outcome of the validation this review started, once it ends. A
     * review that started none (skipped, or the option is off) passes as is.
     */
    async settle(
        context: CodeReviewPipelineContext,
    ): Promise<CodeReviewPipelineContext> {
        const id = context.businessLogicPendingId;
        if (!id) {
            return context;
        }
        const settled: SettledValidation = (await this.pending.take(id, {
            // The validation's own limit covers the judge; this also bounds
            // the diff read and the publish, which run outside it.
            waitAtMostMs:
                this.timeLimitMs() +
                BusinessLogicValidationStage.SETTLE_GRACE_MS,
        })) ?? {
            failed: new Error(
                'The business logic validation this review started was not found',
            ),
        };
        if ('failed' in settled) {
            const message = settled.failed.message;
            const pipelineError: PipelineError = {
                stage: this.stageName,
                substage: 'BusinessValidationService',
                error: settled.failed,
                // A side check failing leaves the review complete: partial,
                // never critical (a missing severity reads as critical).
                severity: 'partial',
                metadata: { prNumber: context.pullRequest?.number },
            };
            return this.updateContext(context, (draft) => {
                draft.businessLogicPendingId = undefined;
                draft.businessLogicResults = [];
                draft.errors.push(pipelineError);
                draft.businessLogicOutcome = {
                    kind: 'error',
                    message: `Business logic validation failed: ${message}`,
                };
            });
        }
        return this.applyOutcome(
            this.updateContext(context, (draft) => {
                draft.businessLogicPendingId = undefined;
            }),
            settled.published,
        );
    }

    /** Validates the PR and puts the outcome on it. Never throws: a failure is returned. */
    private async validateAndPublish(
        context: CodeReviewPipelineContext,
        gaveUp?: AbortSignal,
    ): Promise<SettledValidation> {
        const explicitRun = context.origin === 'command-force';
        const settings = this.settingsOf(context);
        const rerun = !explicitRun && this.wasAlreadyValidated(context);
        // Stops the tracker reads, the judge and the gap checks when the
        // stage gives up, so a timeout ends the spend too.
        const stop = new AbortController();
        // The review stopped waiting: end the spend, and publish nothing it
        // no longer reads (a newer re-check may already be on the PR).
        gaveUp?.addEventListener('abort', () => stop.abort(), { once: true });
        try {
            const request = {
                door: explicitRun ? ('force' as const) : ('auto' as const),
                organizationAndTeamData: context.organizationAndTeamData,
                repository: {
                    id: String(context.repository.id),
                    name: context.repository.name,
                    fullName: context.repository.fullName,
                },
                pullRequest: {
                    number: context.pullRequest.number,
                    title: context.pullRequest.title,
                    body: context.pullRequest.body,
                    headRef: context.pullRequest.head?.ref,
                    baseRef: context.pullRequest.base?.ref,
                    authorIsBot: authorIsBot(context.pullRequest.user),
                },
                platformType: context.platformType,
                diff: formatPullRequestDiff(
                    await this.wholePullRequest(context),
                ),
                // Per-repo/directory model override resolved by ValidateConfigStage.
                byokModel: context.codeReviewConfig?.byokModel,
                byokModelId: context.codeReviewConfig?.byokModelId,
                settings,
                signal: stop.signal,
            };
            const result = await this.withTimeout(
                this.businessValidationService.validate(
                    this.publisher.withRepository(request),
                ),
                stop,
            );
            if (gaveUp?.aborted) {
                return {
                    failed: new Error(
                        'The review stopped waiting for the business logic validation, so its result was not published',
                    ),
                };
            }
            const published = await this.publisher.publish({
                request,
                result,
                settings,
                headSha: context.pullRequest.head?.sha,
                trigger: explicitRun ? 'force' : rerun ? 'push' : 'auto',
                commits: (context.prAllCommits ?? context.prCommits ?? []).map(
                    (c) => ({
                        message: c.commit?.message ?? '',
                        authorName: c.commit?.author?.name,
                        authorEmail: c.commit?.author?.email,
                    }),
                ),
                authorLogin: context.pullRequest.user?.login,
            });
            return { published: published.outcome };
        } catch (error) {
            const message =
                error instanceof Error ? error.message : String(error);
            this.logger.error({
                message: `[BUSINESS-LOGIC] Validation failed for PR#${context.pullRequest?.number}: ${message}`,
                context: this.stageName,
                error,
                metadata: {
                    organizationId:
                        context.organizationAndTeamData?.organizationId,
                    teamId: context.organizationAndTeamData?.teamId,
                    repositoryId: context.repository?.id,
                    prNumber: context.pullRequest?.number,
                },
            });
            return {
                failed: error instanceof Error ? error : new Error(message),
            };
        }
    }

    /**
     * The task is judged against the whole PR. After a push the review reads
     * only the files since its last commit, and after a rebase only what the
     * rebase changed; judged on those, everything the earlier commits
     * delivered would read as missing.
     */
    private async wholePullRequest(context: CodeReviewPipelineContext) {
        const incremental =
            !context.pipelineMetadata?.forceFullRerun &&
            (!!context.lastExecution?.lastAnalyzedCommit ||
                !!context.rebaseInterdiffFiles);
        if (!incremental || !this.pullRequests) {
            return context.changedFiles;
        }
        try {
            const files = await this.pullRequests.getChangedFilesMetadata(
                context.organizationAndTeamData,
                context.repository,
                context.pullRequest,
            );
            // The same files the review reads: not what the team ignores,
            // not deleted ones.
            const ignorePaths = context.codeReviewConfig?.ignorePaths ?? [];
            const reviewed = (files ?? []).filter(
                (file) =>
                    file.status !== 'removed' &&
                    !isFileMatchingGlob(file.filename, ignorePaths),
            );
            return reviewed.length ? reviewed : context.changedFiles;
        } catch (error) {
            this.logger.warn({
                message: `[BUSINESS-LOGIC] Could not read the whole diff of PR#${context.pullRequest?.number}; judging the files of this push`,
                context: this.stageName,
                error,
            });
            return context.changedFiles;
        }
    }

    private settingsOf(context: CodeReviewPipelineContext) {
        return resolveBusinessLogicSettings(
            (
                context.codeReviewConfig as {
                    businessLogic?: BusinessLogicConfig;
                }
            )?.businessLogic,
        );
    }

    /** The outcome as the review records it. The PR comment and check were already written. */
    private applyOutcome(
        context: CodeReviewPipelineContext,
        outcome: BusinessValidationOutcome,
    ): CodeReviewPipelineContext {
        if (outcome.kind === 'skipped') {
            return this.skipped(
                context,
                outcome.reason,
                `Skipped: ${outcome.reason.replace(/_/g, ' ')}.`,
            );
        }
        const validatedAt = new Date().toISOString();
        return this.updateContext(context, (draft) => {
            draft.businessLogicResults = [];
            draft.businessLogicValidatedAt = validatedAt;
            switch (outcome.kind) {
                case 'task_too_thin':
                    draft.businessLogicOutcome = {
                        kind: 'skipped',
                        reason: 'weak_task_context',
                        message: `Skipped: ${outcome.tasks.map((t) => t.id).join(', ')} has too little to validate against.`,
                    };
                    break;
                case 'task_missing':
                    draft.businessLogicOutcome = outcome.required
                        ? {
                              kind: 'gap_found',
                              message: `${outcome.references.map(referenceLabel).join(', ')} doesn't exist in ${outcome.tracker}, and this repository asks for a task.`,
                          }
                        : {
                              kind: 'skipped',
                              reason: 'task_missing',
                              message: `Skipped: ${outcome.references.map(referenceLabel).join(', ')} doesn't exist in ${outcome.tracker}.`,
                          };
                    break;
                case 'task_required':
                    draft.businessLogicOutcome = {
                        kind: 'gap_found',
                        message:
                            'No task found, and this repository asks for one.',
                    };
                    break;
                case 'validated': {
                    // The verdict decides; the report's wording never does (#2019).
                    const ids = outcome.checks.map((c) => c.task.id).join(', ');
                    draft.businessLogicOutcome = outcome.passed
                        ? { kind: 'success', message: `PR aligns with ${ids}.` }
                        : {
                              kind: 'gap_found',
                              message:
                                  'Business logic gap detected — see PR-level comment.',
                          };
                    break;
                }
            }
        });
    }

    private async evaluateSkip(
        context: CodeReviewPipelineContext,
    ): Promise<{ reason: string; message: string } | null> {
        if (!context?.organizationAndTeamData) {
            return {
                reason: 'missing_org',
                message: 'Missing organization context.',
            };
        }
        if (!context?.pullRequest?.number) {
            return {
                reason: 'missing_pr',
                message: 'Missing pull request data.',
            };
        }
        if (!context?.repository?.id) {
            return {
                reason: 'missing_repo',
                message: 'Missing repository data.',
            };
        }
        if (!context.codeReviewConfig?.reviewOptions?.business_logic) {
            return {
                reason: 'option_off',
                message:
                    'Business logic validation is disabled in the code review configuration.',
            };
        }
        if (reviewsOnlyIgnoredFiles(context)) {
            return {
                reason: 'no_reviewed_files',
                message:
                    'Every changed file is ignored; only custom agents review this pull request.',
            };
        }
        // `@kody review --force` revalidates a PR that already got a message,
        // and so does a push, while the last check failed or on every push
        // when the team asked for that. `forceFullRerun` is NOT that signal: a
        // force-push and a retried partial review both set it.
        if (
            context.origin !== 'command-force' &&
            this.wasAlreadyValidated(context) &&
            !(await this.recheckThisPush(context))
        ) {
            return {
                reason: 'already_validated',
                message: `Business logic was already validated for this pull request. Run \`${RERUN_COMMAND}\` to validate it again.`,
            };
        }
        return null;
    }

    private async recheckThisPush(
        context: CodeReviewPipelineContext,
    ): Promise<boolean> {
        switch (this.settingsOf(context).recheckOn) {
            case 'push':
                return true;
            case 'request':
                return false;
            default:
                return this.publisher.lastVerdictFailed({
                    organizationId:
                        context.organizationAndTeamData.organizationId,
                    repositoryId: String(context.repository.id),
                    pullRequestNumber: context.pullRequest.number,
                });
        }
    }

    /**
     * Validation is one-shot per PR. Releases before this recorded a hash of
     * the PR body instead; any such hash counts as "already validated".
     */
    private wasAlreadyValidated(context: CodeReviewPipelineContext): boolean {
        const lastExecution = context.pipelineMetadata?.lastExecution as
            | { businessLogicValidatedAt?: string; businessLogicHash?: string }
            | undefined;
        return Boolean(
            lastExecution?.businessLogicValidatedAt ||
            lastExecution?.businessLogicHash,
        );
    }

    private skipped(
        context: CodeReviewPipelineContext,
        reason: string,
        message: string,
    ): CodeReviewPipelineContext {
        this.logger.log({
            message: `[BUSINESS-LOGIC] Skipped (${reason}): ${message.replace(/^Skipped: /, '')}`,
            context: this.stageName,
            metadata: {
                organizationId: context.organizationAndTeamData?.organizationId,
                prNumber: context.pullRequest?.number,
                reason,
            },
        });
        return this.updateContext(context, (draft) => {
            draft.businessLogicResults = [];
            draft.businessLogicOutcome = { kind: 'skipped', reason, message };
        });
    }

    private timeLimitMs(): number {
        return (
            this.businessValidationService.timeLimitMs?.() ??
            BusinessLogicValidationStage.DEFAULT_TIMEOUT_MS
        );
    }

    private async withTimeout<T>(
        promise: Promise<T>,
        stop: AbortController,
    ): Promise<T> {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                stop.abort();
                reject(new Error('BusinessLogicValidation timeout'));
            }, this.timeLimitMs());
        });
        try {
            return await Promise.race([promise, timeout]);
        } finally {
            clearTimeout(timer);
        }
    }
}

/** Dependabot, Renovate, an app or a token user, as each platform names them. */
function authorIsBot(
    user:
        | { login?: string; username?: string; type?: string; bot?: boolean }
        | undefined,
): boolean {
    const login = user?.login ?? user?.username;
    return (
        isBotUser(login) ||
        isBotAuthor({ login, type: user?.type, bot: user?.bot })
    );
}

/**
 * Hands the review the outcome of the validation BusinessLogicValidationStage
 * started (#2747). It sits before the PR-level comments: by then the review's
 * analysis is done, and it waits only for what the validation takes beyond it.
 * The observer logs it as BusinessLogicValidationStage, the one row the PR's
 * timeline shows for business logic.
 */
@Injectable()
export class AwaitBusinessLogicValidationStage extends BasePipelineStage<CodeReviewPipelineContext> {
    readonly stageName = BUSINESS_LOGIC_SETTLE_STAGE;
    readonly label = 'Validating Business Logic';
    readonly visibility = StageVisibility.PRIMARY;
    readonly errorSeverity = 'partial' as const;

    constructor(private readonly validation: BusinessLogicValidationStage) {
        super();
    }

    protected executeStage(
        context: CodeReviewPipelineContext,
    ): Promise<CodeReviewPipelineContext> {
        return this.validation.settle(context);
    }
}
