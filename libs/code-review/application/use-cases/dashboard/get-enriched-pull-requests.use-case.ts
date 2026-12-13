import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import { reviewModeOfExecution } from '@libs/code-review/domain/review-mode';
import { OrganizationParametersKey } from '@libs/core/domain/enums';
import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import {
    IPullRequestsService,
    PULL_REQUESTS_SERVICE_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import {
    authorMatchesExact,
    isOpenPullRequest,
    matchesPullRequestState,
    deepLinkTargetRank,
    isUnresolvedDeliveredSuggestion,
} from './utils/pull-request-metrics';
import {
    intersectPullRequestKeys,
    MAX_OPEN_PULL_REQUEST_KEYS,
} from './utils/open-awaiting-pull-requests.util';
import {
    IPullRequests,
    SuggestionCountsBySeverity,
} from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';

import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { createLogger } from '@libs/core/log/logger';
import { parsePlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { pullRequestLocation } from '@libs/code-review/domain/pull-request-identity';
import { Inject, Injectable } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import {
    AUTOMATION_EXECUTION_SERVICE_TOKEN,
    IAutomationExecutionService,
} from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import { IAutomationExecution } from '@libs/automation/domain/automationExecution/interfaces/automation-execution.interface';
import {
    CODE_REVIEW_EXECUTION_SERVICE,
    ICodeReviewExecutionService,
} from '@libs/automation/domain/codeReviewExecutions/contracts/codeReviewExecution.service.contract';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import {
    PaginatedEnrichedPullRequestsResponse,
    PaginationMetadata,
    ReviewHistoryIdentity,
    PullRequestExecutionsTotals,
} from '@libs/code-review/dtos/dashboard/paginated-enriched-pull-requests.dto';
import { EnrichedPullRequestsQueryDto } from '@libs/code-review/dtos/dashboard/enriched-pull-requests-query.dto';
import { EnrichedPullRequestResponse } from '@libs/code-review/dtos/dashboard/enriched-pull-request-response.dto';
import { Repositories } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositories.type';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import {
    IOrganizationParametersService,
    ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/organizationParameters/contracts/organizationParameters.service.contract';
import { OrganizationParametersAutoAssignConfig } from '@libs/organization/domain/organizationParameters/types/organizationParameters.types';
import { currentApprovalDecision } from '@libs/code-review/domain/approval/pr-decision-view';
import { PullRequestAuthorPolicy } from '@libs/code-review/dtos/dashboard/pull-request-author-policy.constants';
import {
    CompiledAuthorPolicyConfig,
    compileAuthorPolicyByConnection,
    repositoryConnectionMap,
    compileAuthorPolicyConfig,
    shouldIncludeAuthorByPolicy,
} from './utils/author-policy-filter.util';

/**
 * Where the last page stopped READING.
 *
 * Not the same as where it stopped emitting: this loop discards executions that
 * fail a post-query filter, so the resume point sits past the final row the
 * caller received. Encoding it (rather than a row index) keeps the repository's
 * keyset scan intact — the same (createdAt, uuid) tuple it already paginates on.
 */
type ExecutionCursor = { createdAt: Date | string; uuid: string };

const encodeExecutionCursor = (
    cursor?: ExecutionCursor,
): string | undefined => {
    if (!cursor?.uuid || !cursor?.createdAt) {
        return undefined;
    }

    const createdAt =
        cursor.createdAt instanceof Date
            ? cursor.createdAt.toISOString()
            : new Date(cursor.createdAt).toISOString();

    return Buffer.from(
        JSON.stringify({ createdAt, uuid: cursor.uuid }),
    ).toString('base64url');
};

const decodeExecutionCursor = (raw?: string): ExecutionCursor | undefined => {
    if (!raw) {
        return undefined;
    }

    try {
        const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString());
        const createdAt = new Date(parsed?.createdAt);

        // A cursor that does not parse is treated as absent rather than fatal:
        // it can only reach us from a stale client or a hand-edited URL, and
        // restarting the list beats a 500 on the dashboard's main query.
        if (!parsed?.uuid || Number.isNaN(createdAt.getTime())) {
            return undefined;
        }

        return { createdAt, uuid: String(parsed.uuid) };
    } catch {
        return undefined;
    }
};

/**
 * How many execution batches one request may scan before returning what it
 * has. Bounds the worst case (a highly selective post-query filter) at a
 * predictable number of round trips rather than the whole history.
 */
const MAX_BATCHES_PER_REQUEST = 10;

@Injectable()
export class GetEnrichedPullRequestsUseCase implements IUseCase {
    private readonly logger = createLogger(GetEnrichedPullRequestsUseCase.name);

    constructor(
        @Inject(AUTOMATION_EXECUTION_SERVICE_TOKEN)
        private readonly automationExecutionService: IAutomationExecutionService,

        @Inject(PULL_REQUESTS_SERVICE_TOKEN)
        private readonly pullRequestsService: IPullRequestsService,

        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,

        @Inject(CODE_REVIEW_EXECUTION_SERVICE)
        private readonly codeReviewExecutionService: ICodeReviewExecutionService<IAutomationExecution>,

        @Inject(ORGANIZATION_PARAMETERS_SERVICE_TOKEN)
        private readonly organizationParametersService: IOrganizationParametersService,

        @Inject(REQUEST)
        private readonly request: UserRequest,
        private readonly authorizationService: AuthorizationService,
        private readonly codeManagementService: CodeManagementService,
    ) {}

    async execute(
        query: EnrichedPullRequestsQueryDto,
    ): Promise<PaginatedEnrichedPullRequestsResponse> {
        const {
            repositoryId,
            repositoryName,
            limit = 30,
            page = 1,
            cursor,
            hasSentSuggestions,
            pullRequestNumber,
            teamId,
            authorPolicy = 'all',
            status,
            createdAtFrom,
            createdAtTo,
            severity,
            category,
            needsAttention,
            author,
            prState,
        } = query;

        if (!this.request.user?.organization?.uuid) {
            this.logger.warn({
                message: 'No organization found in request',
                context: GetEnrichedPullRequestsUseCase.name,
            });
            throw new Error('No organization found in request');
        }

        if (repositoryId) {
            await this.authorizationService.ensure({
                user: this.request.user,
                action: Action.Read,
                resource: ResourceType.PullRequests,
                repoIds: [repositoryId],
            });
        }

        const organizationId = this.request.user.organization.uuid;
        const organizationAndTeamData: OrganizationAndTeamData = {
            organizationId,
            teamId,
        };

        try {
            // Shared with `countTotals`, so the list and its totals can never
            // be resolved against different repositories or title matches.
            // Neither read depends on the other.
            const [filters, authorPolicyConfig] = await Promise.all([
                this.resolveExecutionFilters(query, organizationAndTeamData),
                this.getCompiledAuthorPolicyConfig(
                    authorPolicy,
                    organizationAndTeamData,
                ),
            ]);
            if (!filters) {
                return this.buildEmptyResponse(limit, page);
            }
            const { allowedRepositoryIds, repositoryNameFilter } = filters;
            let { prFilters } = filters;

            // "Needs attention" and "open" are decided by the PR document, so
            // the scan below can only apply them after reading a batch. Open
            // PRs are a sliver of a team's history: the scan read 300
            // executions per request to keep a handful, page after page.
            // Asking MongoDB for those PRs first lets the scan start from
            // exactly their executions. The filters in the loop stay as they
            // are — this only narrows what the loop is given.
            if (needsAttention || prState === 'open') {
                const openKeys = await this.findOpenPullRequestKeys({
                    organizationId,
                    repositoryIds: allowedRepositoryIds,
                    unresolvedOnly: Boolean(needsAttention),
                });

                if (openKeys) {
                    const narrowed = prFilters
                        ? intersectPullRequestKeys(prFilters, openKeys)
                        : openKeys;
                    if (narrowed.length === 0) {
                        return this.buildEmptyResponse(limit, page);
                    }
                    prFilters = narrowed;
                }
            }

            const enrichedPullRequests: EnrichedPullRequestResponse[] = [];
            const resumeCursor = decodeExecutionCursor(cursor);
            // A resume cursor positions the scan on its own. Keeping the page
            // offset as well would skip a whole page of rows past it.
            const initialSkip = resumeCursor ? 0 : (page - 1) * limit;
            let accumulatedExecutions = 0;
            let hasMoreExecutions = true;
            // Keyset cursor for the intra-request loop. The page offset
            // (initialSkip) still positions the first batch, but once the
            // author-policy filter drops a batch this loop used to re-query with
            // `skip: initialSkip + accumulatedExecutions` — an ever-deeper OFFSET
            // that, under aggressive filtering, walked thousands of rows per
            // request (the #1432 slowdown). After the first batch we continue via
            // the last row's (createdAt, uuid) instead — an indexed range scan.
            // The last execution this request actually LOOKED AT, emitted or
            // discarded. It drives BOTH the next batch within this request and
            // the cursor handed to the next request — one variable on purpose,
            // because two would be free to drift and the bug would only show
            // up across requests, where it is hardest to see.
            //
            // Deliberately not the last row of the batch: when the page fills
            // mid-batch the remaining rows have not been served yet and must
            // not be skipped.
            let lastConsumed: ExecutionCursor | undefined = resumeCursor;

            // A page is filled by scanning executions and discarding the ones
            // that fail a post-query filter, so a selective filter makes the
            // loop issue batch after batch. Its only exits were "page full"
            // and "history exhausted", which for something like `prState=open`
            // deep in the list (old PRs are nearly all closed) means one
            // request can walk the whole execution history in sequential round
            // trips — the shape of the #1432 slowdown this file already
            // carries scars from.
            //
            // Cap the scan instead. A capped request returns a SHORT page with
            // `hasMoreExecutions` still true, so it hands back a cursor and the
            // client fetches again; the list stays complete because the client
            // continues on the cursor alone and never on page length.
            let batchesRead = 0;
            let teamAutomationIds: string[] | undefined;
            while (
                enrichedPullRequests.length < limit &&
                hasMoreExecutions &&
                batchesRead < MAX_BATCHES_PER_REQUEST
            ) {
                batchesRead++;
                const { data: executionsBatch, teamAutomationIds: resolved } =
                    await this.automationExecutionService.findPullRequestExecutionsByOrganizationAndTeam(
                        {
                            organizationAndTeamData: {
                                organizationId,
                                teamId,
                            },
                            repositoryIds: allowedRepositoryIds,
                            repositoryName: repositoryNameFilter,
                            pullRequestNumber,
                            prFilters,
                            status,
                            createdAtFrom,
                            createdAtTo,
                            // First batch: page offset. Subsequent batches:
                            // keyset cursor (no OFFSET over-scan).
                            skip: lastConsumed ? undefined : initialSkip,
                            cursor: lastConsumed,
                            take: limit,
                            order: 'DESC',
                            teamAutomationIds,
                        },
                    );
                // Resolved by the first batch; the same for every batch.
                teamAutomationIds = resolved;

                if (!executionsBatch.length) {
                    hasMoreExecutions = false;
                    break;
                }

                // A batch smaller than the page size means the scan reached
                // the end of the matching set. That — not arithmetic over a
                // total — is what tells a keyset scan it is done,
                // and it is the only signal that stays correct once a resume
                // cursor makes the page offset meaningless.
                const batchWasFull = executionsBatch.length >= limit;
                // True when the page filled before this batch was exhausted:
                // the leftover rows are unserved, so there is definitely more.
                let stoppedMidBatch = false;

                // The end of this batch, in the same (createdAt DESC, uuid
                // DESC) ordering the repository paginates on. Used only by the
                // whole-batch rejection below; the per-execution loop records
                // its own position row by row.
                const lastBatchRow =
                    executionsBatch[executionsBatch.length - 1];
                const batchTail: ExecutionCursor = {
                    createdAt: lastBatchRow.createdAt,
                    uuid: lastBatchRow.uuid,
                };

                // Prepare bulk fetch criteria
                const prCriteria = executionsBatch
                    .filter(
                        (e) =>
                            e.pullRequestNumber != null &&
                            e.repositoryId != null,
                    )
                    .map((e) => ({
                        number: e.pullRequestNumber!,
                        repositoryId: e.repositoryId!,
                    }));

                // Beside the PR fetch: one query for the whole batch.
                const standingApprovals = this.loadStandingApprovals(
                    { organizationId, teamId },
                    prCriteria,
                    teamAutomationIds,
                );

                // PERF: Fetch PR basics first so author-policy filtering can reduce
                // downstream heavy queries (suggestion aggregation + code review logs).
                const pullRequestsList =
                    (await this.pullRequestsService
                        .findManyByNumbersAndRepositoryIds(
                            prCriteria,
                            organizationId,
                        )
                        .catch((error) => {
                            this.logger.error({
                                message: 'Error bulk fetching pull requests',
                                context: GetEnrichedPullRequestsUseCase.name,
                                error,
                                metadata: {
                                    organizationId,
                                },
                            });
                            return [];
                        })) ?? [];

                const standingByPr = await standingApprovals;

                const allFetchedPrKeys = new Set<string>();
                pullRequestsList.forEach((pr) => {
                    if (pr.repository?.id && pr.number) {
                        allFetchedPrKeys.add(
                            `${pr.repository.id}_${pr.number}`,
                        );
                    }
                });

                let filteredPullRequestsList = pullRequestsList;
                let allowedPrKeys: Set<string> | null = null;

                if (authorPolicyConfig) {
                    filteredPullRequestsList = pullRequestsList.filter((pr) =>
                        shouldIncludeAuthorByPolicy({
                            policy: authorPolicy,
                            authorId: pr?.user?.id,
                            config: authorPolicyConfig(pr.repository?.id),
                        }),
                    );

                    allowedPrKeys = new Set(
                        filteredPullRequestsList
                            .filter((pr) => pr.repository?.id && pr.number)
                            .map((pr) => `${pr.repository.id}_${pr.number}`),
                    );
                }

                if (
                    allowedPrKeys &&
                    allFetchedPrKeys.size > 0 &&
                    allowedPrKeys.size === 0
                ) {
                    accumulatedExecutions += executionsBatch.length;
                    // Every row here was read and rejected, so the resume point
                    // is the end of the batch.
                    lastConsumed = batchTail;

                    if (!batchWasFull) {
                        hasMoreExecutions = false;
                    }

                    continue;
                }

                const filteredPrCriteria = allowedPrKeys
                    ? prCriteria.filter((criteria) =>
                          allowedPrKeys.has(
                              `${criteria.repositoryId}_${criteria.number}`,
                          ),
                      )
                    : prCriteria;

                const filteredExecutionUuids = allowedPrKeys
                    ? executionsBatch
                          .filter(
                              (execution) =>
                                  execution.pullRequestNumber != null &&
                                  execution.repositoryId != null &&
                                  allowedPrKeys.has(
                                      `${execution.repositoryId}_${execution.pullRequestNumber}`,
                                  ),
                          )
                          .map((execution) => execution.uuid)
                    : executionsBatch.map((execution) => execution.uuid);

                // PERF: Fetch counts and timeline only for PRs that passed author policy.
                const [suggestionCountsMap, codeReviewsList] =
                    await Promise.all([
                        this.pullRequestsService
                            .findSuggestionCountsByNumbersAndRepositoryIds(
                                filteredPrCriteria,
                                organizationId,
                            )
                            .catch((error) => {
                                this.logger.error({
                                    message: 'Error fetching suggestion counts',
                                    context:
                                        GetEnrichedPullRequestsUseCase.name,
                                    error,
                                    metadata: {
                                        organizationId,
                                    },
                                });
                                return new Map<
                                    string,
                                    SuggestionCountsBySeverity
                                >();
                            }),
                        this.codeReviewExecutionService
                            .findManyByAutomationExecutionIds(
                                filteredExecutionUuids,
                                // No visibility filter — return all entries (primary + secondary).
                                // Frontend handles visibility filtering client-side via "Show Debug" toggle.
                            )
                            .catch((error) => {
                                this.logger.error({
                                    message: 'Error bulk fetching code reviews',
                                    context:
                                        GetEnrichedPullRequestsUseCase.name,
                                    error,
                                    metadata: {
                                        organizationId,
                                    },
                                });
                                return [];
                            }),
                    ]);

                // Map results for O(1) access
                const prMap = new Map<string, IPullRequests>();
                filteredPullRequestsList.forEach((pr) => {
                    if (pr.repository?.id && pr.number) {
                        prMap.set(`${pr.repository.id}_${pr.number}`, pr);
                    }
                });

                const codeReviewMap = new Map<string, any[]>();
                codeReviewsList.forEach((cr) => {
                    const execId = (cr.automationExecution as any)?.uuid;
                    if (execId) {
                        if (!codeReviewMap.has(execId)) {
                            codeReviewMap.set(execId, []);
                        }
                        codeReviewMap.get(execId).push(cr);
                    }
                });

                // Process executions
                for (let i = 0; i < executionsBatch.length; i++) {
                    const execution = executionsBatch[i];

                    // Recorded before any `continue`: a discarded execution was
                    // still read, and the next page must not be handed it again.
                    lastConsumed = {
                        createdAt: execution.createdAt,
                        uuid: execution.uuid,
                    };

                    const prKey = `${execution.repositoryId}_${execution.pullRequestNumber}`;
                    const wasFetchedFromMongo = allFetchedPrKeys.has(prKey);
                    if (
                        authorPolicyConfig &&
                        wasFetchedFromMongo &&
                        allowedPrKeys &&
                        !allowedPrKeys.has(prKey)
                    ) {
                        continue;
                    }

                    const pullRequest = prMap.get(prKey);
                    const codeReviewExecutions =
                        codeReviewMap.get(execution.uuid) || [];

                    try {
                        if (!pullRequest) {
                            // EXPECTED on the dashboard read: a Postgres
                            // execution row whose Mongo PR doc was pruned (or
                            // never persisted — e.g. an env whose Mongo was
                            // reset) simply has no enrichment. This fired once
                            // PER execution inside the loop → thousands of
                            // identical warns. It is not an anomaly, so it stays
                            // at `debug` (available when debugging, off the logs
                            // table) instead of `warn`.
                            this.logger.debug({
                                message: 'Pull request not found in MongoDB',
                                context: GetEnrichedPullRequestsUseCase.name,
                                metadata: {
                                    prNumber: execution.pullRequestNumber,
                                    repositoryId: execution.repositoryId,
                                    organizationId,
                                },
                            });
                            continue;
                        }

                        // Repository name and code review filters moved to Postgres query

                        const codeReviewTimeline = codeReviewExecutions.map(
                            (cre) => ({
                                uuid: cre.uuid,
                                createdAt: cre.createdAt,
                                updatedAt: cre.updatedAt,
                                status: cre.status,
                                stageName: cre.stageName,
                                stageLabel:
                                    (cre as any)?.metadata?.label ||
                                    cre.stageName,
                                message: cre.message,
                                metadata: cre.metadata,
                                finishedAt: cre.finishedAt,
                            }),
                        );

                        const enrichedData = this.extractEnrichedData(
                            execution.dataExecution,
                        );
                        const commitInfo = this.buildCommitInfo(
                            pullRequest,
                            execution,
                        );

                        // PERF: Use pre-computed counts from aggregation query
                        // Falls back to in-memory computation if aggregation failed
                        const suggestionsCount =
                            suggestionCountsMap.get(prKey) ||
                            this.extractSuggestionsCount(pullRequest);

                        if (
                            hasSentSuggestions === true &&
                            suggestionsCount?.sent <= 0
                        ) {
                            continue;
                        } else if (
                            hasSentSuggestions === false &&
                            suggestionsCount?.sent > 0
                        ) {
                            continue;
                        }

                        // Severity filter: keep only PRs that delivered at least
                        // one suggestion of the requested severity. Applied
                        // post-aggregation like hasSentSuggestions (same caveat:
                        // `countTotals` counts executions and does not see it).
                        if (
                            severity &&
                            !(
                                (suggestionsCount?.bySeverity?.[severity] ??
                                    0) > 0
                            )
                        ) {
                            continue;
                        }

                        // Category filter: keep only PRs with a delivered
                        // suggestion of the requested category (same post-query
                        // caveat as severity).
                        if (
                            category &&
                            !(
                                suggestionsCount as {
                                    categories?: string[];
                                }
                            )?.categories?.includes(category)
                        ) {
                            continue;
                        }

                        // Needs-attention filter: an OPEN PR that still carries a
                        // delivered suggestion the author hasn't applied
                        // (implementationStatus ≠ implemented). Mirrors the card
                        // count (countDeliveredPullRequests unresolvedOnly +
                        // openOnly) so the list you see on click can't disagree
                        // with the badge — the old "delivered crit/high" filter
                        // counted a different (and merged/resolved-inclusive) set.
                        if (needsAttention) {
                            if (
                                !isOpenPullRequest(pullRequest) ||
                                !((suggestionsCount?.unresolved ?? 0) > 0)
                            ) {
                                continue;
                            }
                        }

                        // Author filter: "me" (current user) or a free-text name
                        // search matched against the PR author's git identity.
                        if (
                            author &&
                            !this.matchesAuthorFilter(author, pullRequest)
                        ) {
                            continue;
                        }

                        // The PR's own state, independent of how Kody's run
                        // went. Same predicate `needsAttention` already uses,
                        // so "open" means one thing across the whole screen.
                        if (!matchesPullRequestState(pullRequest, prState)) {
                            continue;
                        }

                        const executionData = execution.dataExecution;
                        const approval = currentApprovalDecision(executionData);
                        const enrichedPR: EnrichedPullRequestResponse = {
                            prId: pullRequest.uuid!,
                            prNumber: pullRequest.number,
                            title: pullRequest.title,
                            status: pullRequest.status,
                            merged: pullRequest.merged,
                            reviewMode: reviewModeOfExecution(executionData),
                            reviewRoutingReason:
                                executionData?.reviewRoutingReason,
                            ...(approval && {
                                approvalDecision: {
                                    kind: approval.kind,
                                    reason: approval.reason,
                                    matchedPolicy: approval.matchedPolicy,
                                    heldBy: approval.heldBy,
                                },
                            }),
                            ...(standingByPr.get(prKey) && {
                                prApprovalDecision: standingByPr.get(prKey),
                            }),
                            url: pullRequest.url,
                            baseBranchRef: pullRequest.baseBranchRef,
                            headBranchRef: pullRequest.headBranchRef,
                            repositoryName: pullRequest.repository.name,
                            repositoryId: pullRequest.repository.id,
                            openedAt: pullRequest.openedAt,
                            closedAt: pullRequest.closedAt,
                            createdAt: pullRequest.createdAt,
                            updatedAt: pullRequest.updatedAt,
                            provider: pullRequest.provider,
                            author: {
                                id: pullRequest.user.id,
                                username: pullRequest.user.username,
                                name: pullRequest.user.name,
                            },
                            isDraft: pullRequest.isDraft,
                            reviewedCommitSha: commitInfo.reviewedCommitSha,
                            recordedReviewedHeadSha:
                                commitInfo.recordedReviewedHeadSha,
                            reviewedCommitUrl: commitInfo.reviewedCommitUrl,
                            compareUrl: commitInfo.compareUrl,
                            executionId: execution.uuid,
                            approvalReasonDeliveryFailure:
                                pullRequest.approvalReasonDeliveryFailure,
                            automationExecution: {
                                uuid: execution.uuid,
                                status: execution.status,
                                errorMessage: execution.errorMessage,
                                createdAt: execution.createdAt!,
                                updatedAt: execution.updatedAt!,
                                origin: execution.origin,
                            },
                            codeReviewTimeline,
                            enrichedData,
                            suggestionsCount,
                            // Deep-link target for the PR-list count
                            // (?file=...&suggestion=...): the delivered finding
                            // that most wants attention (unresolved first, then
                            // severity). null when there is none.
                            firstSentSuggestion:
                                suggestionsCount.firstSentSuggestion ?? null,
                            // Adaptive-fit fidelity warnings (small
                            // context window forced a degraded path).
                            // Persisted by automationCodeReview's
                            // _buildExecutionData; undefined for
                            // full-fidelity runs.
                            reviewWarnings:
                                execution.dataExecution?.reviewWarnings,
                        };

                        enrichedPullRequests.push(enrichedPR);
                    } catch (error) {
                        this.logger.error({
                            message: 'Error processing automation execution',
                            context: GetEnrichedPullRequestsUseCase.name,
                            error,
                            metadata: {
                                executionUuid: execution.uuid,
                                prNumber: execution.pullRequestNumber,
                                repositoryId: execution.repositoryId,
                                organizationId,
                            },
                        });
                    }

                    if (enrichedPullRequests.length >= limit) {
                        stoppedMidBatch = i < executionsBatch.length - 1;
                        break;
                    }
                }

                accumulatedExecutions += executionsBatch.length;

                if (stoppedMidBatch) {
                    // Rows of this batch were never served — there is more.
                    hasMoreExecutions = true;
                } else if (!batchWasFull) {
                    hasMoreExecutions = false;
                }
            }

            // Nothing matched at all. Known only when the scan started at the
            // very beginning and read no row; a later page that comes back
            // empty says nothing about the total.
            const nothingMatched =
                accumulatedExecutions === 0 &&
                !resumeCursor &&
                initialSkip === 0;
            if (nothingMatched) {
                this.logger.warn({
                    message: 'No automation executions with PR data found',
                    context: GetEnrichedPullRequestsUseCase.name,
                    metadata: { organizationId },
                });
                return this.buildEmptyResponse(limit, page);
            }

            const paginatedData = enrichedPullRequests.slice(0, limit);

            const paginationMetadata: PaginationMetadata = {
                currentPage: page,
                itemsPerPage: limit,
                // Whether the SCAN has more to give. A page count derived from
                // a total of executions promised pages that came back empty
                // and, for the infinite list, never ended.
                hasNextPage: hasMoreExecutions,
                hasPreviousPage: page > 1 || Boolean(resumeCursor),
                nextCursor: hasMoreExecutions
                    ? encodeExecutionCursor(lastConsumed)
                    : undefined,
            };

            this.logger.log({
                message:
                    'Successfully retrieved enriched pull requests with code review history',
                context: GetEnrichedPullRequestsUseCase.name,
                metadata: {
                    organizationId,
                    returnedItems: paginatedData.length,
                    page,
                    limit,
                },
            });

            // The CLI requests the live head once and checks the identity on each page.
            const reviewIdentity =
                pullRequestNumber && (repositoryId || repositoryName)
                    ? this.getReviewHistoryIdentity(paginatedData)
                    : undefined;
            const currentHead = reviewIdentity
                ? await this.getCurrentHeadForExplanation(
                      query,
                      organizationAndTeamData,
                      paginatedData[0].repositoryName,
                      reviewIdentity,
                  )
                : undefined;
            return {
                data: paginatedData,
                pagination: paginationMetadata,
                ...(reviewIdentity && { reviewIdentity }),
                ...(currentHead &&
                    reviewIdentity && {
                        currentHeadSha: currentHead.sha,
                        reviewIdentity: {
                            ...reviewIdentity,
                            provider: currentHead.provider,
                        },
                    }),
            };
        } catch (error) {
            this.logger.error({
                message: 'Error getting enriched pull requests',
                context: GetEnrichedPullRequestsUseCase.name,
                error,
                metadata: { repositoryId, repositoryName, organizationId },
            });
            throw error;
        }
    }

    private getReviewHistoryIdentity(
        runs: EnrichedPullRequestResponse[],
    ): ReviewHistoryIdentity | undefined {
        const [first] = runs;
        const location = pullRequestLocation(first?.url);
        if (!first?.repositoryId || !location) return undefined;

        let provider: ReviewHistoryIdentity['provider'];
        for (const run of runs) {
            if (
                run.repositoryId !== first.repositoryId ||
                pullRequestLocation(run.url) !== location
            )
                return undefined;
            if (!run.provider) continue;
            const platform = parsePlatformType(run.provider);
            if (!platform || (provider && provider !== platform))
                return undefined;
            provider = platform;
        }
        return { repositoryId: first.repositoryId, location, provider };
    }

    private async getCurrentHeadForExplanation(
        query: EnrichedPullRequestsQueryDto,
        organizationAndTeamData: OrganizationAndTeamData,
        repositoryName: string,
        identity: ReviewHistoryIdentity,
    ): Promise<
        | {
              sha: string;
              provider: NonNullable<ReviewHistoryIdentity['provider']>;
          }
        | undefined
    > {
        if (
            query.explain !== 'true' ||
            !query.teamId ||
            !query.pullRequestNumber
        )
            return undefined;

        const repository = {
            id: identity.repositoryId,
            name: repositoryName,
        };
        const prNumber = query.pullRequestNumber;
        try {
            const provider = parsePlatformType(
                await this.codeManagementService.getTypeIntegration(
                    organizationAndTeamData,
                ),
            );
            if (
                !provider ||
                (identity.provider && identity.provider !== provider)
            ) {
                return undefined;
            }
            const pullRequest = await this.codeManagementService.getPullRequest(
                {
                    organizationAndTeamData,
                    repository,
                    prNumber,
                },
                provider,
            );
            const sha = pullRequest?.head?.sha;
            return sha &&
                pullRequestLocation(pullRequest?.prURL) === identity.location
                ? { sha, provider }
                : undefined;
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not fetch the current PR head for review history',
                context: GetEnrichedPullRequestsUseCase.name,
                error:
                    error instanceof Error
                        ? new Error(error.message)
                        : undefined,
                metadata: {
                    ...organizationAndTeamData,
                    repositoryId: repository.id,
                    prNumber,
                },
            });
            return undefined;
        }
    }

    /**
     * Totals for the same filters the list takes: executions that match, and
     * the distinct pull requests behind them.
     *
     * Counting walks every matching execution, which for a team with a long
     * history is the slowest thing the Reviews screen asks for. It used to ride
     * on the first page of the list and hold the rows back; it is its own call
     * now, so only a view that shows the number pays for it.
     *
     * Like `pagination.distinctPrTotal` before it, this covers the DB-level
     * filters only (status, dates, repository, PR number, title). The
     * suggestion/author filters run after the query and are not reflected.
     */
    async countTotals(
        query: EnrichedPullRequestsQueryDto,
    ): Promise<PullRequestExecutionsTotals> {
        const {
            repositoryId,
            repositoryName,
            teamId,
            pullRequestNumber,
            status,
            createdAtFrom,
            createdAtTo,
        } = query;

        if (!this.request.user?.organization?.uuid) {
            throw new Error('No organization found in request');
        }

        if (repositoryId) {
            await this.authorizationService.ensure({
                user: this.request.user,
                action: Action.Read,
                resource: ResourceType.PullRequests,
                repoIds: [repositoryId],
            });
        }

        const organizationId = this.request.user.organization.uuid;
        const organizationAndTeamData: OrganizationAndTeamData = {
            organizationId,
            teamId,
        };

        try {
            const filters = await this.resolveExecutionFilters(
                query,
                organizationAndTeamData,
            );
            if (!filters) {
                return { totalItems: 0, distinctPrTotal: 0 };
            }

            const { total, distinctPrTotal } =
                await this.automationExecutionService.findPullRequestExecutionsByOrganizationAndTeam(
                    {
                        organizationAndTeamData,
                        repositoryIds: filters.allowedRepositoryIds,
                        repositoryName: filters.repositoryNameFilter,
                        pullRequestNumber,
                        prFilters: filters.prFilters,
                        status,
                        createdAtFrom,
                        createdAtTo,
                        countOnly: true,
                    },
                );

            return { totalItems: total, distinctPrTotal };
        } catch (error) {
            this.logger.error({
                message: 'Error counting pull request executions',
                context: GetEnrichedPullRequestsUseCase.name,
                error,
                metadata: { repositoryId, repositoryName, organizationId },
            });
            throw error;
        }
    }

    /**
     * The approval decision each PR stands on: its newest finished run that
     * recorded one, the same selection the PR page's card reads. A row's own
     * run says nothing when it was skipped or failed before deciding, and a
     * page of the list holds only some of a PR's runs. A failed lookup leaves
     * the rows with their own decision.
     */
    private async loadStandingApprovals(
        organizationAndTeamData: { organizationId: string; teamId: string },
        pullRequests: Array<{ number: number; repositoryId: string }>,
        teamAutomationIds: string[] | undefined,
    ): Promise<
        Map<
            string,
            NonNullable<EnrichedPullRequestResponse['prApprovalDecision']>
        >
    > {
        const byPr = new Map<
            string,
            NonNullable<EnrichedPullRequestResponse['prApprovalDecision']>
        >();
        if (!pullRequests.length) return byPr;
        try {
            const found =
                await this.automationExecutionService.findStandingApprovalDecisions(
                    {
                        organizationAndTeamData,
                        pullRequests: pullRequests.map((pr) => ({
                            repositoryId: pr.repositoryId,
                            pullRequestNumber: pr.number,
                        })),
                        teamAutomationIds,
                    },
                );
            for (const row of found) {
                const decision = currentApprovalDecision(row);
                if (!decision?.kind) continue;
                byPr.set(`${row.repositoryId}_${row.pullRequestNumber}`, {
                    kind: decision.kind,
                    reason: decision.reason ?? '',
                    matchedPolicy: decision.matchedPolicy,
                    heldBy: decision.heldBy,
                });
            }
        } catch (error) {
            this.logger.warn({
                message:
                    "Could not read the standing approval decisions; the list shows each run's own",
                context: GetEnrichedPullRequestsUseCase.name,
                error,
                metadata: {
                    organizationId: organizationAndTeamData.organizationId,
                },
            });
        }
        return byPr;
    }

    /**
     * The organization's open pull requests — only those with an unresolved
     * delivered suggestion when `unresolvedOnly` — as keys the execution query
     * can filter on.
     *
     * `undefined` means "do not narrow": there are more open PRs than is
     * worth sending as a filter, or the lookup failed. The caller then scans
     * and filters as it always did, so this can make a request faster but
     * never change its answer.
     */
    private async findOpenPullRequestKeys(params: {
        organizationId: string;
        repositoryIds?: string[];
        unresolvedOnly: boolean;
    }): Promise<Array<{ number: number; repositoryId: string }> | undefined> {
        try {
            const { keys, truncated } =
                await this.pullRequestsService.findOpenPullRequestKeys(
                    params.organizationId,
                    params.repositoryIds,
                    {
                        unresolvedOnly: params.unresolvedOnly,
                        limit: MAX_OPEN_PULL_REQUEST_KEYS,
                    },
                );

            return truncated ? undefined : keys;
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not resolve the open pull requests up front; scanning instead',
                context: GetEnrichedPullRequestsUseCase.name,
                error,
                metadata: { organizationId: params.organizationId },
            });
            return undefined;
        }
    }

    /**
     * Which executions a request may see and is asking for: the caller's
     * repository scope, the repository filter resolved to ids, and a title
     * search resolved to PR keys. `null` means the filters cannot match
     * anything, so the caller answers empty without querying.
     */
    private async resolveExecutionFilters(
        query: EnrichedPullRequestsQueryDto,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<{
        allowedRepositoryIds?: string[];
        repositoryNameFilter?: string;
        prFilters?: Array<{ number: number; repositoryId: string }>;
    } | null> {
        const { repositoryId, repositoryName, pullRequestTitle } = query;

        const assignedRepositoryIds =
            await this.authorizationService.getRepositoryScope({
                user: this.request.user,
                action: Action.Read,
                resource: ResourceType.PullRequests,
            });

        if (
            assignedRepositoryIds !== null &&
            assignedRepositoryIds.length === 0
        ) {
            return null;
        }

        let requestedRepositoryIds: string[] | undefined;
        let repositoryNameFilter = repositoryName;

        if (repositoryId) {
            requestedRepositoryIds = [String(repositoryId)];
            repositoryNameFilter = undefined;
        } else if (repositoryName) {
            const resolvedRepositoryIds = await this.resolveRepositoryIdsByName(
                {
                    organizationAndTeamData,
                    repositoryName,
                },
            );

            if (resolvedRepositoryIds?.length) {
                requestedRepositoryIds = resolvedRepositoryIds;
                repositoryNameFilter = undefined;
            }
        }

        let allowedRepositoryIds = requestedRepositoryIds;

        if (assignedRepositoryIds !== null) {
            if (allowedRepositoryIds?.length) {
                const assigned = new Set(assignedRepositoryIds);
                allowedRepositoryIds = allowedRepositoryIds.filter((id) =>
                    assigned.has(id),
                );

                if (allowedRepositoryIds.length === 0) {
                    return null;
                }
            } else {
                allowedRepositoryIds = assignedRepositoryIds;
            }
        }

        // A title search is answered by MongoDB first: the executions table
        // has no title to filter on.
        let prFilters:
            Array<{ number: number; repositoryId: string }> | undefined;
        if (pullRequestTitle) {
            const prNumbers =
                await this.pullRequestsService.findPRNumbersByTitleAndOrganization(
                    pullRequestTitle,
                    organizationAndTeamData.organizationId,
                    allowedRepositoryIds,
                );

            if (prNumbers.length === 0) {
                return null;
            }

            prFilters = prNumbers;
        }

        return { allowedRepositoryIds, repositoryNameFilter, prFilters };
    }

    private buildEmptyResponse(
        limit: number,
        page: number,
    ): PaginatedEnrichedPullRequestsResponse {
        return {
            data: [],
            pagination: {
                currentPage: page,
                totalPages: 0,
                totalItems: 0,
                itemsPerPage: limit,
                hasNextPage: false,
                hasPreviousPage: false,
            },
        };
    }

    // Author filter. `author === 'me'` resolves to the logged-in user (matched
    // by email against the PR author's git identity). Any other value is an
    // EXACT author identity picked from the autocomplete — it must equal the PR
    // author's display name, username, or email (case-insensitive).
    private matchesAuthorFilter(
        author: string,
        pullRequest: IPullRequests,
    ): boolean {
        const prUser = (pullRequest.user || {}) as {
            email?: string;
            username?: string;
            name?: string;
        };

        // `me` → match the logged-in user by email (handled here since only the
        // use-case has the request user). Any other value is the exact author
        // identity selected from the autocomplete (see authorMatchesExact).
        if (author.toLowerCase() === 'me') {
            const email = this.request.user?.email?.toLowerCase();
            const candidates = [prUser.email, prUser.username, prUser.name]
                .filter((v): v is string => Boolean(v))
                .map((v) => v.toLowerCase());
            return Boolean(email) && candidates.includes(email as string);
        }

        return authorMatchesExact(prUser, author);
    }

    private async getCompiledAuthorPolicyConfig(
        policy: PullRequestAuthorPolicy,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<((repositoryId?: string) => CompiledAuthorPolicyConfig) | null> {
        if (policy === 'all') {
            return null;
        }

        try {
            const config = await this.organizationParametersService.findByKey(
                OrganizationParametersKey.AUTO_LICENSE_ASSIGNMENT,
                organizationAndTeamData,
            );

            const configValue =
                (config?.configValue as OrganizationParametersAutoAssignConfig) ||
                null;

            return compileAuthorPolicyByConnection(
                configValue,
                Object.keys(configValue?.connections ?? {}).length
                    ? await this.repositoryConnections(organizationAndTeamData)
                    : new Map(),
            );
        } catch (error) {
            this.logger.warn({
                message:
                    'Failed to resolve author policy config, defaulting to no author exclusions',
                context: GetEnrichedPullRequestsUseCase.name,
                error,
                metadata: {
                    policy,
                    organizationId: organizationAndTeamData.organizationId,
                    teamId: organizationAndTeamData.teamId,
                },
            });

            const none = compileAuthorPolicyConfig(null);
            return () => none;
        }
    }

    /** Repository id -> the Git connection that lists it, for per-connection author lists. */
    private async repositoryConnections(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<Map<string, string>> {
        const configs =
            (await this.integrationConfigService.findAllOfTeamByConfigKey(
                IntegrationConfigKey.REPOSITORIES,
                organizationAndTeamData,
            )) ?? [];
        return repositoryConnectionMap(configs);
    }

    private async resolveRepositoryIdsByName(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryName: string;
    }): Promise<string[] | undefined> {
        const { organizationAndTeamData, repositoryName } = params;

        if (!repositoryName?.trim()) {
            return undefined;
        }

        const repositories =
            await this.integrationConfigService.findIntegrationConfigFormatted<
                Repositories[]
            >(IntegrationConfigKey.REPOSITORIES, organizationAndTeamData);

        if (!repositories?.length) {
            return undefined;
        }

        const rawName = repositoryName.trim();
        const normalizedName = rawName.toLowerCase();

        const matchedRepositoryIds = repositories
            .filter((repo) => {
                if (String(repo.id) === rawName) {
                    return true;
                }

                const candidates = [
                    repo.name,
                    (repo as { fullName?: string }).fullName,
                    (repo as { full_name?: string }).full_name,
                    repo.organizationName
                        ? `${repo.organizationName}/${repo.name}`
                        : undefined,
                ].filter(Boolean) as string[];

                return candidates.some(
                    (candidate) => candidate.toLowerCase() === normalizedName,
                );
            })
            .map((repo) => String(repo.id));

        if (matchedRepositoryIds.length === 0) {
            return undefined;
        }

        return Array.from(new Set(matchedRepositoryIds));
    }

    private extractEnrichedData(dataExecution: any) {
        if (!dataExecution) return undefined;

        return {
            repository: dataExecution.repository
                ? {
                      id: dataExecution.repository.id,
                      name: dataExecution.repository.name,
                  }
                : undefined,
            pullRequest: dataExecution.pullRequest
                ? {
                      number: dataExecution.pullRequest.number,
                      title: dataExecution.pullRequest.title,
                      url: dataExecution.pullRequest.url,
                  }
                : undefined,
            team: dataExecution.team
                ? {
                      name: dataExecution.team.name,
                      uuid: dataExecution.team.uuid,
                  }
                : undefined,
            automation: dataExecution.automation
                ? {
                      name: dataExecution.automation.name,
                      type: dataExecution.automation.type,
                  }
                : undefined,
        };
    }

    private buildCommitInfo(
        pullRequest: IPullRequests,
        execution: any,
    ): {
        reviewedCommitSha?: string;
        recordedReviewedHeadSha?: string;
        reviewedCommitUrl?: string;
        compareUrl?: string;
    } {
        const lastAnalyzedCommit = execution?.dataExecution?.lastAnalyzedCommit;
        const recordedReviewedHeadSha =
            typeof lastAnalyzedCommit === 'string'
                ? lastAnalyzedCommit
                : lastAnalyzedCommit?.sha || lastAnalyzedCommit?.commitSha;
        const reviewedCommitSha =
            recordedReviewedHeadSha ||
            pullRequest?.commits?.[pullRequest.commits.length - 1]?.sha;

        const repoUrl = pullRequest?.repository?.url;
        const provider = pullRequest?.provider;
        const reviewedCommitUrl = reviewedCommitSha
            ? this.buildCommitUrl(provider, repoUrl, reviewedCommitSha)
            : undefined;

        const baseRef = pullRequest?.baseBranchRef;
        const headRef = pullRequest?.headBranchRef;
        const compareUrl =
            repoUrl && baseRef && headRef
                ? this.buildCompareUrl(provider, repoUrl, baseRef, headRef)
                : undefined;

        return {
            reviewedCommitSha,
            recordedReviewedHeadSha,
            reviewedCommitUrl,
            compareUrl,
        };
    }

    private buildCommitUrl(
        provider: string,
        repoUrl: string | undefined,
        sha: string,
    ) {
        if (!repoUrl) return undefined;

        switch ((provider || '').toLowerCase()) {
            case 'gitlab':
                return `${repoUrl}/-/commit/${sha}`;
            case 'bitbucket':
                return `${repoUrl}/commits/${sha}`;
            case 'azure':
            case 'azuredevops':
                return `${repoUrl}/commit/${sha}`;
            case 'github':
            default:
                return `${repoUrl}/commit/${sha}`;
        }
    }

    private buildCompareUrl(
        provider: string,
        repoUrl: string,
        baseRef: string,
        headRef: string,
    ) {
        switch ((provider || '').toLowerCase()) {
            case 'gitlab':
                return `${repoUrl}/-/compare/${baseRef}...${headRef}`;
            case 'bitbucket':
                return `${repoUrl}/branches/compare/${headRef}%0D${baseRef}`;
            case 'azure':
            case 'azuredevops':
                return `${repoUrl}/compare?base=${baseRef}&target=${headRef}`;
            case 'github':
            default:
                return `${repoUrl}/compare/${baseRef}...${headRef}`;
        }
    }

    private extractSuggestionsCount(
        pullRequest: IPullRequests,
    ): SuggestionCountsBySeverity {
        const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
        const unresolvedBySeverity = {
            critical: 0,
            high: 0,
            medium: 0,
            low: 0,
        };
        const categorySet = new Set<string>();
        let sent = 0;
        let filtered = 0;
        let failed = 0;
        let replaced = 0;
        let unresolved = 0;
        // Best deep-link target so far, plus the rank that won it — see
        // deepLinkTargetRank: unresolved beats resolved, then severity, and
        // document order only breaks ties.
        let firstSentSuggestion: { id: string; filePath: string } | null = null;
        let firstSentRank = -1;

        // Optimized: check if we have pre-computed counts
        if ((pullRequest as any).suggestionsCount) {
            const precomputed = (pullRequest as any).suggestionsCount;
            return {
                sent: precomputed.sent ?? 0,
                filtered: precomputed.filtered ?? 0,
                failed: precomputed.failed ?? 0,
                replaced: precomputed.replaced ?? 0,
                unresolved: precomputed.unresolved ?? 0,
                unresolvedBySeverity: {
                    critical: precomputed.unresolvedBySeverity?.critical ?? 0,
                    high: precomputed.unresolvedBySeverity?.high ?? 0,
                    medium: precomputed.unresolvedBySeverity?.medium ?? 0,
                    low: precomputed.unresolvedBySeverity?.low ?? 0,
                },
                bySeverity: {
                    critical: precomputed.bySeverity?.critical ?? 0,
                    high: precomputed.bySeverity?.high ?? 0,
                    medium: precomputed.bySeverity?.medium ?? 0,
                    low: precomputed.bySeverity?.low ?? 0,
                },
                categories: Array.isArray(precomputed.categories)
                    ? precomputed.categories
                    : [],
                firstSentSuggestion: precomputed.firstSentSuggestion ?? null,
            };
        }

        // Fallback: compute from files (slower)
        const files = pullRequest.files;
        if (!files || files.length === 0) {
            return {
                sent: 0,
                filtered: 0,
                failed: 0,
                replaced: 0,
                unresolved: 0,
                unresolvedBySeverity,
                bySeverity,
                categories: [],
                firstSentSuggestion: null,
            };
        }

        for (let i = 0; i < files.length; i++) {
            const suggestions = files[i].suggestions;
            if (!suggestions) continue;

            for (let j = 0; j < suggestions.length; j++) {
                const suggestion = suggestions[j];
                const status = suggestion.deliveryStatus;
                if (status === DeliveryStatus.SENT) {
                    sent++;
                    // Legacy docs may lack an id — a deep link without one
                    // is useless, so those can't be the target.
                    if (suggestion.id) {
                        const rank = deepLinkTargetRank(suggestion as any);
                        // Strictly greater: a tie keeps the earlier finding.
                        if (rank > firstSentRank) {
                            firstSentRank = rank;
                            firstSentSuggestion = {
                                id: suggestion.id,
                                filePath: files[i].path,
                            };
                        }
                    }
                    const severity = String(
                        (suggestion as any).severity ?? '',
                    ).toLowerCase();
                    if (severity in bySeverity) {
                        bySeverity[severity as keyof typeof bySeverity]++;
                    }
                    // Unresolved = sent but not implemented (missing status =
                    // unresolved) — shared predicate, mirroring the aggregation +
                    // the card count.
                    if (isUnresolvedDeliveredSuggestion(suggestion)) {
                        unresolved++;
                        if (severity in unresolvedBySeverity) {
                            unresolvedBySeverity[
                                severity as keyof typeof unresolvedBySeverity
                            ]++;
                        }
                    }
                    const label = String(
                        (suggestion as any).label ?? '',
                    ).toLowerCase();
                    if (label) categorySet.add(label);
                } else if (status === DeliveryStatus.NOT_SENT) {
                    filtered++;
                } else if (
                    status === DeliveryStatus.FAILED ||
                    status === DeliveryStatus.FAILED_LINES_MISMATCH
                ) {
                    failed++;
                } else if (status === DeliveryStatus.REPLACED) {
                    replaced++;
                }
            }
        }

        return {
            sent,
            filtered,
            failed,
            replaced,
            unresolved,
            unresolvedBySeverity,
            bySeverity,
            categories: Array.from(categorySet),
            firstSentSuggestion,
        };
    }
}
