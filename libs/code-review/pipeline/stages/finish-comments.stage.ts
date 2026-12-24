import { formatHeavyLensesNotices } from '@libs/code-review/infrastructure/agents/engine/review-warnings';
import {
    ultraDegradedNotice,
    ultraFallbackInfoLine,
} from '@libs/ee/ultra-review/ultra-review-messages';
import { KODY_RULES_REUSED_LINE } from '../services/kody-rules-reuse.service';
import { reviewsOnlyIgnoredFiles } from '@libs/code-review/infrastructure/agents/custom-agents/custom-agent-scope';
import { Injectable, Inject } from '@nestjs/common';
import {
    COMMENT_MANAGER_SERVICE_TOKEN,
    ICommentManagerService,
    type StatusCommentIds,
} from '@libs/code-review/domain/contracts/CommentManagerService.contract';
import {
    PULL_REQUEST_MANAGER_SERVICE_TOKEN,
    IPullRequestManagerService,
} from '@libs/code-review/domain/contracts/PullRequestManagerService.contract';
import { createLogger } from '@libs/core/log/logger';
import { PullRequestMessageStatus } from '@libs/core/infrastructure/config/types/general/pullRequestMessages.type';
import {
    BehaviourForNewCommits,
    FileChange,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import {
    extractHttpStatus,
    getClassification,
    LlmErrorCategory,
    llmErrorLogLevel,
} from '@libs/llm/error-classifier';
import { BasePipelineStage } from '@libs/core/infrastructure/pipeline/abstracts/base-stage.abstract';
import { StageVisibility } from '@libs/core/infrastructure/pipeline/enums/stage-visibility.enum';
import {
    CodeReviewPipelineContext,
    resolvedModel,
    resolvedProvider,
} from '../context/code-review-pipeline.context';
import { buildReviewErrorMessage } from '@libs/llm/review-error-diagnostics';
import { failedPrimaryReviewers } from './primary-review-agents';
import { PipelineError } from '@libs/core/infrastructure/pipeline/interfaces/pipeline-context.interface';
import { formatLinkedReposSummaryLine } from '@libs/ee/linked-repositories';
import { PostTracePrCommentUseCase } from '@libs/cli-review/application/use-cases/post-trace-pr-comment.use-case';
import { resolveBusinessLogicSettings } from '@libs/agents/business-validation/settings';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { retryWithBackoff } from '@libs/common/utils/polling';
import { fitPRDescription } from '@libs/code-review/utils/fit-pr-description';
import {
    is429Error,
    isTransientFetchError,
} from '@libs/core/infrastructure/http/rate-limit-retry';

/**
 * `metadata.reason` tag on the `PipelineError` pushed below when
 * `generateSummaryPR` fails. Shared with `RequestChangesOrApproveStage`
 * (finish-process-review.stage.ts), which excludes it from the auto-approve
 * gate: by the time this stage runs, the real review output (PR-level + line
 * comments) has already posted (pipeline order: createPrLevelComments ->
 * createFileComments -> aggregateResults -> HERE -> requestChangesOrApprove),
 * so a summary-only failure has nothing to do with whether the review itself
 * is trustworthy. #1844.
 */
import {
    INITIAL_COMMENT_STAGE_NAME,
    SUMMARY_GENERATION_FAILED_REASON,
} from '../constants/error-reasons';
import { riskNoAccessLine } from '@libs/code-review/domain/risk/risk-assessment';
import { prRiskDescriptionKey } from '@libs/code-review/domain/risk/risk-configuration';

/** The steps of the PR summary: read the PR and its changes, ask the model, write it to the PR. */
type SummaryStep = 'collect' | 'generate' | 'publish' | 'confirm';

const SUMMARY_STEP_FAILURE: Record<SummaryStep, string> = {
    collect: 'Failed to read the pull request for the summary',
    generate: 'Failed to generate summary',
    publish: 'Failed to publish summary to the pull request',
    confirm: 'Could not confirm the published summary',
};

/**
 * What the final comment says when the summary is missing (#1844 QA): the
 * review itself completed, so without this line a clean run read "No issues
 * were found" while the PR description stayed without its summary. A failed
 * confirmation says nothing: the summary was written.
 */
const SUMMARY_MISSING_LINE: Partial<Record<SummaryStep, string>> = {
    collect:
        '> PR summary: not generated, since the pull request could not be read.',
    generate:
        '> PR summary: not generated, so the description was left as it was.',
    publish:
        '> PR summary: generated, but it could not be written to the pull request description.',
};

class SummaryPrUnavailableError extends Error {
    constructor() {
        super('The current pull request could not be read for the summary.');
    }
}

/** Most adapters catch their own errors and return null for a comment they could not post. */
class UltraNoticeNotPostedError extends Error {
    constructor() {
        super('The code host did not take the Ultra review notice.');
    }
}

/** A 429, a 5xx or a dropped connection: the same read may succeed a moment later. */
function isTransientCodeHostError(error: unknown): boolean {
    const status = extractHttpStatus(error);
    return (
        error instanceof SummaryPrUnavailableError ||
        error instanceof UltraNoticeNotPostedError ||
        is429Error(error) ||
        (status !== undefined && status >= 500) ||
        isTransientFetchError(error)
    );
}

const isStartCommentError = (error: PipelineError): boolean =>
    error?.stage === INITIAL_COMMENT_STAGE_NAME;

@Injectable()
export class UpdateCommentsAndGenerateSummaryStage extends BasePipelineStage<CodeReviewPipelineContext> {
    readonly stageName = 'UpdateCommentsAndGenerateSummaryStage';
    readonly label = 'Generating Summary';
    readonly visibility = StageVisibility.PRIMARY;

    private readonly logger = createLogger(
        UpdateCommentsAndGenerateSummaryStage.name,
    );

    constructor(
        @Inject(COMMENT_MANAGER_SERVICE_TOKEN)
        private readonly commentManagerService: ICommentManagerService,
        @Inject(PULL_REQUEST_MANAGER_SERVICE_TOKEN)
        private readonly pullRequestManagerService: IPullRequestManagerService,
        private readonly postTracePrCommentUseCase: PostTracePrCommentUseCase,
        private readonly codeManagementService: CodeManagementService,
    ) {
        super();
    }

    /**
     * The sticky comment carrying the reasoning behind the change.
     *
     * Posted once and edited in place on every later run, and skipped entirely
     * when the PR has no recorded decisions.
     */
    private async postTraceComment(
        context: CodeReviewPipelineContext,
    ): Promise<void> {
        if (!context.traceDecisions?.length) {
            return;
        }

        const outcome = await this.postTracePrCommentUseCase.execute({
            organizationAndTeamData: context.organizationAndTeamData,
            prNumber: context.pullRequest.number,
            repository: context.repository,
            decisions: context.traceDecisions,
            platformType: context.platformType,
        });

        this.logger.log({
            message: `Kodus Trace comment ${outcome.action} on PR#${context.pullRequest.number}`,
            context: this.stageName,
            metadata: {
                organizationAndTeamData: context.organizationAndTeamData,
                prNumber: context.pullRequest.number,
                outcome,
            },
        });
    }

    private readSummaryPullRequest(
        request: Parameters<CodeManagementService['getPullRequestByNumber']>[0],
        normalized: boolean,
    ) {
        return retryWithBackoff(
            async () => {
                const pr = normalized
                    ? await this.codeManagementService.getPullRequest(request)
                    : await this.codeManagementService.getPullRequestByNumber(
                          request,
                      );
                // Normalized adapters return null for transport failures too.
                // Retry without confusing an unreadable PR with a changed PR.
                if (normalized && !pr) throw new SummaryPrUnavailableError();
                return pr;
            },
            { maxAttempts: 3, shouldRetry: isTransientCodeHostError },
        );
    }

    /**
     * A refused start comment costs nothing once the result is on the PR, or
     * when the team turned the result comment off, and an error left here would
     * make the next push read the whole PR again. The stage log and the error
     * log keep the failure. A result that could not be posted throws before
     * this point.
     */
    protected async executeStage(
        context: CodeReviewPipelineContext,
    ): Promise<CodeReviewPipelineContext> {
        const finished = await this.publishResult(context);
        if (!finished.errors?.some(isStartCommentError)) return finished;

        this.logger.warn({
            message: `Review of PR#${context.pullRequest.number} finished without its start comment`,
            context: this.stageName,
            metadata: {
                organizationAndTeamData: context.organizationAndTeamData,
                prNumber: context.pullRequest.number,
                repositoryId: context.repository.id,
            },
        });
        return this.updateContext(finished, (draft) => {
            draft.errors = draft.errors.filter((e) => !isStartCommentError(e));
        });
    }

    /** A result posted in its own comment is the status comment the next run reuses. */
    private withStatusComment(
        context: CodeReviewPipelineContext,
        posted: StatusCommentIds | undefined,
    ): CodeReviewPipelineContext {
        if (!posted) return context;
        return this.updateContext(context, (draft) => {
            draft.initialCommentData = posted;
        });
    }

    private async publishResult(
        context: CodeReviewPipelineContext,
    ): Promise<CodeReviewPipelineContext> {
        const startCommentFailed = !!context.errors?.some(isStartCommentError);
        const {
            lastExecution,
            codeReviewConfig,
            repository,
            pullRequest,
            organizationAndTeamData,
            platformType,
            initialCommentData,
            lineComments,
        } = context;

        // An Ultra review that did not run as configured says so in a comment
        // of its own, whatever the final comment's settings: OFF, inactive or
        // only-when-opened cannot hide it, and custom messages cannot edit it.
        await this.postUltraReviewNotice(context);
        // One that needed its fallback and still ran as configured adds a
        // line to the final comment.
        const ultraInfoLine = context.ultra
            ? ultraFallbackInfoLine(context.ultra)
            : undefined;

        // A "failed" review (from the user's perspective) is one with a
        // critical pipeline error — main agent rejected, sandbox blew up,
        // validation aborted, etc. Partial failures (kody-rules agent,
        // pr-level comment posting, business-logic validation, etc.)
        // don't get the error variant of the message but DO get a short
        // generic notice appended explaining *why* auto-approve was
        // skipped — otherwise the user sees "review completed" + no
        // approval and assumes auto-approve is broken. Default severity
        // for a pushed error is 'critical' per PipelineErrorSeverity docs.
        // Computed as a closure, not a snapshot: the summary block below can
        // add an error of its own, and the end-review comment must reflect it.
        // Reading these once at stage entry meant a failed summary still
        // rendered "review completed" (#1568).
        //
        // A SUMMARY_GENERATION_FAILED_REASON error is excluded here too
        // (#1844): RequestChangesOrApproveStage no longer blocks auto-approve
        // on it alone, so the "...so auto-approval was skipped" notice would
        // be false for that case — an approved PR would ship a comment
        // claiming approval was skipped. Still counts toward `reviewFailed`/
        // `reviewHasPartialErrors` if it co-occurs with any OTHER error
        // (unfiltered elsewhere in `errors`), since that other failure is
        // real and does block approval.
        const classifyErrors = (ctx: CodeReviewPipelineContext) => {
            const errors = (ctx.errors ?? []).filter(
                (e) =>
                    e?.metadata?.reason !== SUMMARY_GENERATION_FAILED_REASON &&
                    !isStartCommentError(e),
            );
            const reviewFailed = errors.some(
                (e) => (e?.severity ?? 'critical') === 'critical',
            );
            return {
                reviewFailed,
                reviewHasPartialErrors:
                    !reviewFailed &&
                    errors.some((e) => e?.severity === 'partial'),
            };
        };

        // Optional team-authored guidance appended below Kody's default error
        // comment (issue #1452). Honored whenever the review failed and the
        // message has content — the presence of content is the switch (there is
        // no separate on/off toggle for the error message). Empty/unset content
        // leaves the default error comment unchanged. Inherits global →
        // repository → directory like the other custom messages (resolved into
        // pullRequestMessagesConfig upstream).
        const errorReviewMessageConfig =
            context.pullRequestMessagesConfig?.errorReviewMessage;
        const customMessageFor = (reviewFailed: boolean) =>
            reviewFailed && errorReviewMessageConfig?.content?.trim()
                ? errorReviewMessageConfig.content.trim()
                : undefined;

        const isCommitRun = Boolean(lastExecution);
        const commitBehaviour =
            codeReviewConfig?.summary?.behaviourForNewCommits ??
            BehaviourForNewCommits.NONE;

        // A review only custom agents ran on ignored files (#2172) has no
        // changes of its own to summarize.
        const shouldGenerateOrUpdateSummary =
            !reviewsOnlyIgnoredFiles(context) &&
            ((!isCommitRun && codeReviewConfig?.summary?.generatePRSummary) ||
                (isCommitRun &&
                    codeReviewConfig?.summary?.generatePRSummary &&
                    commitBehaviour !== BehaviourForNewCommits.NONE));

        if (
            !initialCommentData &&
            !startCommentFailed &&
            !context.pullRequestMessagesConfig?.startReviewMessage
        ) {
            this.logger.warn({
                message: `Missing initialCommentData for PR#${pullRequest.number}`,
                context: this.stageName,
            });
            return context;
        }

        let summaryMissingLine: string | undefined;
        if (shouldGenerateOrUpdateSummary) {
            // Which step of the summary failed. Only the model call may be
            // read as an LLM failure: the steps around it talk to the git
            // platform, and a 403 from it (no write access to the PR) is not
            // "the API key is invalid" (see describe-pipeline-error.ts).
            let summaryStep: SummaryStep = 'collect';

            try {
                this.logger.log({
                    message: `Generating summary for PR#${pullRequest.number}`,
                    context: this.stageName,
                    metadata: {
                        organizationAndTeamData,
                        prNumber: context.pullRequest.number,
                        repository: context.repository,
                    },
                });

                // For REPLACE on commit runs, fetch the full PR diff (base...head)
                // so the LLM generates a complete summary, not just incremental.
                const useFullDiff =
                    isCommitRun &&
                    commitBehaviour === BehaviourForNewCommits.REPLACE;

                let changedFiles: Partial<FileChange>[];

                if (useFullDiff) {
                    const fullDiffFiles =
                        await this.pullRequestManagerService.getChangedFilesMetadata(
                            organizationAndTeamData,
                            repository,
                            pullRequest,
                        );
                    changedFiles = fullDiffFiles.map((file) => ({
                        filename: file.filename,
                        patch: file.patch,
                        status: file.status,
                    }));
                } else {
                    changedFiles = context.changedFiles.map((file) => ({
                        filename: file.filename,
                        patch: file.patch,
                        status: file.status,
                    }));
                }

                // The description may have changed since the webhook, and the
                // summary keeps or replaces it. Read here, not inside the model
                // call, so a code-host failure is reported as one.
                const summaryRequest = {
                    organizationAndTeamData,
                    repository,
                    prNumber: pullRequest.number,
                };
                const currentPR = await this.readSummaryPullRequest(
                    summaryRequest,
                    context.riskAssessment?.status === 'assessed',
                );

                summaryStep = 'generate';

                const summaryPR =
                    await this.commentManagerService.generateSummaryPR(
                        {
                            ...pullRequest,
                            // Legacy raw reads can return null. Assessed PRs
                            // require a current snapshot before replacing human context.
                            body: currentPR ? currentPR.body : pullRequest.body,
                        },
                        repository,
                        changedFiles,
                        organizationAndTeamData,
                        codeReviewConfig.languageResultPrompt,
                        codeReviewConfig.summary,
                        // No byokConfig arg: generateSummaryPR owns its model
                        // resolution and routes by the `prSummary` task itself.
                        isCommitRun,
                        false,
                        context.externalPromptContext,
                        platformType,
                        lineComments,
                        context.prLevelCommentResults,
                        resolveBusinessLogicSettings(
                            codeReviewConfig.businessLogic,
                        ).taskIdPattern,
                    );

                summaryStep = 'publish';

                // A summary is Kody's own write, including replace mode. Bind
                // that known transformation only if the assessed human context
                // and both commits are still current immediately before it.
                const risk = context.riskAssessment;
                let expectedPublishedBodies: string[] | undefined;
                if (
                    summaryPR &&
                    risk?.status === 'assessed' &&
                    currentPR &&
                    risk.snapshot.descriptionKey ===
                        prRiskDescriptionKey(currentPR)
                ) {
                    const beforePublish = await this.readSummaryPullRequest(
                        summaryRequest,
                        true,
                    );
                    if (
                        beforePublish?.head?.sha === risk.snapshot.headSha &&
                        beforePublish?.base?.sha === risk.snapshot.baseSha &&
                        prRiskDescriptionKey(beforePublish) ===
                            risk.snapshot.descriptionKey
                    ) {
                        // Data Center preserves the body; other adapters may
                        // apply the shared size limit. Trust only these exact writes.
                        expectedPublishedBodies = [
                            summaryPR,
                            fitPRDescription(summaryPR, platformType),
                        ];
                    } else {
                        throw new Error(
                            'The PR changed while Kody was generating its summary.',
                        );
                    }
                }

                await this.commentManagerService.updateSummarizationInPR(
                    organizationAndTeamData,
                    pullRequest.number,
                    repository,
                    summaryPR,
                );
                if (
                    expectedPublishedBodies !== undefined &&
                    risk?.status === 'assessed'
                ) {
                    // Hosts may trim descriptions. Confirm the exact write and
                    // both refs before treating it as Kody's own transformation.
                    summaryStep = 'confirm';
                    const published = await this.readSummaryPullRequest(
                        summaryRequest,
                        true,
                    );
                    if (
                        published?.head?.sha === risk.snapshot.headSha &&
                        published?.base?.sha === risk.snapshot.baseSha &&
                        published.title === currentPR.title &&
                        expectedPublishedBodies.includes(published.body)
                    ) {
                        const publishedDescriptionKey =
                            prRiskDescriptionKey(published);
                        context = this.updateContext(context, (draft) => {
                            if (draft.riskAssessment?.status === 'assessed')
                                draft.riskAssessment.snapshot.descriptionKey =
                                    publishedDescriptionKey;
                        });
                    }
                }
            } catch (error) {
                // Terminal BYOK (suspended key / no credit) on the model call →
                // warn: user's provider config, not a Kodus fault. A git
                // platform failure (collect/publish) stays error.
                const level =
                    summaryStep === 'generate'
                        ? llmErrorLogLevel(error)
                        : 'error';
                this.logger[level]({
                    message: `${SUMMARY_STEP_FAILURE[summaryStep]} for PR#${pullRequest.number}`,
                    context: this.stageName,
                    error,
                    metadata: {
                        organizationAndTeamData,
                        prNumber: pullRequest.number,
                        repository: {
                            id: repository.id,
                            name: repository.name,
                        },
                        summaryStep,
                    },
                });

                const summaryError =
                    error instanceof Error ? error : new Error(String(error));

                // 'partial', not the 'critical' default: the review itself
                // still ran and its comments are on the PR — only the summary
                // is missing. Tagged with SUMMARY_GENERATION_FAILED_REASON so
                // RequestChangesOrApproveStage can tell this apart from a
                // partial failure that actually bears on the review's
                // trustworthiness (#1844) — it does NOT block auto-approve or
                // land the check on NEUTRAL by itself; it still counts as
                // 'partial' for anything else that reads severity (e.g. a
                // future partial failure alongside it keeps blocking).
                const pipelineError: PipelineError = {
                    stage: this.stageName,
                    error: summaryError,
                    severity: 'partial',
                    metadata: {
                        message: SUMMARY_STEP_FAILURE[summaryStep],
                        reason: SUMMARY_GENERATION_FAILED_REASON,
                    },
                };

                // Name the real cause in the PR comment ("provider returned
                // 404") instead of the generic "unexpected error" fallback.
                // Only fills the slot when no agent failure already claimed it
                // — a core-agent failure is the more important thing to report.
                // Only a classification attached where it was thrown counts:
                // generateSummaryPR attaches one to every failed model call, so
                // an error without one (the PR read, the write) is the git
                // platform's, the slot stays empty and the run reports the
                // platform's own message.
                const classification = getClassification(summaryError);
                // Only a failed model call carries a classification, so only
                // there does the line name a cause, and only a known one: an
                // unknown category reads "Unexpected error while running the
                // code review", as if the review had failed (#2802 review).
                const missing = SUMMARY_MISSING_LINE[summaryStep];
                const cause =
                    classification?.category === LlmErrorCategory.UNKNOWN
                        ? undefined
                        : classification?.friendlyMessage;
                summaryMissingLine =
                    missing && [missing, cause].filter(Boolean).join(' ');

                // The pipeline context is Immer-frozen once an earlier stage
                // (e.g. agent-review) ran updateContext, so a direct
                // `context.errors = []` / `.push()` throws "Cannot assign to
                // read only property" — and here, INSIDE the summary-failure
                // catch, that throw would replace the real summary error with a
                // confusing frozen-mutation error and abort the stage. Record
                // the pipeline error through updateContext (same fix class as
                // create-file-comments #c886e369a / agent-review #1522).
                context = this.updateContext(context, (draft) => {
                    if (!draft.errors) {
                        draft.errors = [];
                    }
                    draft.errors.push(pipelineError);

                    if (classification && !draft.lastReviewError) {
                        draft.lastReviewError = {
                            category: classification.category,
                            provider:
                                classification.provider ??
                                resolvedProvider(context, summaryError),
                            friendlyMessage: classification.friendlyMessage,
                            httpStatus: classification.httpStatus,
                            providerMessage: classification.providerMessage,
                            model: resolvedModel(context, summaryError),
                            occurredAt: new Date(),
                        };
                    }
                });
            }
        }

        await this.postTraceComment(context);

        const kodyRulesReusedLine = context.kodyRulesReusedFrom
            ? KODY_RULES_REUSED_LINE
            : undefined;
        const heavyLensLines = formatHeavyLensesNotices(
            context.reviewWarnings,
            { ultra: Boolean(context.ultra) },
        ).map((line) => `> ${line}`);
        const extraLine =
            [
                ultraInfoLine,
                ...heavyLensLines,
                kodyRulesReusedLine,
                summaryMissingLine,
                riskNoAccessLine(context.riskAssessment),
            ]
                .filter(Boolean)
                .join('\n\n') || undefined;

        const { reviewFailed, reviewHasPartialErrors } =
            classifyErrors(context);
        // Everything the classifier learned, not just its sentence. This line
        // used to read `?.friendlyMessage` and drop the rest, which is how a
        // failed review reported "Unexpected error while running the code
        // review (open_router)" while the status, the model and the provider's
        // own explanation sat on the same object (#1871).
        const reviewErrorMessage = context.lastReviewError
            ? buildReviewErrorMessage(context.lastReviewError)
            : undefined;
        const reviewErrorCustomMessage = customMessageFor(reviewFailed);

        const startReviewMessage =
            context.pullRequestMessagesConfig?.startReviewMessage;
        const endReviewMessage =
            context.pullRequestMessagesConfig?.endReviewMessage;

        const hideNewComment =
            context.pullRequestMessagesConfig?.globalSettings?.hideComments;

        if (!endReviewMessage) {
            const posted =
                await this.commentManagerService.updateOverallComment(
                    organizationAndTeamData,
                    pullRequest.number,
                    repository,
                    initialCommentData?.commentId,
                    initialCommentData?.noteId,
                    platformType,
                    lineComments,
                    codeReviewConfig,
                    initialCommentData?.threadId,
                    undefined,
                    reviewFailed,
                    reviewErrorMessage,
                    reviewHasPartialErrors,
                    reviewErrorCustomMessage,
                    context.linkedRepositoriesMetadata,
                    context.reviewWarnings,
                    !!context.onlyCustomAgent,
                    undefined,
                    extraLine,
                    context.prLevelCommentResults ?? [],
                    failedPrimaryReviewers(
                        context.lastReviewError?.agentName,
                        context.errors,
                    ),
                    hideNewComment,
                );
            return this.withStatusComment(context, posted);
        }

        if (
            endReviewMessage.status === PullRequestMessageStatus.OFF ||
            endReviewMessage.status === PullRequestMessageStatus.INACTIVE
        ) {
            return context;
        }

        if (
            endReviewMessage.status ===
                PullRequestMessageStatus.ONLY_WHEN_OPENED &&
            context.lastExecution
        ) {
            return context;
        }

        if (
            (endReviewMessage.status === PullRequestMessageStatus.ACTIVE ||
                endReviewMessage.status ===
                    PullRequestMessageStatus.EVERY_PUSH ||
                (endReviewMessage.status ===
                    PullRequestMessageStatus.ONLY_WHEN_OPENED &&
                    !context.lastExecution)) &&
            (startCommentFailed ||
                startReviewMessage?.status ===
                    PullRequestMessageStatus.ACTIVE ||
                startReviewMessage?.status ===
                    PullRequestMessageStatus.EVERY_PUSH ||
                (startReviewMessage?.status ===
                    PullRequestMessageStatus.ONLY_WHEN_OPENED &&
                    !context.lastExecution))
        ) {
            const finalCommentBody =
                await this.commentManagerService.processEndReviewMessageTemplate(
                    endReviewMessage.content,
                    context.changedFiles,
                    organizationAndTeamData,
                    pullRequest.number,
                    codeReviewConfig,
                    codeReviewConfig?.languageResultPrompt ?? 'en-US',
                    platformType,
                    lineComments,
                );

            // Append cross-repo transparency line to custom end-review templates too.
            const linkedLine = formatLinkedReposSummaryLine(
                context.linkedRepositoriesMetadata,
            );
            const bodyWithLinked = linkedLine
                ? `${finalCommentBody}${linkedLine}`
                : finalCommentBody;

            const posted =
                await this.commentManagerService.updateOverallComment(
                    organizationAndTeamData,
                    pullRequest.number,
                    repository,
                    initialCommentData?.commentId,
                    initialCommentData?.noteId,
                    platformType,
                    lineComments,
                    codeReviewConfig,
                    initialCommentData?.threadId,
                    bodyWithLinked,
                    reviewFailed,
                    reviewErrorMessage,
                    reviewHasPartialErrors,
                    reviewErrorCustomMessage,
                    context.linkedRepositoriesMetadata,
                    context.reviewWarnings,
                    !!context.onlyCustomAgent,
                    undefined,
                    extraLine,
                    context.prLevelCommentResults ?? [],
                    failedPrimaryReviewers(
                        context.lastReviewError?.agentName,
                        context.errors,
                    ),
                    hideNewComment,
                );
            return this.withStatusComment(context, posted);
        }

        if (
            (endReviewMessage.status === PullRequestMessageStatus.ACTIVE ||
                endReviewMessage.status ===
                    PullRequestMessageStatus.EVERY_PUSH ||
                (endReviewMessage.status ===
                    PullRequestMessageStatus.ONLY_WHEN_OPENED &&
                    !context.lastExecution)) &&
            (!startReviewMessage ||
                startReviewMessage.status ===
                    PullRequestMessageStatus.INACTIVE ||
                startReviewMessage.status === PullRequestMessageStatus.OFF ||
                (startReviewMessage.status ===
                    PullRequestMessageStatus.ONLY_WHEN_OPENED &&
                    context.lastExecution))
        ) {
            const finalCommentBody = endReviewMessage.content;

            await this.commentManagerService.createComment(
                organizationAndTeamData,
                pullRequest.number,
                repository,
                platformType,
                context.changedFiles,
                context.codeReviewConfig?.languageResultPrompt ?? 'en-US',
                lineComments,
                codeReviewConfig,
                finalCommentBody,
                context.pullRequestMessagesConfig,
                context.prLevelCommentResults ?? [],
                reviewFailed,
                reviewErrorMessage,
                reviewHasPartialErrors,
                reviewErrorCustomMessage,
                context.reviewWarnings,
                undefined,
                failedPrimaryReviewers(
                    context.lastReviewError?.agentName,
                    context.errors,
                ),
                extraLine,
            );
        }

        return context;
    }

    /**
     * The system notice of a degraded Ultra review: posted as a comment of
     * its own, never through the final comment's settings or templates.
     */
    private async postUltraReviewNotice(
        context: CodeReviewPipelineContext,
    ): Promise<void> {
        const ultra = context.ultra;
        if (!ultra?.outcome || ultra.outcome === 'success') return;
        try {
            // The team's only signal of a degraded Ultra review: a transient
            // code host failure is retried before it is given up.
            await retryWithBackoff(
                async () => {
                    const posted =
                        await this.codeManagementService.createIssueComment({
                            organizationAndTeamData:
                                context.organizationAndTeamData,
                            repository: context.repository,
                            prNumber: context.pullRequest?.number,
                            body: ultraDegradedNotice(ultra, {
                                repositoryName: context.repository?.name,
                                prNumber: context.pullRequest?.number,
                            }),
                        });
                    if (!posted) throw new UltraNoticeNotPostedError();
                    return posted;
                },
                { maxAttempts: 3, shouldRetry: isTransientCodeHostError },
            );
        } catch (error) {
            this.logger.error({
                message: `Failed to post the Ultra review notice on PR#${context.pullRequest?.number}`,
                context: this.stageName,
                error,
                metadata: {
                    organizationId:
                        context.organizationAndTeamData?.organizationId,
                    teamId: context.organizationAndTeamData?.teamId,
                    prNumber: context.pullRequest?.number,
                    outcome: ultra.outcome,
                },
            });
        }
    }
}
