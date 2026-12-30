import type { NormalizedModel } from '@libs/llm/byok-config';
import { llmErrorLogLevel } from '@libs/llm/error-classifier';
import { Injectable, Inject } from '@nestjs/common';
import pLimit from 'p-limit';

import { IKodyIssuesManagementService } from '@libs/code-review/domain/contracts/KodyIssuesManagement.contract';
import {
    IPullRequestManagerService,
    PULL_REQUEST_MANAGER_SERVICE_TOKEN,
} from '@libs/code-review/domain/contracts/PullRequestManagerService.contract';
import {
    IPullRequestsService,
    PULL_REQUESTS_SERVICE_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import { ImplementationStatus } from '@libs/platformData/domain/pullRequests/enums/implementationStatus.enum';
import { PriorityStatus } from '@libs/platformData/domain/pullRequests/enums/priorityStatus.enum';
import { ISuggestion } from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';

import { CacheService } from '@libs/core/cache/cache.service';
import { GetIssuesByFiltersDto } from '@libs/core/domain/dtos/get-issues-by-filters.dto';
import { ParametersKey } from '@libs/core/domain/enums';
import {
    IIssuesService,
    ISSUES_SERVICE_TOKEN,
} from '@libs/issues/domain/contracts/issues.service.contract';
import { IssuesEntity } from '@libs/issues/domain/entities/issues.entity';
import {
    contextToGenerateIssues,
    IContributingSuggestion,
    IRepresentativeSuggestion,
} from '@libs/issues/domain/interfaces/kodyIssuesManagement.interface';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import { PermissionValidationService } from '@libs/ee/shared/services/permissionValidation.service';
import { IssueStatus } from '@libs/core/infrastructure/config/types/general/issues.type';
import { normalizeScanPath } from '@libs/issues/domain/scan-fingerprint';
import { IssueSource } from '@libs/issues/domain/interfaces/issues.interface';
import { CodeSuggestion } from '@libs/core/infrastructure/config/types/general/codeReview.type';

import { IssueCreationConfig } from '@libs/issues/domain/entities/issue-creation-config.entity';
import { createLogger } from '@libs/core/log/logger';
import {
    KODY_ISSUES_ANALYSIS_SERVICE_TOKEN,
    KodyIssuesAnalysisService,
} from '@libs/ee/codeBase/kodyIssuesAnalysis.service';
import { LabelType } from '@libs/common/utils/codeManagement/labels';
import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';

// Matches the per-call fan-out the API pool (max 30) can absorb without
// starving concurrent requests.
const ISSUE_CREATE_CONCURRENCY = 5;

/** Longest search text sent to MongoDB; a title search needs no more. */
const MAX_SEARCH_LENGTH = 200;

/**
 * Case-insensitive "contains" on what the user typed, taken literally. The
 * text arrives from a query string and became the server-side pattern as is:
 * `.*` matched everything and a pattern like `(a+)+$` held a mongod thread
 * on every scanned issue.
 */
function literalMatch(text: unknown): { $regex: string; $options: 'i' } {
    const literal = String(text)
        .slice(0, MAX_SEARCH_LENGTH)
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return { $regex: literal, $options: 'i' };
}

@Injectable()
export class KodyIssuesManagementService implements IKodyIssuesManagementService {
    private readonly logger = createLogger(KodyIssuesManagementService.name);

    constructor(
        @Inject(ISSUES_SERVICE_TOKEN)
        private readonly issuesService: IIssuesService,

        @Inject(PULL_REQUESTS_SERVICE_TOKEN)
        private readonly pullRequestsService: IPullRequestsService,

        @Inject(KODY_ISSUES_ANALYSIS_SERVICE_TOKEN)
        private readonly kodyIssuesAnalysisService: KodyIssuesAnalysisService,

        @Inject(PULL_REQUEST_MANAGER_SERVICE_TOKEN)
        private pullRequestHandlerService: IPullRequestManagerService,

        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parametersService: IParametersService,

        private readonly cacheService: CacheService,

        private readonly permissionValidationService: PermissionValidationService,
    ) {}

    private markSynced(params: contextToGenerateIssues) {
        return this.pullRequestsService.updateSyncedWithIssuesFlag(
            params.pullRequest.number,
            params.repository.id,
            params.organizationAndTeamData.organizationId,
            true,
        );
    }

    async processClosedPr(params: contextToGenerateIssues): Promise<void> {
        try {
            // Validação centralizada de permissões
            const userGitId = params.pullRequest?.user?.id?.toString();

            const validationResult =
                await this.permissionValidationService.validateExecutionPermissions(
                    params.organizationAndTeamData,
                    userGitId,
                    KodyIssuesManagementService.name,
                );

            if (!validationResult.allowed) {
                return;
            }

            const byokConfig = validationResult.byokConfig ?? null;

            if (!params.prFiles?.length) {
                if (params.pullRequest.merged === true)
                    await this.resolveExistingIssues(params, [], byokConfig);
                await this.markSynced(params);
                return;
            }
            const issuesConfig = await this.parametersService.findByKey(
                ParametersKey.ISSUE_CREATION_CONFIG,
                params.organizationAndTeamData,
            );

            const issuesConfigValue = issuesConfig?.configValue;

            const shouldAutomaticallyCreateIssues = issuesConfigValue !== false;

            if (shouldAutomaticallyCreateIssues) {
                this.logger.log({
                    message: `Starting issue processing for closed PR#${params.pullRequest.number}`,
                    context: KodyIssuesManagementService.name,
                    metadata: params,
                });

                // 1. Buscar suggestions não implementadas do PR
                const allSuggestions =
                    await this.filterValidSuggestionsFromPrByStatus(
                        params.prFiles,
                    );

                const filteredSuggestions = this.applyIssuesFilters(
                    issuesConfigValue,
                    allSuggestions,
                );

                if (filteredSuggestions.length === 0) {
                    this.logger.log({
                        message: `No suggestions found to create issue for PR#${params.pullRequest.number}`,
                        context: KodyIssuesManagementService.name,
                        metadata: params,
                    });
                }

                // 2. Agrupar por arquivo
                const suggestionsByFile =
                    this.groupSuggestionsByFile(filteredSuggestions);

                // 3. Para cada arquivo, fazer merge com issues existentes
                const changedFiles = Object.keys(suggestionsByFile);

                for (const filePath of changedFiles) {
                    await this.mergeSuggestionsIntoIssues(
                        params,
                        filePath,
                        suggestionsByFile[filePath],
                        byokConfig,
                    );
                }
            } else {
                this.logger.log({
                    message: 'Automatic Issues creation is disabled',
                    context: KodyIssuesManagementService.name,
                    metadata: {
                        pullRequest: params.pullRequest,
                        organizationAndTeamData: params.organizationAndTeamData,
                    },
                });
            }

            // A closed, unmerged PR cannot prove a fix. Creation settings
            // do not control the lifecycle of existing issues.
            if (params.pullRequest.merged === true)
                await this.resolveExistingIssues(
                    params,
                    params.prFiles,
                    byokConfig,
                );

            await this.markSynced(params);
        } catch (error) {
            this.logger.error({
                message: `Error processing closed PR#${params.pullRequest.number}`,
                context: KodyIssuesManagementService.name,
                error,
                metadata: params,
            });
            return;
        }
    }

    async mergeSuggestionsIntoIssues(
        context: contextToGenerateIssues,
        filePath: string,
        newSuggestions: any[],
        byokConfig: NormalizedModel | undefined,
    ): Promise<any> {
        const { organizationAndTeamData, repository, pullRequest } = context;

        try {
            // 1. Buscar issues abertas para o arquivo
            // A scan issue names its repository by platform and instance
            // too: a GitLab project can carry the id of a GitHub repository,
            // and two GitLab servers each have a project 1. Without the PR's
            // instance, no scan issue is known to be its own.
            const existingIssues = (
                await this.issuesService.findByFileAndStatus(
                    organizationAndTeamData.organizationId,
                    repository.id,
                    filePath,
                    IssueStatus.OPEN,
                )
            )?.filter(
                (issue) =>
                    issue.source !== IssueSource.SECURITY_SCAN ||
                    (issue.repository?.platform === repository.platform &&
                        !!repository.host &&
                        issue.repository?.host === repository.host),
            );

            if (!existingIssues || existingIssues?.length === 0) {
                // Se não há issues existentes, todas as suggestions são novas
                await this.createNewIssues(context, newSuggestions);
                return;
            }

            // 2. Preparar dados para o prompt (com array de issues)
            const promptData = {
                filePath,
                existingIssues: await Promise.all(
                    existingIssues.map(async (issue) => {
                        // A security-scan issue has no PR suggestion behind it;
                        // the issue itself is what a new suggestion matches.
                        if (!issue.contributingSuggestions?.length) {
                            return {
                                issueId: issue.uuid,
                                representativeSuggestion: [
                                    {
                                        id: issue.uuid,
                                        language: issue.language,
                                        relevantFile: issue.filePath,
                                        suggestionContent: issue.description,
                                        existingCode: '',
                                        improvedCode: '',
                                        oneSentenceSummary: issue.title,
                                    },
                                ],
                            };
                        }

                        const enrichedSuggestions =
                            await this.enrichContributingSuggestions(
                                [issue.contributingSuggestions[0]],
                                organizationAndTeamData.organizationId,
                            );

                        const representativeSuggestion: IRepresentativeSuggestion[] =
                            enrichedSuggestions.map((suggestion) => ({
                                id: suggestion.id,
                                language: suggestion.language,
                                relevantFile: suggestion.relevantFile,
                                // enrichContributingSuggestions already put
                                // the full explanation here when there is one.
                                suggestionContent: suggestion.suggestionContent,
                                existingCode: suggestion.existingCode,
                                improvedCode: suggestion.improvedCode,
                                oneSentenceSummary:
                                    suggestion.oneSentenceSummary,
                            }));

                        return {
                            issueId: issue.uuid,
                            representativeSuggestion,
                        };
                    }),
                ),
                newSuggestions: newSuggestions.map((suggestion) => ({
                    id: suggestion.id,
                    language: suggestion.language,
                    relevantFile: suggestion.relevantFile,
                    suggestionContent:
                        suggestion.fullExplanation ||
                        suggestion.suggestionContent,
                    existingCode: suggestion.existingCode,
                    improvedCode: suggestion.improvedCode,
                    oneSentenceSummary: suggestion.oneSentenceSummary,
                    severity: suggestion.severity,
                    label: suggestion.label,
                })),
            };

            // 3. Chamar LLM para fazer o merge
            const mergeResult =
                await this.kodyIssuesAnalysisService.mergeSuggestionsIntoIssues(
                    organizationAndTeamData,
                    pullRequest,
                    promptData,
                    byokConfig,
                );

            // 4. Processar resultado do merge
            await this.processMergeResult(
                context,
                mergeResult,
                newSuggestions,
                new Set(existingIssues.map((issue) => issue.uuid)),
            );
        } catch (error) {
            // Terminal BYOK billing/auth → warn (user's provider config; one
            // suspended key fans out per-file), real fault → error.
            this.logger[llmErrorLogLevel(error)]({
                message: `Error merging suggestions into issues for file ${filePath}`,
                context: KodyIssuesManagementService.name,
                error,
                metadata: {
                    organizationId:
                        context.organizationAndTeamData.organizationId,
                    repositoryId: context.repository.id,
                    filePath,
                },
            });
            return;
        }
    }

    async createNewIssues(
        context: Pick<
            contextToGenerateIssues,
            'organizationAndTeamData' | 'repository' | 'pullRequest'
        >,
        unmatchedSuggestions: Partial<CodeSuggestion>[],
    ): Promise<void> {
        try {
            const pullRequest =
                await this.pullRequestsService.findByNumberAndRepositoryName(
                    context.pullRequest.number,
                    context.repository.name,
                    context.organizationAndTeamData,
                );

            // Each create is independent — parallelize instead of
            // sequential await. Cuts latency of this step from N × RTT
            // to max(RTT) on the code-review hot path when a PR has
            // many unmatched suggestions.
            //
            // Bounded, though: an unbounded fan-out here would issue one
            // concurrent write per unmatched suggestion, and a PR with many
            // of them turns into an instant burst against the same pool this
            // change is trying to keep healthy (worker max 60, API 30). The
            // cap keeps the latency win while leaving the pool room to serve
            // everything else.
            const createLimit = pLimit(ISSUE_CREATE_CONCURRENCY);
            await Promise.all(
                unmatchedSuggestions.map((suggestion) =>
                    createLimit(() =>
                        this.issuesService.create({
                            title: suggestion.oneSentenceSummary,
                            // The issue outlives the PR comment: keep the whole
                            // explanation, not the short body under the title.
                            description:
                                suggestion.fullExplanation ||
                                suggestion.suggestionContent,
                            filePath: suggestion.relevantFile,
                            language: suggestion.language,
                            label: suggestion?.label as LabelType,
                            severity: suggestion?.severity as SeverityLevel,
                            contributingSuggestions: [
                                this.toContributingSuggestion(
                                    suggestion,
                                    context.pullRequest.number,
                                    pullRequest,
                                ),
                            ],
                            repository: {
                                id: context.repository.id,
                                name: context.repository.name,
                                full_name: context.repository.full_name,
                                platform: context.repository.platform,
                            },
                            organizationId:
                                context.organizationAndTeamData.organizationId,
                            status: IssueStatus.OPEN,
                            owner: {
                                gitId: pullRequest.user.id,
                                username: pullRequest.user.username,
                            },
                            reporter: {
                                gitId: 'kodus',
                                username: 'Kodus',
                            },
                            createdAt: new Date().toISOString(),
                            updatedAt: new Date().toISOString(),
                        }),
                    ),
                ),
            );
        } catch (error) {
            this.logger.error({
                message: 'Error creating new issues',
                context: KodyIssuesManagementService.name,
                error,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    prNumber: context.pullRequest.number,
                    repositoryId: context.repository.id,
                },
            });

            return;
        }
    }

    private toContributingSuggestion(
        suggestion: Partial<CodeSuggestion>,
        prNumber: number,
        pullRequest: { user?: { id?: string | number; name?: string } },
    ): IContributingSuggestion {
        return {
            id: suggestion.id,
            prNumber,
            prAuthor: {
                id: pullRequest?.user?.id?.toString() || '',
                name: pullRequest?.user?.name || '',
            },
            ...(suggestion.brokenKodyRulesIds?.length
                ? { brokenKodyRulesIds: suggestion.brokenKodyRulesIds }
                : {}),
        };
    }

    async resolveExistingIssues(
        context: Pick<
            contextToGenerateIssues,
            'organizationAndTeamData' | 'repository' | 'pullRequest'
        >,
        files: any[],
        byokConfig: NormalizedModel | undefined,
    ): Promise<void> {
        try {
            const { organizationAndTeamData, repository, pullRequest } =
                context;
            const loadDiff = () =>
                this.pullRequestHandlerService.getChangedFilesMetadata(
                    organizationAndTeamData,
                    repository,
                    pullRequest,
                );
            const diff = files?.length ? undefined : await loadDiff();
            const changed = new Map<string, any>();
            for (const file of files ?? [])
                if (file?.path) changed.set(normalizeScanPath(file.path), file);
            for (const file of diff ?? [])
                if (file?.filename)
                    changed.set(normalizeScanPath(file.filename), {
                        path: file.filename,
                    });
            if (!changed.size) return;
            const issues = await this.issuesService.findByFileAndStatus(
                organizationAndTeamData.organizationId,
                repository.id,
                [...changed.values()].map((f) => f.path),
                IssueStatus.OPEN,
            );
            const grouped = new Map<string, IssuesEntity[]>();
            for (const issue of issues ?? []) {
                // Scan findings also require branch, commit and evidence checks.
                if (
                    issue.source === IssueSource.SECURITY_SCAN ||
                    !issue.filePath
                )
                    continue;
                if (
                    issue.repository?.platform &&
                    issue.repository.platform !== repository.platform
                )
                    continue;
                if (
                    issue.repository?.host &&
                    issue.repository.host !== repository.host
                )
                    continue;
                const path = normalizeScanPath(issue.filePath);
                if (!changed.has(path)) continue;
                if (!grouped.has(path)) grouped.set(path, []);
                grouped.get(path)!.push(issue);
            }
            if (!grouped.size) return;
            // Filter the provider's diff before downloading any file.
            const matches = (diff ?? (await loadDiff())).filter(
                (f) => f.filename && grouped.has(normalizeScanPath(f.filename)),
            );
            const removed = new Set(
                matches
                    .filter((f) => f.status === 'removed')
                    .map((f) => normalizeScanPath(f.filename)),
            );
            const remaining = matches.filter((f) => f.status !== 'removed');
            const contents = remaining.length
                ? await this.pullRequestHandlerService.enrichFilesWithContent(
                      organizationAndTeamData,
                      repository,
                      pullRequest,
                      remaining,
                  )
                : [];
            const byPath = new Map(
                contents.map((f) => [
                    normalizeScanPath(f.filename),
                    f.fileContent,
                ]),
            );
            const resolved = new Set<string>();
            for (const [path, openIssues] of grouped) {
                const file = changed.get(path);
                const currentCode = byPath.get(path);
                if (removed.has(path)) {
                    for (const issue of openIssues) resolved.add(issue.uuid);
                    continue;
                }
                if (typeof currentCode !== 'string' || !currentCode.trim())
                    continue;
                const promptData = {
                    filePath: file.path,
                    language: file.suggestions?.[0]?.language || 'unknown',
                    currentCode,
                    issues: openIssues.map((issue) => ({
                        issueId: issue.uuid,
                        title: issue.title,
                        description: issue.description,
                        contributingSuggestionIds:
                            issue.contributingSuggestions?.map(
                                (suggestion) => suggestion.id,
                            ),
                    })),
                };

                const llmResult = await this.kodyIssuesAnalysisService
                    .resolveExistingIssues(context, promptData, byokConfig)
                    .catch(() => null);
                // The analysis service logs failures. A missing verdict leaves
                // this file open without losing confirmed fixes in other files.
                if (llmResult?.issueVerificationResults) {
                    // Only accept ids from this file, even if the model returns
                    // another valid issue id in the same repository.
                    const shownIssueIds = new Set(
                        openIssues.map((issue) => issue.uuid),
                    );
                    for (const resolution of llmResult.issueVerificationResults) {
                        if (!shownIssueIds.has(resolution.issueId)) {
                            this.logger.warn({
                                message:
                                    'Ignoring an issue id the model returned that was not in its prompt',
                                context: KodyIssuesManagementService.name,
                                metadata: {
                                    organizationId:
                                        context.organizationAndTeamData
                                            .organizationId,
                                    teamId: context.organizationAndTeamData
                                        .teamId,
                                    repositoryId: context.repository?.id,
                                    prNumber: context.pullRequest?.number,
                                    filePath: file.path,
                                    // An issue id, not a secret: tells a
                                    // truncated id from a made-up one.
                                    rejectedIssueId: resolution.issueId,
                                },
                            });
                            continue;
                        }
                        if (resolution.isIssuePresentInCode === false)
                            resolved.add(resolution.issueId);
                    }
                }
            }
            if (resolved.size)
                await this.issuesService.resolveOpenReviewIssues(
                    organizationAndTeamData.organizationId,
                    repository.id,
                    [...resolved],
                );
        } catch (error) {
            // See mergeSuggestionsIntoIssues: terminal BYOK → warn, else error.
            this.logger[llmErrorLogLevel(error)]({
                message: 'Error resolving existing issues',
                context: KodyIssuesManagementService.name,
                error,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    repositoryId: context.repository.id,
                    prNumber: context.pullRequest.number,
                },
            });

            return;
        }
    }

    private async filterValidSuggestionsFromPrByStatus(
        prFiles: any[],
    ): Promise<any[]> {
        const discardedStatuses = [
            PriorityStatus.DISCARDED_BY_SAFEGUARD,
            PriorityStatus.DISCARDED_BY_KODY_FINE_TUNING,
            PriorityStatus.DISCARDED_BY_CODE_DIFF,
            // An earlier comment on the PR already raised it (#2097).
            PriorityStatus.DISCARDED_BY_REPEAT,
            PriorityStatus.DISCARDED_BY_REVERSAL,
            PriorityStatus.WITHHELD_BY_REPEAT_CHECK,
            // Its verify run failed; nobody judged it (#2171).
            PriorityStatus.DISCARDED_BY_VERIFY_ERROR,
            // A category the team turned off (#1821).
            PriorityStatus.DISCARDED_BY_CATEGORY,
            // A finder suggestion missing a required field (#1821).
            PriorityStatus.DISCARDED_BY_SCHEMA,
        ];

        return prFiles.reduce((acc: any[], file) => {
            const validSuggestions = (file.suggestions || [])
                .filter((suggestion) => {
                    const isNotImplemented =
                        suggestion.implementationStatus ===
                        ImplementationStatus.NOT_IMPLEMENTED;

                    const isNotDiscarded = !discardedStatuses.includes(
                        suggestion.priorityStatus,
                    );

                    // A single-comment agent's finding is stored only to be
                    // measured; it never became an issue before (#2964).
                    const isSingleCommentFinding = !!suggestion.singleCommentId;

                    return (
                        isNotImplemented &&
                        isNotDiscarded &&
                        !isSingleCommentFinding
                    );
                })
                .map((suggestion) => ({
                    ...suggestion,
                    relevantFile: file.path,
                }));

            return [...acc, ...validSuggestions];
        }, []);
    }

    private groupSuggestionsByFile(suggestions: Partial<CodeSuggestion>[]) {
        return suggestions.reduce((acc, suggestion) => {
            const filePath = suggestion.relevantFile;
            if (!acc[filePath]) {
                acc[filePath] = [];
            }
            acc[filePath].push(suggestion);
            return acc;
        }, {});
    }

    private async processMergeResult(
        context: Pick<
            contextToGenerateIssues,
            'organizationAndTeamData' | 'repository' | 'pullRequest'
        >,
        mergeResult: any,
        newSuggestions: Partial<CodeSuggestion>[],
        /** The issues the model was shown: it may only match one of these. */
        shownIssueIds: Set<string>,
    ): Promise<void> {
        if (!mergeResult?.matches) {
            return;
        }

        // PERF: Create lookup map for O(1) access instead of O(n) find per iteration
        const suggestionsMap = new Map(newSuggestions.map((s) => [s.id, s]));

        const unmatchedSuggestions: Partial<CodeSuggestion>[] = [];
        let pullRequest: Awaited<
            ReturnType<IPullRequestsService['findByNumberAndRepositoryName']>
        >;

        for (const match of mergeResult.matches) {
            const suggestion = suggestionsMap.get(match.suggestionId);

            if (!suggestion) continue;

            // An id the model was not shown (made up, or of another file) is
            // no match: the suggestion becomes an issue of its own.
            if (
                match.existingIssueId &&
                shownIssueIds.has(match.existingIssueId)
            ) {
                pullRequest ??=
                    await this.pullRequestsService.findByNumberAndRepositoryName(
                        context.pullRequest.number,
                        context.repository.name,
                        context.organizationAndTeamData,
                    );

                await this.issuesService.addContributingSuggestions(
                    match.existingIssueId,
                    [
                        this.toContributingSuggestion(
                            suggestion,
                            context.pullRequest.number,
                            pullRequest,
                        ),
                    ],
                    context.organizationAndTeamData.organizationId,
                );
            } else {
                unmatchedSuggestions.push(suggestion);
            }
        }

        if (unmatchedSuggestions.length > 0) {
            await this.createNewIssues(context, unmatchedSuggestions);
        }
    }

    //#region Auxiliary Functions
    public async ageCalculation(issue: IssuesEntity): Promise<string> {
        const days = Math.floor(
            Math.abs(Date.now() - new Date(issue.createdAt).getTime()) /
                86_400_000,
        );
        if (days < 1) return 'today';
        return `${days} ${days === 1 ? 'day' : 'days'} ago`;
    }

    public async buildFilter(
        filters: GetIssuesByFiltersDto & { repositoryIds?: string[] },
    ): Promise<any> {
        const filter: any = {};

        if (filters.title) {
            filter['title'] = literalMatch(filters.title);
        }

        const exactMatchFields = [
            'severity',
            'organizationId',
            'filePath',
            'status',
        ];
        exactMatchFields.forEach((field) => {
            if (filters[field]) {
                filter[field] = filters[field];
            }
        });

        // The API calls it `category`; the stored field is `label`.
        if (filters.category) {
            filter['label'] = filters.category;
        }

        if (filters.repositoryName) {
            filter['repository.name'] = literalMatch(filters.repositoryName);
        }

        if (filters.repositoryIds && filters.repositoryIds) {
            filter['repository.id'] = { $in: filters.repositoryIds };
        }

        if (filters.beforeAt || filters.afterAt) {
            filter['createdAt'] = {};

            if (filters.beforeAt) {
                filter['createdAt'].$lt = new Date(filters.beforeAt);
            }

            if (filters.afterAt) {
                filter['createdAt'].$gt = new Date(filters.afterAt);
            }
        }

        return filter;
    }

    public async getSuggestionByPR(
        organizationId: string,
        prNumber: number,
    ): Promise<ISuggestion[]> {
        const suggestions = await this.pullRequestsService.findSuggestionsByPR(
            organizationId,
            prNumber,
            DeliveryStatus.SENT,
        );

        return suggestions;
    }

    public async enrichContributingSuggestions(
        contributingSuggestions: IContributingSuggestion[],
        organizationId: string,
    ): Promise<IContributingSuggestion[]> {
        // PERF: Use Map of Maps for O(1) lookup instead of O(n) find per iteration
        // Outer Map: prNumber -> Inner Map: suggestionId -> suggestion
        const suggestionsCache = new Map<number, Map<string, ISuggestion>>();

        const enrichedContributingSuggestions = await Promise.all(
            contributingSuggestions.map(async (contributingSuggestion) => {
                if (
                    typeof contributingSuggestion.prNumber !== 'number' ||
                    Number.isNaN(contributingSuggestion.prNumber)
                ) {
                    return contributingSuggestion;
                }

                try {
                    if (
                        !suggestionsCache.has(contributingSuggestion.prNumber)
                    ) {
                        const suggestionsFromPR = await this.getSuggestionByPR(
                            organizationId,
                            contributingSuggestion.prNumber,
                        );
                        // Convert array to Map for O(1) lookups
                        const suggestionsMap = new Map(
                            suggestionsFromPR.map((s) => [s.id, s]),
                        );
                        suggestionsCache.set(
                            contributingSuggestion.prNumber,
                            suggestionsMap,
                        );
                    }

                    const suggestionsMap = suggestionsCache.get(
                        contributingSuggestion.prNumber,
                    );

                    const fullSuggestion = suggestionsMap?.get(
                        contributingSuggestion.id,
                    );

                    if (fullSuggestion) {
                        return {
                            ...contributingSuggestion,
                            existingCode: fullSuggestion.existingCode,
                            improvedCode: fullSuggestion.improvedCode,
                            startLine: fullSuggestion.relevantLinesStart,
                            endLine: fullSuggestion.relevantLinesEnd,
                            oneSentenceSummary:
                                fullSuggestion.oneSentenceSummary,
                            suggestionContent:
                                fullSuggestion.fullExplanation ||
                                fullSuggestion.suggestionContent,
                            language: fullSuggestion.language,
                            label: fullSuggestion.label,
                            severity: fullSuggestion.severity,
                            relevantFile: fullSuggestion.relevantFile,
                            brokenKodyRulesIds:
                                fullSuggestion.brokenKodyRulesIds,
                            //prAuthor: fullSuggestion.user.username,
                        };
                    }
                    return contributingSuggestion;
                } catch {
                    return contributingSuggestion;
                }
            }),
        );

        return enrichedContributingSuggestions;
    }

    public async clearIssuesCache(organizationId: string): Promise<void> {
        try {
            const cacheKey = `issues_${organizationId}`;
            await this.cacheService.removeFromCache(cacheKey);

            this.logger.log({
                context: KodyIssuesManagementService.name,
                message: `Cache cleared for organization ${organizationId}`,
                metadata: {
                    organizationId,
                    cacheKey,
                },
            });
        } catch (error) {
            this.logger.error({
                context: KodyIssuesManagementService.name,
                message: `Error clearing cache for organization ${organizationId}`,
                error,
                metadata: {
                    organizationId,
                },
            });
        }
    }

    private applyIssuesFilters(
        issuesConfigValue: IssueCreationConfig,
        allSuggestions: CodeSuggestion[],
    ): CodeSuggestion[] {
        if (!issuesConfigValue) {
            return allSuggestions;
        }

        if (typeof issuesConfigValue === 'boolean') {
            return issuesConfigValue ? allSuggestions : [];
        }

        const { severityFilters, sourceFilters } = issuesConfigValue;

        return allSuggestions.filter((suggestion) => {
            const severity = suggestion?.severity as any;

            if (severityFilters?.minimumSeverity) {
                const order = Object.values(SeverityLevel);
                const idx = order.indexOf(severity);
                const minIdx = order.indexOf(
                    severityFilters.minimumSeverity as any,
                );

                if (idx > minIdx) return false;
            }
            if (
                severityFilters?.allowedSeverities?.length &&
                !severityFilters.allowedSeverities.includes(severity)
            )
                return false;

            if (
                !sourceFilters?.includeCodeReviewEngine &&
                suggestion?.label !== 'kody_rules'
            )
                return false;
            if (
                !sourceFilters?.includeKodyRules &&
                suggestion?.label === 'kody_rules'
            )
                return false;
            return true;
        });
    }
    //#endregion
}
