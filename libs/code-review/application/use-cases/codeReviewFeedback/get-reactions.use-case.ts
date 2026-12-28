import { raceWithAbortSignal } from '@libs/core/workflow/infrastructure/abort-signal-race';
import { createLogger } from '@libs/core/log/logger';
import { Inject, Injectable } from '@nestjs/common';
import pLimit from 'p-limit';

import {
    PULL_REQUESTS_SERVICE_TOKEN,
    IPullRequestsService,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import { IPullRequestWithDeliveredSuggestions } from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import {
    ReactionSyncAbortedError,
    ReactionSyncDeadlineError,
} from '@libs/code-review/domain/codeReviewFeedback/errors/reaction-sync-aborted.error';
import { ICollectedReaction } from '@libs/code-review/domain/codeReviewFeedback/interfaces/codeReviewFeedback.interface';
import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';
import {
    parsePlatformType,
    PlatformType,
} from '@libs/core/domain/enums/platform-type.enum';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { isRateLimitError } from '@libs/core/workflow/domain/errors/rate-limit.error';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';

/**
 * PRs processed at a time. Every PR costs one comment listing plus one request
 * per Kody comment on providers without inline reaction counts (GitLab), so an
 * unbounded `Promise.all` over a week of PRs meant a burst the size of "every
 * Kody comment in the org, at once".
 *
 * The cap is per run, and runs are already bounded by the queue prefetch, so
 * this is about not letting one tenant flood its own provider rather than about
 * a global budget. Multiplied by the GitLab award cap it holds a run to 50
 * simultaneous requests — low enough to be invisible to the instance, high
 * enough that a large tenant still finishes inside the handler timeout.
 */
const PR_CONCURRENCY = 10;

/**
 * Rate-limited PRs tolerated before the run gives up. Pressing on is worse than
 * useless once the provider starts refusing: every PR still in flight is
 * drawing on the same exhausted bucket, so continuing only extends the outage
 * we are causing. One PR can be unlucky; three means the instance is saying no.
 */
const RATE_LIMIT_FAILURES_BEFORE_ABORT = 3;

/**
 * Wall-clock budget for one run, deliberately under the consumer's
 * FEEDBACK_HANDLER_TIMEOUT_MS (5 min).
 *
 * The consumer's timeout is a `Promise.race`, which resolves the handler but
 * cancels nothing — the fan-out keeps running orphaned while the message is
 * already settled. Stopping ourselves first means the run ends on its own
 * terms: the caller still receives what was collected and persists it, instead
 * of the work being dropped mid-flight.
 */
export const RUN_BUDGET_MS = 4 * 60 * 1000;

@Injectable()
export class GetReactionsUseCase implements IUseCase {
    private readonly logger = createLogger(GetReactionsUseCase.name);
    constructor(
        private readonly codeManagementService: CodeManagementService,
        @Inject(PULL_REQUESTS_SERVICE_TOKEN)
        private readonly pullRequestService: IPullRequestsService,
    ) {}

    /**
     * Reads the current reaction counts for every delivered suggestion in
     * range. Suggestions already stored are deliberately read again: the counts
     * are absolute values that keep moving after the first sync, and the caller
     * refreshes what changed. Skipping them would freeze the count at whatever
     * it was the first time it was seen — which is the bug this feature had.
     */
    async execute(
        organizationAndTeamData: OrganizationAndTeamData,
        automationExecutionsPRs: number[],
        pullRequestRefs?: Array<{ repositoryId: string; number: number }>,
        deadline = Date.now() + RUN_BUDGET_MS,
    ): Promise<ICollectedReaction[]> {
        if (!automationExecutionsPRs?.length) {
            return [];
        }

        // The repository aggregates one project at a time. Interleave those
        // reads with provider work so setup cannot consume a whole large run.
        const byRepository = new Map<string, Set<number>>();
        for (const ref of pullRequestRefs ?? []) {
            const numbers =
                byRepository.get(ref.repositoryId) ?? new Set<number>();
            numbers.add(ref.number);
            byRepository.set(ref.repositoryId, numbers);
        }
        const pending = Array.from(byRepository, ([repositoryId, numbers]) =>
            Array.from(numbers, (number) => ({ repositoryId, number })),
        ).flat();
        // A provider's rate window spans all repository batches in this run.
        const breaker = {
            throttled: new Set<IPullRequestWithDeliveredSuggestions>(),
            resetAt: undefined as Date | undefined,
        };
        const collected: ICollectedReaction[] = [];
        const failed: typeof pending = [];
        let lookupError: unknown;
        let offset = 0;
        do {
            const pullRequests: IPullRequestWithDeliveredSuggestions[] = [];
            const limit = Math.min(offset + 50, pending.length);
            // One aggregate per repository isolates failures. Pool successful
            // results for concurrent provider reads every three lookups.
            for (let i = 0; i < 3; i++) {
                const remaining = deadline - Date.now();
                if (remaining <= 0) {
                    throw new ReactionSyncDeadlineError(
                        collected,
                        [
                            ...failed,
                            ...pullRequests.map((pr) => ({
                                repositoryId: String(pr.repository?.id ?? ''),
                                number: pr.number,
                            })),
                            ...pending.slice(offset),
                        ],
                        pending.length,
                    );
                }
                let end = offset;
                while (
                    end < limit &&
                    pending[end].repositoryId === pending[offset].repositoryId
                )
                    end++;
                const refs = pending.length
                    ? pending.slice(offset, end)
                    : undefined;
                const signal = AbortSignal.timeout(remaining);
                try {
                    const result = await raceWithAbortSignal(
                        this.pullRequestService.findPullRequestsWithDeliveredSuggestions(
                            organizationAndTeamData.organizationId,
                            refs
                                ? refs.map((ref) => ref.number)
                                : automationExecutionsPRs,
                            [PullRequestState.MERGED, PullRequestState.CLOSED],
                            refs,
                            true,
                            signal,
                        ),
                        signal,
                    );
                    if (result?.length) pullRequests.push(...result);
                } catch (error) {
                    if (!refs) {
                        if (signal.aborted)
                            throw new ReactionSyncDeadlineError(collected);
                        throw error;
                    }
                    failed.push(...refs);
                    if (!signal.aborted) lookupError ??= error;
                }
                offset = end;
                if (offset >= limit) break;
            }
            if (!pullRequests?.length) continue;
            try {
                collected.push(
                    ...(await this.getReactions(
                        pullRequests,
                        organizationAndTeamData,
                        deadline,
                        breaker,
                    )),
                );
            } catch (error) {
                if (error instanceof ReactionSyncDeadlineError) {
                    throw new ReactionSyncDeadlineError(
                        [...collected, ...error.partialReactions],
                        [
                            ...failed,
                            ...error.unreadRefs,
                            ...pending.slice(offset),
                        ],
                        pending.length || error.batchSize,
                    );
                }
                if (error instanceof ReactionSyncAbortedError) {
                    error.partialReactions.unshift(...collected);
                    error.unreadRefs = [
                        ...failed,
                        ...error.unreadRefs,
                        ...pending.slice(offset),
                    ];
                    error.batchSize = pending.length || error.batchSize;
                }
                throw error;
            }
        } while (offset < pending.length);
        if (failed.length) {
            throw new ReactionSyncDeadlineError(
                collected,
                failed,
                pending.length,
                lookupError,
            );
        }
        return collected;
    }

    private async getReactions(
        pullRequests: IPullRequestWithDeliveredSuggestions[],
        organizationAndTeamData: OrganizationAndTeamData,
        deadline: number,
        breaker: {
            throttled: Set<IPullRequestWithDeliveredSuggestions>;
            resetAt?: Date;
        },
    ): Promise<ICollectedReaction[]> {
        const limit = pLimit(PR_CONCURRENCY);
        const isAborted = () =>
            breaker.throttled.size >= RATE_LIMIT_FAILURES_BEFORE_ABORT;

        const unread = new Set<IPullRequestWithDeliveredSuggestions>();
        const withinBudget = async <T>(
            original: IPullRequestWithDeliveredSuggestions,
            read: (signal: AbortSignal) => Promise<T>,
        ) => {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                unread.add(original);
                return undefined;
            }
            const signal = AbortSignal.timeout(remaining);
            try {
                return await raceWithAbortSignal(read(signal), signal);
            } catch (error) {
                if (!signal.aborted) throw error;
                unread.add(original);
                return undefined;
            }
        };

        // Observation only — these separate the three ways a PR can end up
        // with no reactions, which used to be indistinguishable in the logs:
        // the provider returned no comments, it returned comments but none
        // matched a suggestion, or they matched and every count was zero.
        let totalCommentsReturned = 0;
        let totalCommentsLinked = 0;
        let totalReactionsFound = 0;

        // Logged before any provider call so a run that later times out can
        // still be sized from the logs — otherwise a timeout says nothing
        // about whether it was 50 PRs or 5000.
        this.logger.log({
            message: 'Reaction sync run started',
            context: GetReactionsUseCase.name,
            metadata: {
                organizationId: organizationAndTeamData.organizationId,
                teamId: organizationAndTeamData.teamId,
                totalPRs: pullRequests.length,
                totalSuggestions: pullRequests.reduce(
                    (total, pr) => total + (pr.suggestions?.length ?? 0),
                    0,
                ),
                prConcurrency: PR_CONCURRENCY,
            },
        });

        const reactionsPromises = pullRequests.map((original) => {
            const readBatch = async (
                pr: IPullRequestWithDeliveredSuggestions,
                separateSummary: boolean,
            ): Promise<ICollectedReaction[]> => {
                try {
                    if (!pr.suggestions?.length) {
                        return [];
                    }

                    const suggestionsByCommentId = new Map(
                        pr.suggestions.map((s) => [s.comment?.id, s]),
                    );

                    const comments = await withinBudget(original, (signal) =>
                        separateSummary
                            ? this.codeManagementService.getAllCommentsInPullRequest(
                                  {
                                      signal,
                                      organizationAndTeamData,
                                      repository: pr.repository,
                                      prNumber: pr.number,
                                      failOnError: true,
                                  },
                              )
                            : this.codeManagementService.getPullRequestReviewComment(
                                  {
                                      signal,
                                      organizationAndTeamData,
                                      filters: {
                                          repository: pr.repository,
                                          pullRequestNumber: pr.number,
                                      },
                                  },
                              ),
                    );

                    const reactionCommentIdToSuggestion = new Map();
                    const linkSuggestion = (key: unknown, suggestion: any) => {
                        if (
                            key !== undefined &&
                            key !== null &&
                            !reactionCommentIdToSuggestion.has(key)
                        ) {
                            reactionCommentIdToSuggestion.set(key, suggestion);
                        }
                    };

                    const usesAzureThreadIds =
                        pr.provider === PlatformType.AZURE_REPOS;
                    const commentsLinkedToSuggestions = (comments ?? []).filter(
                        (comment) => {
                            // Azure stores the created thread id on suggestions
                            // and returns that id on reactions. Note ids belong
                            // to a separate namespace: trying or registering one
                            // can steal another thread's suggestion by collision.
                            // Other providers retain the existing candidate lookup.
                            const candidateIds = usesAzureThreadIds
                                ? [comment?.threadId]
                                : [
                                      comment?.threadId,
                                      comment?.notes?.[0]?.id,
                                      comment?.id,
                                  ];
                            const suggestion = candidateIds
                                .filter((id) => id !== undefined && id !== null)
                                .map((id) => suggestionsByCommentId.get(id))
                                .find((found) => found !== undefined);

                            if (!suggestion) {
                                return false;
                            }

                            if (usesAzureThreadIds) {
                                linkSuggestion(comment.threadId, suggestion);
                            } else {
                                // GitLab returns note ids on reactions; keep
                                // the existing aliases for other providers.
                                comment.notes?.forEach((note) =>
                                    linkSuggestion(note.id, suggestion),
                                );
                                linkSuggestion(comment.threadId, suggestion);
                                linkSuggestion(comment.id, suggestion);
                            }

                            return true;
                        },
                    );

                    totalCommentsReturned += comments?.length ?? 0;
                    totalCommentsLinked += commentsLinkedToSuggestions.length;

                    if (!commentsLinkedToSuggestions.length) {
                        this.logPrOutcome(pr, organizationAndTeamData, {
                            commentsReturned: comments?.length ?? 0,
                            commentsLinked: 0,
                            reactionsFound: 0,
                        });
                        return [];
                    }

                    const count = (signal: AbortSignal) =>
                        this.codeManagementService.countReactions({
                            signal,
                            organizationAndTeamData,
                            comments: commentsLinkedToSuggestions,
                            ...(separateSummary && { prLevel: true }),
                            ...(pr.suggestions.some((s) => s.prLevel) && {
                                summaryIds: pr.suggestions
                                    .filter((s) => s.prLevel)
                                    .map((s) => s.comment.id),
                            }),
                            pr: {
                                pull_number: pr.number,
                                repository: pr.repository,
                            },
                        });
                    const reactionsInComments = await withinBudget(
                        original,
                        count,
                    );

                    totalReactionsFound += reactionsInComments?.length ?? 0;

                    this.logPrOutcome(pr, organizationAndTeamData, {
                        commentsReturned: comments?.length ?? 0,
                        commentsLinked: commentsLinkedToSuggestions.length,
                        reactionsFound: reactionsInComments?.length ?? 0,
                    });

                    if (!reactionsInComments?.length) {
                        return [];
                    }

                    return reactionsInComments
                        .map((reaction) => {
                            const suggestion =
                                reactionCommentIdToSuggestion.get(
                                    reaction.comment.id,
                                );
                            if (!suggestion) {
                                return null;
                            }

                            return {
                                reactions: reaction.reactions,
                                comment: {
                                    id: reaction.comment.id,
                                    pullRequestReviewId:
                                        reaction.comment
                                            ?.pull_request_review_id,
                                },
                                suggestionId: suggestion.id,
                                pullRequest: {
                                    id: reaction.pullRequest.id,
                                    number: reaction.pullRequest.number,
                                    repository: {
                                        id:
                                            reaction?.pullRequest?.repository
                                                ?.id || pr?.repository?.id,
                                        fullName:
                                            reaction?.pullRequest?.repository
                                                ?.fullName ||
                                            pr?.repository?.name,
                                    },
                                },
                                organizationId:
                                    organizationAndTeamData.organizationId,
                            };
                        })
                        .filter((reaction) => reaction !== null);
                } catch (error) {
                    if (isRateLimitError(error)) {
                        breaker.throttled.add(original);
                        if (
                            !breaker.resetAt ||
                            error.resetAt > breaker.resetAt
                        ) {
                            breaker.resetAt = error.resetAt;
                        }

                        this.logger.warn({
                            message:
                                'Provider rate limit hit while syncing reactions',
                            context: GetReactionsUseCase.name,
                            error,
                            metadata: {
                                organizationId:
                                    organizationAndTeamData.organizationId,
                                teamId: organizationAndTeamData.teamId,
                                prNumber: pr.number,
                                repository: pr?.repository?.name,
                                rateLimitFailures: breaker.throttled.size,
                                failuresBeforeAbort:
                                    RATE_LIMIT_FAILURES_BEFORE_ABORT,
                                aborted: isAborted(),
                            },
                        });

                        return [];
                    }

                    this.logger.error({
                        message: 'Failed to fetch reactions for PR',
                        context: GetReactionsUseCase.name,
                        error,
                        metadata: {
                            organizationId:
                                organizationAndTeamData.organizationId,
                            teamId: organizationAndTeamData.teamId,
                            prNumber: pr.number,
                            repository: pr?.repository?.name,
                            suggestionsCount: pr.suggestions?.length || 0,
                        },
                    });
                    return [];
                }
            };

            return limit(async (): Promise<ICollectedReaction[]> => {
                if (isAborted()) {
                    unread.add(original);
                    return [];
                }

                // Checked here rather than mid-PR so a PR is either processed
                // whole or not started — a half-processed PR would report
                // fewer reactions than it has and the caller would treat that
                // as a real count.
                if (Date.now() > deadline) {
                    unread.add(original);
                    return [];
                }

                // GitHub and Forgejo list issue and review comments separately.
                // Their numeric ids can collide, so each list needs its own lookup.
                const provider = parsePlatformType(original.provider);
                if (
                    (provider !== PlatformType.GITHUB &&
                        provider !== PlatformType.FORGEJO) ||
                    !original.suggestions?.some((s) => s.prLevel)
                ) {
                    return readBatch(original, false);
                }
                const inline = original.suggestions.filter((s) => !s.prLevel);
                const summaries = original.suggestions.filter((s) => s.prLevel);
                const results = await readBatch(
                    { ...original, suggestions: inline },
                    false,
                );
                if (isAborted()) {
                    if (summaries.length) unread.add(original);
                } else {
                    results.push(
                        ...(await readBatch(
                            { ...original, suggestions: summaries },
                            true,
                        )),
                    );
                }
                return results;
            });
        });

        const reactionsResults = await Promise.all(reactionsPromises);
        const flattenedReactions = reactionsResults.flat();

        if (isAborted()) {
            const abortResetAt = breaker.resetAt ?? new Date();

            // The caller's catch-all reports this as a generic save failure,
            // which reads as a bug rather than the deliberate backoff it is.
            // This line is what tells you it was the breaker, how much survived
            // and when the retry is due.
            this.logger.warn({
                message: 'Reaction sync aborted by rate-limit breaker',
                context: GetReactionsUseCase.name,
                metadata: {
                    organizationId: organizationAndTeamData.organizationId,
                    teamId: organizationAndTeamData.teamId,
                    rateLimitFailures: breaker.throttled.size,
                    totalPRs: pullRequests.length,
                    prsCompleted: reactionsResults.filter(
                        (result) => result.length > 0,
                    ).length,
                    partialReactions: flattenedReactions.length,
                    resetAt: abortResetAt.toISOString(),
                },
            });

            const abort = new ReactionSyncAbortedError({
                // The adapter derives this from the provider's rate-limit
                // window; the handler adds its own safety buffer on top.
                resetAt: abortResetAt,
                message: `Reaction sync aborted after ${breaker.throttled.size} rate-limited PRs`,
                partialReactions: flattenedReactions,
                context: {
                    organizationId: organizationAndTeamData.organizationId,
                    teamId: organizationAndTeamData.teamId,
                },
            });
            abort.unreadRefs = Array.from(
                new Set([...breaker.throttled, ...unread]),
                (pr) => ({
                    repositoryId: String(pr.repository?.id ?? ''),
                    number: pr.number,
                }),
            );
            abort.batchSize = pullRequests.length;
            throw abort;
        }

        if (unread.size > 0) {
            this.logger.warn({
                message: 'Reaction sync stopped on its own time budget',
                context: GetReactionsUseCase.name,
                metadata: {
                    organizationId: organizationAndTeamData.organizationId,
                    teamId: organizationAndTeamData.teamId,
                    totalPRs: pullRequests.length,
                    unreadPullRequests: unread.size,
                    budgetMs: RUN_BUDGET_MS,
                    collectedReactions: flattenedReactions.length,
                },
            });
            throw new ReactionSyncDeadlineError(
                flattenedReactions,
                Array.from(unread, (pr) => ({
                    repositoryId: String(pr.repository?.id ?? ''),
                    number: pr.number,
                })),
                pullRequests.length,
            );
        }

        const prsWithoutReactions = pullRequests.filter((pr, index) => {
            return reactionsResults[index].length === 0;
        });

        if (prsWithoutReactions.length > 0) {
            this.logger.log({
                message: 'PRs without reactions summary',
                context: GetReactionsUseCase.name,
                metadata: {
                    organizationId: organizationAndTeamData.organizationId,
                    totalPRs: pullRequests.length,
                    prsWithReactions:
                        pullRequests.length - prsWithoutReactions.length,
                    prsWithoutReactions: prsWithoutReactions.length,
                },
            });

            // One entry per PR without reactions, and most Kody comments never
            // get a thumbs — in a large tenant this is nearly every PR of the
            // window in a single line.
            this.logger.debug({
                message: 'PRs without reactions detail',
                context: GetReactionsUseCase.name,
                metadata: {
                    organizationId: organizationAndTeamData.organizationId,
                    prsWithoutReactionsDetails: prsWithoutReactions.map(
                        (pr) => ({
                            prNumber: pr.number,
                            repository: pr?.repository?.name,
                            suggestionsCount: pr.suggestions?.length || 0,
                        }),
                    ),
                },
            });
        }

        // The one line that makes "synced nothing" diagnosable at the default
        // log level: it says whether the provider returned comments at all,
        // whether they matched our suggestions, and whether anyone reacted.
        this.logger.log({
            message: 'Reaction sync run finished',
            context: GetReactionsUseCase.name,
            metadata: {
                organizationId: organizationAndTeamData.organizationId,
                teamId: organizationAndTeamData.teamId,
                totalPRs: pullRequests.length,
                commentsReturned: totalCommentsReturned,
                commentsLinked: totalCommentsLinked,
                reactionsFound: totalReactionsFound,
                collectedReactions: flattenedReactions.length,
            },
        });

        return flattenedReactions;
    }

    private logPrOutcome(
        pr: IPullRequestWithDeliveredSuggestions,
        organizationAndTeamData: OrganizationAndTeamData,
        counts: {
            commentsReturned: number;
            commentsLinked: number;
            reactionsFound: number;
        },
    ): void {
        this.logger.debug({
            message: 'Reaction lookup for PR',
            context: GetReactionsUseCase.name,
            metadata: {
                organizationId: organizationAndTeamData.organizationId,
                teamId: organizationAndTeamData.teamId,
                prNumber: pr.number,
                repository: pr?.repository?.name,
                suggestionsCount: pr.suggestions?.length ?? 0,
                ...counts,
            },
        });
    }
}
