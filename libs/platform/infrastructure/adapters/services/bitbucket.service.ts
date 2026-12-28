import { Injectable, Inject, BadRequestException } from '@nestjs/common';
import { type OwnApprovalState } from '@libs/platform/domain/platformIntegrations/types/codeManagement/own-approval-state';
import { ModuleRef } from '@nestjs/core';
import { IntegrationServiceDecorator } from '@libs/common/utils/decorators/integration-service.decorator';
import { dataCenterConfigsForWebhook } from '@libs/common/utils/webhooks/webhook-source-host';
import { IntegrationConfigKey, PlatformType } from '@libs/core/domain/enums';
import { ICodeManagementService } from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';
import type {
    ReadCommentParams,
    StoredComment,
} from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import {
    IIntegrationService,
    INTEGRATION_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrations/contracts/integration.service.contracts';

import { BitbucketCloudService } from './bitbucket/bitbucket-cloud.service';
import { BitbucketDataCenterService } from './bitbucket/bitbucket-data-center.service';
import { BitbucketAuthDetail } from '@libs/integrations/domain/authIntegrations/types/bitbucket-auth-detail.type';
import { createLogger } from '@libs/core/log/logger';
import {
    INTEGRATION_CONFIG_SERVICE_TOKEN,
    IIntegrationConfigService,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import { IntegrationConfigEntity } from '@libs/integrations/domain/integrationConfigs/entities/integration-config.entity';
import { ReactionsInComments } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import { RepositoryAccessDiagnosis } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositoryAccessDiagnosis.type';
import {
    CodeManagementIssue,
    GetIssueParams,
    ListIssuesParams,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/issues.type';
import { formatBitbucketSuggestionBody } from '@libs/common/utils/codeManagement/bitbucket-suggestion-comment';
import { isKodyAuthoredBody } from '@libs/common/utils/kody-identifiers';
import {
    getTranslationsForLanguageByCategory,
    TranslationsCategory,
} from '@libs/common/utils/translations/translations';
import { LanguageValue } from '@libs/core/domain/enums/language-parameter.enum';
import { Repositories } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositories.type';
import { WebhookSetupResult } from '@libs/platform/domain/platformIntegrations/types/codeManagement/webhook-setup.type';
import { PullRequestAuthor } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import {
    IPullRequestsService,
    PULL_REQUESTS_SERVICE_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';

import { RepositoryDownloadTokenError } from './github/repository-download-token';
import type {
    RepositoryArchiveAnswer,
    RepositoryArchiveRequest,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/repository-archive.type';

const PULL_REQUEST_AUTHORS_WINDOW_DAYS = 60;

@Injectable()
@IntegrationServiceDecorator(PlatformType.BITBUCKET, 'codeManagement')
export class BitbucketService implements Omit<
    ICodeManagementService,
    | 'getOrganizations'
    | 'getListOfValidReviews'
    | 'getUserByEmailOrName'
    | 'getPullRequestReviewThreads'
    | 'getUserById'
    | 'getDataForCalculateDeployFrequency'
    | 'getCommitsByReleaseMode'
    | 'getAuthenticationOAuthToken'
> {
    private readonly logger = createLogger(BitbucketService.name);

    constructor(
        private readonly bitbucketCloudService: BitbucketCloudService,
        private readonly bitbucketDataCenterService: BitbucketDataCenterService,

        @Inject(INTEGRATION_SERVICE_TOKEN)
        private readonly integrationService: IIntegrationService,

        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,

        private readonly moduleRef: ModuleRef,
    ) {}

    private async getImplementation(
        organizationAndTeamData?: OrganizationAndTeamData,
        requestedHost?: string,
    ): Promise<any> {
        if (requestedHost !== undefined && typeof requestedHost !== 'string') {
            throw new BadRequestException('Bitbucket host must be a string.');
        }

        // A request that carries a Data Center host is a first-time setup: no
        // auth is stored yet, so the lookup below cannot answer, and Cloud
        // would take the call and report a connection it never made (#2570).
        if (requestedHost?.trim()) {
            return this.bitbucketDataCenterService;
        }

        if (!organizationAndTeamData) {
            return this.bitbucketCloudService;
        }

        try {
            const authDetails =
                await this.integrationService.getPlatformAuthDetails<BitbucketAuthDetail>(
                    organizationAndTeamData,
                    PlatformType.BITBUCKET,
                );

            const host = authDetails?.host?.trim();

            if (host) {
                return this.bitbucketDataCenterService;
            }

            return this.bitbucketCloudService;
        } catch (error) {
            return this.bitbucketCloudService;
        }
    }

    async listIssues(params: ListIssuesParams): Promise<CodeManagementIssue[]> {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.listIssues(params);
    }

    async getIssue(
        params: GetIssueParams,
    ): Promise<CodeManagementIssue | null> {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getIssue(params);
    }

    // Bitbucket Cloud has an issue tracker; Data Center / Server does not.
    async supportsIssues(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<boolean> {
        const impl = await this.getImplementation(organizationAndTeamData);
        return impl === this.bitbucketCloudService;
    }

    // =====================================================================
    // DIRECT IMPLEMENTATIONS (Pure logic, DB queries, or Stubs)
    // =====================================================================

    async findTeamAndOrganizationIdByConfigKey(
        params: any,
    ): Promise<IntegrationConfigEntity | null> {
        try {
            // Bitbucket Data Center numbers repositories per server: a
            // config takes the event only with the same project key and slug.
            if (params?.dataCenterRepository) {
                const repositoryId = String(params?.repository?.id ?? '');
                const configs =
                    await this.integrationConfigService.findIntegrationConfigWithTeams(
                        IntegrationConfigKey.REPOSITORIES,
                        repositoryId,
                        PlatformType.BITBUCKET,
                    );
                return (
                    dataCenterConfigsForWebhook(configs, {
                        ...params.dataCenterRepository,
                        repositoryId,
                    })[0] ?? null
                );
            }

            // Scoped to this platform's active integrations, as GitHub's
            // is: the id alone also matches repositories of other platforms.
            const integrationConfig =
                await this.integrationConfigService.findOne({
                    configKey: IntegrationConfigKey.REPOSITORIES,
                    configValue: [{ id: params?.repository?.id?.toString() }],
                    integration: {
                        status: true,
                        platform: PlatformType.BITBUCKET,
                    },
                });

            return integrationConfig &&
                integrationConfig?.configValue?.length > 0
                ? integrationConfig
                : null;
        } catch (err) {
            this.logger.error({
                message: 'Error to find team and organization id by config key',
                context: BitbucketService.name,
                serviceName:
                    'BitbucketService findTeamAndOrganizationIdByConfigKey',
                error: err,
                metadata: { params },
            });
            throw new BadRequestException(err);
        }
    }

    async countReactions(params: {
        comments: any[];
        pr: any;
        summaryIds?: (number | string)[];
    }): Promise<any[]> {
        try {
            const { comments, pr } = params;
            const summaryIds = new Set(params.summaryIds);
            const thumbsUpText = '👍';
            const thumbsDownText = '👎';

            const commentsWithNumberOfReactions = comments
                .filter(
                    (comment: any) =>
                        Array.isArray(comment.replies) &&
                        (comment.replies.length > 0 || summaryIds.has(comment.id)),
                )
                .map((comment: any) => {
                    comment.totalReactions = 0;
                    comment.thumbsUp = 0;
                    comment.thumbsDown = 0;

                    const userReactions = new Map();

                    comment.replies.forEach((reply: any) => {
                        const replyBody = reply?.content?.raw;
                        // Kody's own replies (the prompt reply, conversation
                        // answers) carry its chip and are not feedback.
                        if (isKodyAuthoredBody(replyBody)) return;
                        const userId = reply.user.uuid;

                        if (!userReactions.has(userId)) {
                            userReactions.set(userId, {
                                thumbsUp: false,
                                thumbsDown: false,
                            });
                        }

                        const userReaction = userReactions.get(userId);

                        if (
                            replyBody?.includes(thumbsUpText) &&
                            !userReaction.thumbsUp
                        ) {
                            comment.thumbsUp++;
                            userReaction.thumbsUp = true;
                        }

                        if (
                            replyBody?.includes(thumbsDownText) &&
                            !userReaction.thumbsDown
                        ) {
                            comment.thumbsDown++;
                            userReaction.thumbsDown = true;
                        }
                    });

                    comment.totalReactions =
                        comment.thumbsUp + comment.thumbsDown;
                    return comment;
                });

            const reactionsInComments: ReactionsInComments[] =
                commentsWithNumberOfReactions
                    .filter(
                        (comment) =>
                            comment.totalReactions > 0 || summaryIds.has(comment.id),
                    )
                    .map((comment: any) => ({
                        reactions: {
                            thumbsUp: comment.thumbsUp,
                            thumbsDown: comment.thumbsDown,
                        },
                        comment: {
                            id: comment.id,
                            body: comment.body,
                            pull_request_review_id: pr.pull_number,
                        },
                        pullRequest: {
                            id: pr.id,
                            number: pr.pull_number,
                            repository: {
                                id: pr.repository.id,
                                fullName: pr.repository.name,
                            },
                        },
                    }));

            return reactionsInComments;
        } catch (error) {
            this.logger.error({
                message: `Error when trying to count reactions in PR${params.pr.pull_number}`,
                context: BitbucketService.name,
                serviceName: 'BitbucketService countReactions',
                error: error,
                metadata: { params },
            });
            return [];
        }
    }

    formatReviewCommentBody(params: {
        suggestion: any;
        repository: { name: string; language: string };
        includeHeader?: boolean;
        includeFooter?: boolean;
        language?: string;
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<string> {
        const {
            suggestion,
            includeHeader = true,
            includeFooter = true,
            language,
        } = params;
        const translations = getTranslationsForLanguageByCategory(
            language as LanguageValue,
            TranslationsCategory.ReviewComment,
        );

        // No code here: on Bitbucket the fix goes in a threaded reply.
        return Promise.resolve(
            formatBitbucketSuggestionBody({
                label: suggestion?.label,
                severity: suggestion?.severity,
                title: suggestion?.oneSentenceSummary,
                body: suggestion?.suggestionContent,
                actionStatement:
                    suggestion?.clusteringInformation?.actionStatement,
                feedback: translations.feedbackReply || translations.feedback,
                includeHeader,
                includeFooter,
            }),
        );
    }

    // --- Not Implemented Stubs ---
    getWorkflows(params: any): Promise<any[]> {
        throw new Error('Method not implemented.');
    }
    addReactionToPR(params: any): Promise<void> {
        throw new Error('Method not implemented.');
    }
    addReactionToComment(params: any): Promise<void> {
        throw new Error('Method not implemented.');
    }
    removeReactionsFromPR(params: any): Promise<void> {
        throw new Error('Method not implemented.');
    }
    removeReactionsFromComment(params: any): Promise<void> {
        throw new Error('Method not implemented.');
    }
    minimizeComment(params: any): Promise<any | null> {
        throw new Error('Method not implemented.');
    }

    // =====================================================================
    // DELEGATED METHODS (Requires API Calls)
    // =====================================================================

    async findRepositoryByName(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.findRepositoryByName(params);
    }

    async createPullRequestWithFiles(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.createPullRequestWithFiles(params);
    }

    async uploadFiles(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.uploadFiles(params);
    }

    async getPullRequestAuthors(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        if (impl === this.bitbucketCloudService) {
            return this.getCloudPullRequestAuthors(
                params.organizationAndTeamData,
                params.requireLoaded === true,
            );
        }
        return impl.getPullRequestAuthors(params);
    }

    /**
     * Bitbucket Cloud meters 1,000 repository-data requests per hour per
     * user, and listing recent authors from the API cost at least one request
     * per configured repository. The PRs are already stored from webhooks and
     * the backfill, so the authors are read from there at no API cost.
     */
    private async getCloudPullRequestAuthors(
        organizationAndTeamData: OrganizationAndTeamData,
        requireLoaded: boolean,
    ): Promise<PullRequestAuthor[]> {
        const repositories =
            ((await this.bitbucketCloudService.findOneByOrganizationAndTeamDataAndConfigKey(
                organizationAndTeamData,
                IntegrationConfigKey.REPOSITORIES,
            )) as Repositories[] | null) ?? [];

        const since = new Date();
        since.setDate(since.getDate() - PULL_REQUEST_AUTHORS_WINDOW_DAYS);

        const pullRequestsService = this.moduleRef.get<IPullRequestsService>(
            PULL_REQUESTS_SERVICE_TOKEN,
            { strict: false },
        );
        const repositoryIds = repositories
            .map((repo) => repo.id)
            .filter(Boolean);
        const rows =
            await pullRequestsService.findPullRequestAuthorsOpenedSince(
                since.toISOString(),
                organizationAndTeamData.organizationId,
                repositoryIds,
            );

        // No recent author is a real answer only once PRs have been stored
        // for these repositories. Before the first backfill or webhook it
        // means "not loaded yet": fine for everyone else, but the seat prune
        // (requireLoaded) must not read it as "nobody opened a PR".
        if (
            requireLoaded &&
            rows.length === 0 &&
            repositoryIds.length > 0 &&
            !(await pullRequestsService.hasStoredPullRequests(
                organizationAndTeamData.organizationId,
                repositoryIds,
            ))
        ) {
            throw new Error(
                'No pull requests stored yet for the configured Bitbucket repositories',
            );
        }

        // Stored ids come with or without braces depending on the path that
        // saved the PR; seats and workspace members carry them without.
        const authors = new Map<string, PullRequestAuthor>();
        for (const row of rows) {
            const id = row.id.replace(/[{}]/g, '');
            if (!id || authors.has(id)) continue;
            authors.set(id, {
                id,
                name: row.name || row.username || id,
                type: 'user',
            });
        }

        return [...authors.values()].sort((a, b) =>
            a.name.localeCompare(b.name),
        );
    }

    async getPullRequestsWithChangesRequested(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getPullRequestsWithChangesRequested(params);
    }

    async getCloneParams(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getCloneParams(params);
    }

    async getPullRequests(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getPullRequests(params);
    }

    async getPullRequestsForAuthors(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getPullRequestsForAuthors(params);
    }

    async getPullRequest(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getPullRequest(params);
    }

    async getRepositories(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getRepositories(params);
    }

    async getListMembers(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getListMembers(params);
    }

    /** Data Center reads the permission; Cloud asks the workspace permissions (undefined when it cannot). */
    async userCanWrite(params: any): Promise<boolean | undefined> {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.userCanWrite?.(params);
    }

    /**
     * Read on the connection's own implementation: Cloud and Data Center
     * store comments apart, so a failed lookup of the stored auth throws
     * rather than reading a Data Center comment on Cloud.
     */
    async readComment(
        params: ReadCommentParams,
    ): Promise<StoredComment | null | undefined> {
        const impl = await this.getRuntimeImplementation(
            params.organizationAndTeamData,
        );
        return impl.readComment?.(params);
    }

    // Kody Runtime source and reads: each forwards to the connection's
    // implementation (codeManagement.service.ts checks the method here).

    /**
     * The connection's implementation for a Kody Runtime call. Unlike
     * getImplementation, a failed lookup of the stored auth is thrown, never
     * read as Cloud: a Data Center connection's credential must not go to
     * Bitbucket Cloud because the lookup was unavailable.
     */
    private async getRuntimeImplementation(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<any> {
        const authDetails =
            await this.integrationService.getPlatformAuthDetails<BitbucketAuthDetail>(
                organizationAndTeamData,
                PlatformType.BITBUCKET,
            );
        return authDetails?.host?.trim()
            ? this.bitbucketDataCenterService
            : this.bitbucketCloudService;
    }

    async streamRepositoryArchive(
        params: RepositoryArchiveRequest,
    ): Promise<RepositoryArchiveAnswer> {
        const impl = await this.getRuntimeImplementation(
            params.organizationAndTeamData,
        );
        if (!impl.streamRepositoryArchive) {
            throw new RepositoryDownloadTokenError(
                'unsupported_auth',
                'This Bitbucket connection cannot download a source archive',
            );
        }
        return impl.streamRepositoryArchive(params);
    }

    async repositorySourceApiHost(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<string> {
        const impl = await this.getRuntimeImplementation(organizationAndTeamData);
        if (!impl.repositorySourceApiHost) {
            throw new RepositoryDownloadTokenError(
                'unsupported_auth',
                'This Bitbucket connection cannot download a source archive',
            );
        }
        return impl.repositorySourceApiHost(organizationAndTeamData);
    }

    async getDefaultBranchHead(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; owner?: string };
    }): Promise<{ branch: string; sha: string } | null> {
        const impl = await this.getRuntimeImplementation(
            params.organizationAndTeamData,
        );
        return impl.getDefaultBranchHead?.(params);
    }

    async getFileContentAtRef(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; owner?: string };
        path: string;
        ref: string;
        maxBytes: number;
    }): Promise<string | null> {
        const impl = await this.getRuntimeImplementation(
            params.organizationAndTeamData,
        );
        return impl.getFileContentAtRef?.(params);
    }

    async verifyConnection(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.verifyConnection(params);
    }

    async getPullRequestsWithFiles(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getPullRequestsWithFiles(params);
    }

    async getPullRequestsForRTTM(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getPullRequestsForRTTM(params);
    }

    async getCommits(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getCommits(params);
    }

    async getFilesByPullRequestId(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getFilesByPullRequestId(params);
    }

    async getChangedFilesSinceLastCommit(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getChangedFilesSinceLastCommit(params);
    }

    async getPullRequestFilesAtCommit(
        params: Parameters<
            ICodeManagementService['getPullRequestFilesAtCommit']
        >[0],
    ) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getPullRequestFilesAtCommit(params);
    }

    async createReviewComment(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.createReviewComment(params);
    }

    async createCommentInPullRequest(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.createCommentInPullRequest(params);
    }

    async getRepositoryContentFile(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getRepositoryContentFile(params);
    }

    async getPullRequestByNumber(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getPullRequestByNumber(params);
    }

    async getCheckEvidence(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        // Data Center has no implementation yet; the facade treats a missing
        // method as "no evidence", so answer that here instead of throwing.
        if (typeof impl.getCheckEvidence !== 'function') {
            return [];
        }
        return impl.getCheckEvidence(params);
    }

    async getCommitsForPullRequestForCodeReview(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getCommitsForPullRequestForCodeReview(params);
    }

    async createIssueComment(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.createIssueComment(params);
    }

    async createSingleIssueComment(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.createSingleIssueComment(params);
    }

    async updateIssueComment(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.updateIssueComment(params);
    }

    async markReviewCommentAsResolved(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.markReviewCommentAsResolved(params);
    }

    async getDefaultBranch(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getDefaultBranch(params);
    }

    async getPullRequestReviewComment(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getPullRequestReviewComment(params);
    }

    async createResponseToComment(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.createResponseToComment(params);
    }

    async updateDescriptionInPullRequest(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.updateDescriptionInPullRequest(params);
    }

    async getLanguageRepository(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getLanguageRepository(params);
    }

    async createAuthIntegration(params: any) {
        // The submitted host decides, not the stored one: on the first Data
        // Center connection there is nothing stored to read, and a new
        // connection beside a Data Center one is Cloud when it names no host.
        const impl =
            params?.newConnection && !params?.host?.trim()
                ? this.bitbucketCloudService
                : await this.getImplementation(
                      params?.organizationAndTeamData,
                      params?.host,
                  );
        return impl.createAuthIntegration(params);
    }

    async updateAuthIntegration(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.updateAuthIntegration(params);
    }

    async createOrUpdateIntegrationConfig(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.createOrUpdateIntegrationConfig(params);
    }

    async createWebhook(organizationAndTeamData: OrganizationAndTeamData) {
        const impl = await this.getImplementation(organizationAndTeamData);
        return impl.createWebhook(organizationAndTeamData);
    }

    async getAuthDetails(organizationAndTeamData: OrganizationAndTeamData) {
        const impl = await this.getImplementation(organizationAndTeamData);
        return impl.getAuthDetails(organizationAndTeamData);
    }

    async findOneByOrganizationAndTeamDataAndConfigKey(
        organizationAndTeamData: OrganizationAndTeamData,
        configKey: any,
    ) {
        const impl = await this.getImplementation(organizationAndTeamData);
        return impl.findOneByOrganizationAndTeamDataAndConfigKey(
            organizationAndTeamData,
            configKey,
        );
    }

    async authenticateWithToken(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.authenticateWithToken(params);
    }

    async handleIntegration(
        authDetails: any,
        organizationAndTeamData: OrganizationAndTeamData,
    ) {
        const impl = await this.getImplementation(organizationAndTeamData);
        return impl.handleIntegration(authDetails, organizationAndTeamData);
    }

    async addAccessToken(
        organizationAndTeamData: OrganizationAndTeamData,
        authDetails: any,
    ) {
        const impl = await this.getImplementation(organizationAndTeamData);
        return impl.addAccessToken(organizationAndTeamData, authDetails);
    }

    async addIntegration(
        organizationAndTeamData: OrganizationAndTeamData,
        authIntegrationId: string,
    ) {
        const impl = await this.getImplementation(organizationAndTeamData);
        return impl.addIntegration(organizationAndTeamData, authIntegrationId);
    }

    async mergePullRequest(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.mergePullRequest(params);
    }

    async getReviewStatusByPullRequest(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getReviewStatusByPullRequest(params);
    }

    async getOwnApprovalState(params: any): Promise<OwnApprovalState | null> {
        // A connection that cannot be read is not guessed to be Cloud: the
        // state stays unknown.
        const impl = await this.getRuntimeImplementation(
            params.organizationAndTeamData,
        ).catch(() => undefined);
        // Data Center's Auto Unapprove leaves no trace that tells it from a
        // person withdrawing the approval: it has no reader.
        return (await impl?.getOwnApprovalState?.(params)) ?? null;
    }

    async checkIfPullRequestShouldBeApproved(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.checkIfPullRequestShouldBeApproved(params);
    }

    async approvePullRequest(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.approvePullRequest(params);
    }

    async dismissOwnPullRequestApprovals(params: any): Promise<number> {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.dismissOwnPullRequestApprovals(params);
    }

    async dismissOwnPullRequestChangeRequests(params: any): Promise<number> {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.dismissOwnPullRequestChangeRequests(params);
    }

    async requestChangesPullRequest(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.requestChangesPullRequest(params);
    }

    async getAllCommentsInPullRequest(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getAllCommentsInPullRequest(params);
    }

    async getPullRequestsByRepository(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getPullRequestsByRepository(params);
    }

    async getUserByUsername(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getUserByUsername(params);
    }

    async getCurrentUser(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getCurrentUser(params);
    }

    async getPullRequestReviewComments(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getPullRequestReviewComments(params);
    }

    async getAnsweredReviewThreadRootIds(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        if (typeof impl.getAnsweredReviewThreadRootIds !== 'function') {
            return null;
        }
        return impl.getAnsweredReviewThreadRootIds(params);
    }

    async isWebhookActive(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.isWebhookActive(params);
    }

    async ensureRepositoryWebhooks(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositories: Repositories[];
    }): Promise<WebhookSetupResult> {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.ensureRepositoryWebhooks(params);
    }

    async diagnoseRepositoryAccess(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; fullName?: string };
    }): Promise<RepositoryAccessDiagnosis> {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.diagnoseRepositoryAccess(params);
    }

    async deleteWebhook(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.deleteWebhook(params);
    }

    async getRepositoryTreeByDirectory(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getRepositoryTreeByDirectory(params);
    }

    async getRepositoryTree(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getRepositoryTree(params);
    }

    async getRepositoryAllFiles(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getRepositoryAllFiles(params);
    }

    async updateResponseToComment(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.updateResponseToComment(params);
    }

    async isDraftPullRequest(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.isDraftPullRequest(params);
    }

    async getRepositoryContentBatch(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getRepositoryContentBatch(params);
    }

    async getUsersByUsername(params: any) {
        const impl = await this.getImplementation(
            params.organizationAndTeamData,
        );
        return impl.getUsersByUsername(params);
    }
}
