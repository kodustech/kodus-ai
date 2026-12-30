import { connectionCacheScope } from '@libs/integrations/domain/integrations/utils/connection-cache-scope';
import {
    gitlabOwnApprovalState,
    type OwnApprovalState,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/own-approval-state';
import { isTransientProviderError } from './transient-provider-error';
import { buildGitlabLineRange } from '@libs/common/utils/gitlab-line-range';
import { withChangeRequestExitNote } from '@libs/common/utils/codeManagement/changeRequestNote';
import { answeredReviewThreads } from '@libs/common/utils/codeManagement/answered-review-threads';
import { connectionScope } from '@libs/integrations/domain/integrations/utils/connection-scope';
import { assertGitServerUrlAllowed } from './git-server-url.guard';
import {
    integrationGuardedFetch,
    integrationRequestGuard,
} from '@libs/llm/gateway-address-guard';
import type {
    RepositoryArchiveAnswer,
    RepositoryArchiveRequest,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/repository-archive.type';
import {
    COMMIT_SHA_PATTERN,
    RepositoryDownloadTokenError,
} from './github/repository-download-token';
import { instanceConfigsForWebhook } from '@libs/common/utils/webhooks/webhook-source-host';
import type {
    ApprovalTeamMembership,
    ApprovalTeamMembershipParams,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/approvalTeamMembership.type';
import {
    CommitSchema,
    ExpandedMergeRequestSchema,
    Gitlab,
    MergeRequestSchema,
    MergeRequestSchemaWithBasicLabels,
    RepositoryTreeSchema,
} from '@gitbeaker/rest';
import { is429Error } from '@libs/core/infrastructure/http/rate-limit-retry';
import {
    BadRequestException,
    ConflictException,
    Inject,
    Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import {
    IPullRequestsService,
    PULL_REQUESTS_SERVICE_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import axios from 'axios';
import pLimit from 'p-limit';
import { v4 as uuidv4 } from 'uuid';

import { INTEGRATION_REQUEST_TIMEOUT_MS } from '@libs/core/infrastructure/http/integration-timeouts';

import { Reaction } from '@libs/code-review/domain/codeReviewFeedback/enums/codeReviewCommentReaction.enum';
import { decrypt, encrypt } from '@libs/common/utils/crypto';
import { fitPRDescription } from '@libs/code-review/utils/fit-pr-description';
import { IntegrationServiceDecorator } from '@libs/common/utils/decorators/integration-service.decorator';
import { resolveGitlabDraftStatus } from '@libs/common/utils/webhooks/gitlab-draft.utils';
import { CacheService } from '@libs/core/cache/cache.service';
import {
    deriveWebhookSecret,
    signsExistingWebhooks,
    webhookSecretUpgradePolicy,
} from '@libs/common/utils/webhooks/webhookSignature';
import {
    CreateAuthIntegrationResult,
    CreateAuthIntegrationStatus,
    GitlabPullRequestState,
    IntegrationCategory,
    IntegrationConfigKey,
    LanguageValue,
    PlatformType,
    PullRequestState,
} from '@libs/core/domain/enums';
import {
    CommentResult,
    FileChange,
    Repository,
    ReviewComment,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { Commit } from '@libs/core/infrastructure/config/types/general/commit.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { TreeItem } from '@libs/core/infrastructure/config/types/general/tree.type';
import {
    AUTH_INTEGRATION_SERVICE_TOKEN,
    IAuthIntegrationService,
} from '@libs/integrations/domain/authIntegrations/contracts/auth-integration.service.contracts';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import {
    IIntegrationService,
    INTEGRATION_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrations/contracts/integration.service.contracts';
import { MCPManagerService } from '@libs/mcp-server/services/mcp-manager.service';
import { ICodeManagementService } from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';
import type {
    ReadCommentParams,
    StoredComment,
} from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';

import { createLogger } from '@libs/core/log/logger';
import { hasKodyMarker } from '@libs/common/utils/codeManagement/codeCommentMarkers';
import { getCodeReviewBadge } from '@libs/common/utils/codeManagement/codeReviewBadge';
import { getSuggestionShield } from '@libs/common/utils/codeManagement/labels';
import { getSeverityLevelShield } from '@libs/common/utils/codeManagement/severityLevel';
import {
    formatFixBlock,
    formatTitleLine,
    resolveAgentPrompt,
} from '@libs/common/utils/codeManagement/suggestion-comment-blocks';
import {
    isFileMatchingGlob,
    isFileMatchingGlobCaseInsensitive,
} from '@libs/common/utils/glob-utils';
import {
    getTranslationsForLanguageByCategory,
    TranslationsCategory,
} from '@libs/common/utils/translations/translations';
import { GitlabAuthDetail } from '@libs/integrations/domain/authIntegrations/types/gitlab-auth-detail.type';
import { IntegrationConfigEntity } from '@libs/integrations/domain/integrationConfigs/entities/integration-config.entity';
import { IntegrationEntity } from '@libs/integrations/domain/integrations/entities/integration.entity';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';
import {
    CodeManagementConnectionStatus,
    PullRequestFileChange,
} from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';
import { GitCloneParams } from '@libs/platform/domain/platformIntegrations/types/codeManagement/gitCloneParams.type';
import {
    CodeManagementIssue,
    GetIssueParams,
    ListIssuesParams,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/issues.type';
import {
    CheckEvidence,
    CheckEvidenceConclusion,
    CheckEvidenceStatus,
    GetCheckEvidenceParams,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/checkEvidence.type';
import {
    PullRequest,
    PullRequestAuthor,
    PullRequestCodeReviewTime,
    PullRequestReviewComment,
    PullRequestReviewState,
    PullRequestWithFiles,
    ReviewThreadPerson,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import {
    isDeniedStatus,
    providerErrorStatus,
    RepositoryAccessDiagnosis,
    summarizeProviderError,
    UNKNOWN_REPOSITORY_ACCESS,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositoryAccessDiagnosis.type';
import { Repositories } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositories.type';
import { RepositoryFile } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositoryFile.type';
import {
    buildDefaultSourceBranchName,
    DEFAULT_COMMIT_MESSAGE,
    DEFAULT_PR_TITLE,
    EMPTY_REPO_DEFAULT_BRANCH,
    EMPTY_REPO_SEED_COMMIT_MESSAGE,
    EMPTY_REPO_SEED_CONTENT,
    EMPTY_REPO_SEED_PATH,
} from './code-management-defaults.constants';
import {
    isGitlabRateLimitError,
    toGitlabRateLimitError,
} from './gitlab-rate-limit.util';
import { gitlabRequesterFn } from './gitlab-request-handler';
import { listingFailed } from './repository-listing';
import {
    logIntegrationLinkFailure,
    toIntegrationLinkError,
} from './integration-link-error';
import {
    failWebhookSetupForAll,
    runWebhookSetup,
    WebhookSetupResult,
} from './webhook-setup/webhook-setup';

/**
 * Award emojis are the one reaction source that costs a request per comment —
 * GitLab has no inline count, unlike GitHub. A merge request with 40 Kody
 * comments used to fire 40 simultaneous requests, and the reactions cron does
 * that for every PR at once. Capped here so the per-PR burst is bounded
 * regardless of how many comments Kody left.
 */
const AWARD_EMOJI_CONCURRENCY = 5;

/**
 * gitbeaker 44 types `Repositories.allRepositoryTrees` as keyset-only. GitLab
 * also pages the tree by offset, which is what these calls have always sent
 * (no `pagination` param, followed through the `Link` header) and what every
 * self-managed version answers; the request is the same one 43.x built.
 */
type OffsetTreeOptions = Parameters<
    InstanceType<typeof Gitlab>['Repositories']['allRepositoryTrees']
>[1] & { showExpanded?: false };

/**
 * gitbeaker's `.all()` follows the `link` header until the collection is
 * exhausted, and without `perPage` that walks GitLab's default of 20 per page
 * — a merge request with 200 discussions costs 10 sequential round trips
 * instead of 2. 100 is the ceiling GitLab accepts.
 */
const GITLAB_MAX_PER_PAGE = 100;

const PULL_REQUEST_AUTHORS_WINDOW_DAYS = 60;

const GITLAB_USER_LOOKUP_CONCURRENCY = 5;
const GITLAB_AUTHOR_SEARCH_MAX_PAGES = 20;

/**
 * The auth mode of a GitLab record whose `authMode` predates the field: an
 * OAuth record carries a refresh token and a PAT never does.
 *
 * Only the settings card reads this. `isSetupComplete` keeps treating a missing
 * mode as OAuth (its TOKEN branch does not require repositories), and
 * `getAuthDetails` keeps the same default because `instanceGitlabApi` uses the
 * mode to tell a raw token from an encrypted one.
 */
export function deriveGitlabAuthMode(
    authDetails?: { authMode?: AuthMode; refreshToken?: string } | null,
): AuthMode {
    if (authDetails?.authMode) {
        return authDetails.authMode;
    }
    return authDetails?.refreshToken ? AuthMode.OAUTH : AuthMode.TOKEN;
}

// Overlapping reconciliations are ordered by OBSERVATION START in
// `recordWebhookCreationFailures` (#2003 review). A module-level queue used to
// sit here instead: it only serialised writes inside one process while the API
// runs several instances, and it ordered by finishing time rather than by when
// a run began observing.

@Injectable()
@IntegrationServiceDecorator(PlatformType.GITLAB, 'codeManagement')
export class GitlabService implements Omit<
    ICodeManagementService,
    | 'getOrganizations'
    | 'getPullRequestsWithChangesRequested'
    | 'getListOfValidReviews'
    | 'getPullRequestReviewThreads'
    | 'getAuthenticationOAuthToken'
    | 'getCommitsByReleaseMode'
    | 'getDataForCalculateDeployFrequency'
> {
    private readonly logger = createLogger(GitlabService.name);

    constructor(
        @Inject(INTEGRATION_SERVICE_TOKEN)
        private readonly integrationService: IIntegrationService,

        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,

        @Inject(AUTH_INTEGRATION_SERVICE_TOKEN)
        private readonly authIntegrationService: IAuthIntegrationService,

        private readonly configService: ConfigService,
        private readonly cacheService: CacheService,
        private readonly mcpManagerService?: MCPManagerService,
        private readonly moduleRef?: ModuleRef,
    ) {}

    /**
     * Read from the stored pull requests, as Bitbucket Cloud does: scanning
     * merge requests through the API cost one request per configured
     * repository plus one user lookup per merge request, which is what hit
     * GitLab's rate limit on large installs.
     */
    async getPullRequestAuthors(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        determineBots?: boolean;
        requireLoaded?: boolean;
    }): Promise<PullRequestAuthor[]> {
        try {
            return await this.readStoredPullRequestAuthors(params);
        } catch (err) {
            this.logger.error({
                message: 'Error in getPullRequestAuthors',
                context: GitlabService.name,
                error: err,
                metadata: {
                    organizationId:
                        params?.organizationAndTeamData?.organizationId,
                    teamId: params?.organizationAndTeamData?.teamId,
                },
            });

            if (params?.requireLoaded) {
                throw err;
            }

            return [];
        }
    }

    private async readStoredPullRequestAuthors(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        determineBots?: boolean;
        requireLoaded?: boolean;
    }): Promise<PullRequestAuthor[]> {
        const organizationAndTeamData = params?.organizationAndTeamData;

        if (!organizationAndTeamData?.organizationId) {
            return [];
        }

        const gitlabAuthDetail = await this.getAuthDetails(
            organizationAndTeamData,
        );
        const repositories = <Repositories[] | null>(
            await this.findOneByOrganizationAndTeamDataAndConfigKey(
                organizationAndTeamData,
                IntegrationConfigKey.REPOSITORIES,
            )
        );

        if (!gitlabAuthDetail || !repositories) {
            return [];
        }

        if (!this.moduleRef) {
            throw new Error('Pull request store is not available');
        }

        const pullRequestsService = this.moduleRef.get<IPullRequestsService>(
            PULL_REQUESTS_SERVICE_TOKEN,
            { strict: false },
        );

        // Stored PRs carry the project id as a string; the config may not.
        const repositoryIds = repositories
            .map((repo) => repo?.id)
            .filter((id) => id !== undefined && id !== null && id !== '')
            .map(String);

        const since = new Date();
        since.setDate(since.getDate() - PULL_REQUEST_AUTHORS_WINDOW_DAYS);

        const rows =
            await pullRequestsService.findPullRequestAuthorsOpenedSince(
                since.toISOString(),
                organizationAndTeamData.organizationId,
                repositoryIds,
            );

        // No recent author is a real answer only once PRs have been stored
        // for these repositories; before that it means "not loaded yet".
        if (
            params.requireLoaded &&
            rows.length === 0 &&
            repositoryIds.length > 0 &&
            !(await pullRequestsService.hasStoredPullRequests(
                organizationAndTeamData.organizationId,
                repositoryIds,
            ))
        ) {
            throw new Error(
                'No pull requests stored yet for the configured GitLab repositories',
            );
        }

        const types = params.determineBots
            ? await this.classifyGitlabUsers(
                  this.instanceGitlabApi(gitlabAuthDetail),
                  rows.map((row) => row.id),
              )
            : undefined;

        const authors = new Map<string, PullRequestAuthor>();
        for (const row of rows) {
            if (!row.id || authors.has(row.id)) continue;
            authors.set(row.id, {
                id: row.id,
                name: row.name || row.username || row.id,
                type: types?.get(row.id) ?? 'user',
            });
        }

        return [...authors.values()].sort((a, b) =>
            a.name.localeCompare(b.name),
        );
    }

    /**
     * The PR backfill stores only the most recent merge requests of each
     * project, so a missing stored author is not proof of absence. This asks
     * GitLab directly, one search per id. Any failure rejects.
     */
    async findRecentPullRequestAuthors(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        authorIds: string[];
    }): Promise<PullRequestAuthor[]> {
        const { organizationAndTeamData } = params;
        const authorIds = [
            ...new Set((params.authorIds ?? []).map((id) => String(id).trim())),
        ].filter((id) => /^\d+$/.test(id));

        if (authorIds.length === 0) {
            return [];
        }

        const gitlabAuthDetail = await this.getAuthDetails(
            organizationAndTeamData,
        );
        const repositories = <Repositories[] | null>(
            await this.findOneByOrganizationAndTeamDataAndConfigKey(
                organizationAndTeamData,
                IntegrationConfigKey.REPOSITORIES,
            )
        );

        if (!gitlabAuthDetail || !repositories?.length) {
            throw new Error('GitLab integration is not configured');
        }

        const projectIds = new Set(
            repositories.map((repo) => String(repo?.id)),
        );
        const since = new Date();
        since.setDate(since.getDate() - PULL_REQUEST_AUTHORS_WINDOW_DAYS);

        const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);
        const found: PullRequestAuthor[] = [];

        for (
            let i = 0;
            i < authorIds.length;
            i += GITLAB_USER_LOOKUP_CONCURRENCY
        ) {
            const batch = authorIds.slice(
                i,
                i + GITLAB_USER_LOOKUP_CONCURRENCY,
            );
            const results = await Promise.all(
                batch.map(async (id) => {
                    const match = await this.findMergeRequestOnProjects(
                        gitlabAPI,
                        Number(id),
                        since,
                        projectIds,
                    );

                    if (!match) return null;

                    const author = match.author as
                        { name?: string; username?: string } | undefined;

                    return {
                        id,
                        name: author?.name || author?.username || id,
                        type: 'user' as const,
                    };
                }),
            );

            found.push(...results.filter(Boolean));
        }

        this.logger.log({
            message: 'Confirmed recent GitLab merge request authors',
            context: GitlabService.name,
            metadata: {
                organizationId: organizationAndTeamData.organizationId,
                teamId: organizationAndTeamData.teamId,
                checkedCount: authorIds.length,
                foundCount: found.length,
            },
        });

        return found;
    }

    /**
     * Pages through the author's merge requests and stops at the first one on
     * a configured project. Too many pages rejects rather than answering "not
     * found" from a partial scan.
     */
    private async findMergeRequestOnProjects(
        gitlabAPI: ReturnType<GitlabService['instanceGitlabApi']>,
        authorId: number,
        since: Date,
        projectIds: Set<string>,
    ) {
        for (let page = 1; page <= GITLAB_AUTHOR_SEARCH_MAX_PAGES; page++) {
            const mergeRequests = await gitlabAPI.MergeRequests.all({
                authorId,
                scope: 'all',
                createdAfter: since.toISOString(),
                perPage: GITLAB_MAX_PER_PAGE,
                page,
                maxPages: 1,
            });

            const match = mergeRequests.find((mr) =>
                projectIds.has(String(mr.project_id)),
            );

            if (match || mergeRequests.length < GITLAB_MAX_PER_PAGE) {
                return match ?? null;
            }
        }

        throw new Error(
            `GitLab author ${authorId} has more than ${GITLAB_AUTHOR_SEARCH_MAX_PAGES} pages of recent merge requests`,
        );
    }

    /**
     * One lookup per distinct id. A 404 keeps the id as an unclassified user:
     * a deleted account still authors stored PRs, and a token without
     * visibility gets 404 for a live one. Any other failure (429, 5xx,
     * timeout) rejects, so a caller never reads absence from a partial list.
     */
    private async classifyGitlabUsers(
        gitlabAPI: ReturnType<GitlabService['instanceGitlabApi']>,
        ids: Array<string | number>,
    ): Promise<Map<string, 'user' | 'bot'>> {
        const types = new Map<string, 'user' | 'bot'>();
        const uniqueIds = [...new Set(ids.map(String))];

        for (
            let i = 0;
            i < uniqueIds.length;
            i += GITLAB_USER_LOOKUP_CONCURRENCY
        ) {
            const batch = uniqueIds.slice(
                i,
                i + GITLAB_USER_LOOKUP_CONCURRENCY,
            );
            const results = await Promise.all(
                batch.map(async (id) => {
                    try {
                        const userInfo = await gitlabAPI.Users.show(Number(id));
                        return [id, userInfo?.bot ? 'bot' : 'user'] as const;
                    } catch (error) {
                        if (this.isGitlabNotFoundError(error)) {
                            return [id, 'user'] as const;
                        }
                        throw error;
                    }
                }),
            );

            for (const [id, type] of results) {
                types.set(id, type);
            }
        }

        return types;
    }

    async getPullRequestByNumber(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
    }): Promise<any | null> {
        try {
            const gitlabAuthDetail = await this.getAuthDetails(
                params.organizationAndTeamData,
            );

            if (!gitlabAuthDetail) {
                throw new Error('GitLab authentication details not found');
            }

            const gitlab = await this.instanceGitlabApi(gitlabAuthDetail);

            // Since we already have the project ID, we can use it directly
            const projectId = params.repository.id;

            // Fetch the specific Merge Request
            const mergeRequest = await gitlab.MergeRequests.show(
                projectId,
                params.prNumber,
            );

            if (!mergeRequest) {
                return null;
            }

            // Returning in the same format as GitHub to maintain consistency
            return {
                number: mergeRequest.iid,
                title: mergeRequest.title,
                body: mergeRequest.description,
                state: mergeRequest.state,
                created_at: mergeRequest.created_at,
                updated_at: mergeRequest.updated_at,
                merged_at: mergeRequest.merged_at,
                head: {
                    ref: mergeRequest.source_branch,
                    sha:
                        mergeRequest.diff_refs?.head_sha ??
                        mergeRequest.sha ??
                        '',
                    repo: {
                        name: params.repository.name,
                        // Use source project ID so forked MRs can fetch files from the right project
                        id:
                            mergeRequest.source_project_id?.toString() ??
                            projectId,
                    },
                },
                base: {
                    ref: mergeRequest.target_branch,
                    sha: mergeRequest.diff_refs?.start_sha ?? '',
                    repo: {
                        name: params.repository.name,
                        id: projectId,
                    },
                },
                user: {
                    login: mergeRequest.author.username,
                    id: mergeRequest.author.id,
                },
                assignees: mergeRequest.assignees,
                reviewers: mergeRequest.reviewers,
            };
        } catch (error) {
            this.logger.error({
                message: 'Error getting merge request by number from GitLab',
                context: GitlabService.name,
                error,
                metadata: {
                    params,
                },
            });
            return null;
        }
    }

    private instanceGitlabApi(gitlabAuthDetail: GitlabAuthDetail) {
        return new Gitlab({
            oauthToken:
                gitlabAuthDetail.authMode === AuthMode.OAUTH
                    ? gitlabAuthDetail.accessToken
                    : decrypt(gitlabAuthDetail.accessToken),
            ...(gitlabAuthDetail.host && {
                host: this.getGitlabWebBaseUrl(gitlabAuthDetail.host),
            }),
            queryTimeout: 600000,
            camelize: false,
            requesterFn: gitlabRequesterFn,
        });
    }

    async getCheckEvidence(
        params: GetCheckEvidenceParams,
    ): Promise<CheckEvidence[]> {
        const { organizationAndTeamData, repository, commitSha } = params;

        const authDetail = await this.getAuthDetails(organizationAndTeamData);
        if (!authDetail) {
            return [];
        }

        const projectId = `${repository.owner}/${repository.name}`;

        try {
            const gitlabAPI = this.instanceGitlabApi(authDetail);
            // One endpoint covers both pipeline jobs and externally posted
            // commit statuses, so there is no second surface to merge here.
            const statuses = await gitlabAPI.Commits.allStatuses(
                projectId,
                commitSha,
            );

            return (statuses ?? []).map((status) =>
                this.mapGitlabCommitStatus(status),
            );
        } catch (error) {
            this.logger.warn({
                message: 'Failed to read GitLab commit statuses',
                context: GitlabService.name,
                error,
                metadata: { projectId, commitSha },
            });
            return [];
        }
    }

    /**
     * Hunks GitLab collapsed out of the merge-request diff.
     *
     * `/diffs` serves a cached, size-limited view: past `diff_max_patch_bytes`
     * an entry comes back with `collapsed` or `too_large` set and an EMPTY
     * `diff`, which a lockfile bump reaches easily. `access_raw_diffs` reads
     * from the database instead and returns the real hunks.
     */
    async getFilePatches(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id?: string; name: string; owner?: string };
        prNumber: number;
        paths: string[];
    }): Promise<Array<{ path: string; patch: string }>> {
        const { organizationAndTeamData, repository, prNumber, paths } = params;

        if (!paths.length) {
            return [];
        }

        const authDetail = await this.getAuthDetails(organizationAndTeamData);
        if (!authDetail) {
            return [];
        }

        const projectId = repository.id
            ? String(repository.id)
            : `${repository.owner}/${repository.name}`;

        try {
            const gitlabAPI = this.instanceGitlabApi(authDetail);
            const mr = await gitlabAPI.MergeRequests.showChanges(
                projectId,
                prNumber,
                { accessRawDiffs: true },
            );

            const wanted = new Set(paths);
            const out: Array<{ path: string; patch: string }> = [];

            for (const change of (mr as { changes?: unknown[] })?.changes ??
                []) {
                const typed = change as {
                    new_path?: string;
                    old_path?: string;
                    diff?: string;
                };
                const path = typed.new_path ?? typed.old_path;
                if (!path || !wanted.has(path) || !typed.diff?.trim()) {
                    continue;
                }
                out.push({ path, patch: typed.diff });
            }

            return out;
        } catch (error) {
            this.logger.warn({
                message: 'Failed to read raw merge request diffs',
                context: GitlabService.name,
                error,
                metadata: { projectId, prNumber },
            });
            return [];
        }
    }

    private mapGitlabCommitStatus(status: {
        id: number;
        name?: string;
        status: string;
        target_url?: string | null;
        finished_at?: string | null;
        allow_failure?: boolean;
    }): CheckEvidence {
        const state = this.mapGitlabStatusState(status.status);
        const failedButAllowed =
            status.status === 'failed' && status.allow_failure === true;

        const conclusion: CheckEvidenceConclusion | null =
            state !== 'completed'
                ? null
                : failedButAllowed
                  ? 'neutral'
                  : this.mapGitlabConclusion(status.status);

        return {
            id: String(status.id),
            name: status.name ?? '',
            status: state,
            conclusion,
            url: status.target_url ?? null,
            completedAt:
                state === 'completed' ? (status.finished_at ?? null) : null,
            platform: PlatformType.GITLAB,
        };
    }

    private mapGitlabStatusState(status: string): CheckEvidenceStatus {
        if (
            status === 'success' ||
            status === 'failed' ||
            status === 'canceled' ||
            status === 'skipped'
        ) {
            return 'completed';
        }
        if (status === 'running') {
            return 'in_progress';
        }
        // created / pending / manual / scheduled / waiting_for_resource /
        // preparing all mean the job has not produced a result yet.
        return 'queued';
    }

    private mapGitlabConclusion(
        status: string,
    ): CheckEvidenceConclusion | null {
        switch (status) {
            case 'success':
                return 'success';
            case 'failed':
                return 'failure';
            case 'canceled':
                return 'cancelled';
            case 'skipped':
                return 'skipped';
            default:
                return null;
        }
    }

    async listIssues(params: ListIssuesParams): Promise<CodeManagementIssue[]> {
        const { organizationAndTeamData, repository, filters = {} } = params;

        const authDetail = await this.getAuthDetails(organizationAndTeamData);
        if (!authDetail) {
            return [];
        }

        const gitlabAPI = this.instanceGitlabApi(authDetail);
        const projectId = `${repository.owner}/${repository.name}`;

        const stateMap = { open: 'opened', closed: 'closed' } as const;

        const issues = await gitlabAPI.Issues.all({
            projectId,
            state:
                filters.state && filters.state !== 'all'
                    ? stateMap[filters.state]
                    : undefined,
            labels: filters.labels?.length
                ? filters.labels.join(',')
                : undefined,
            assigneeUsername: filters.assignee ? [filters.assignee] : undefined,
            updatedAfter: filters.since,
            page: filters.page,
            perPage: Math.min(Math.max(1, filters.perPage ?? 30), 100),
        });

        return issues.map((issue) => this.mapGitlabIssue(issue));
    }

    async getIssue(
        params: GetIssueParams,
    ): Promise<CodeManagementIssue | null> {
        const { organizationAndTeamData, repository, issueNumber } = params;

        const authDetail = await this.getAuthDetails(organizationAndTeamData);
        if (!authDetail) {
            return null;
        }

        const gitlabAPI = this.instanceGitlabApi(authDetail);
        const projectId =
            repository.id ?? `${repository.owner}/${repository.name}`;

        try {
            const issue = await gitlabAPI.Issues.show(issueNumber, {
                projectId,
            });
            return issue ? this.mapGitlabIssue(issue) : null;
        } catch (error) {
            if (
                (error as { cause?: { response?: { status?: number } } })?.cause
                    ?.response?.status === 404
            ) {
                return null;
            }
            throw error;
        }
    }

    private mapGitlabIssue(issue: any): CodeManagementIssue {
        return {
            id: String(issue.id),
            number: issue.iid,
            title: issue.title,
            body: issue.description ?? null,
            state: issue.state === 'closed' ? 'closed' : 'open',
            url: issue.web_url,
            labels: Array.isArray(issue.labels) ? issue.labels : [],
            assignees: (issue.assignees ?? [])
                .map((assignee: any) => assignee?.username)
                .filter((username: unknown): username is string =>
                    Boolean(username),
                ),
            author: issue.author
                ? {
                      username: issue.author.username,
                      id: String(issue.author.id),
                  }
                : null,
            createdAt: issue.created_at,
            updatedAt: issue.updated_at,
            closedAt: issue.closed_at ?? null,
            platform: PlatformType.GITLAB,
        };
    }

    private normalizeGitlabHost(host?: string): string | undefined {
        if (!host?.trim()) {
            return undefined;
        }

        const normalized = host.trim().replace(/\/+$/, '');
        const withProtocol = /^https?:\/\//i.test(normalized)
            ? normalized
            : `https://${normalized}`;

        return withProtocol;
    }

    private getGitlabWebBaseUrl(host?: string): string {
        return this.normalizeGitlabHost(host) || 'https://gitlab.com';
    }

    async findRepositoryByName(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        name: string;
    }): Promise<Partial<Repository> | null> {
        try {
            const repositories = await this.getRepositories({
                organizationAndTeamData: params.organizationAndTeamData,
            });

            const wanted = params.name.trim().toLowerCase();
            const foundRepo = repositories.find((repo) => {
                const fullName = (
                    repo.full_name || `${repo.organizationName}/${repo.name}`
                ).toLowerCase();

                return (
                    repo.name.toLowerCase() === wanted || fullName === wanted
                );
            });

            if (!foundRepo) {
                this.logger.warn({
                    message: `Repository with name ${params.name} not found.`,
                    context: GitlabService.name,
                    metadata: params,
                });
                return null;
            }

            return {
                id: foundRepo.id,
                name: foundRepo.name,
                fullName:
                    foundRepo.full_name ||
                    `${foundRepo.organizationName}/${foundRepo.name}`,
                defaultBranch: foundRepo.default_branch,
            };
        } catch (error) {
            this.logger.error({
                message: 'Error finding repository by name',
                context: GitlabService.name,
                error,
                metadata: params,
            });
            return null;
        }
    }

    async createPullRequestWithFiles(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        sourceBranch?: string;
        targetBranch?: string;
        baseBranch?: string;
        title?: string;
        description?: string;
        commitMessage?: string;
        author?: { name: string; email?: string };
        files: PullRequestFileChange[];
    }): Promise<Partial<PullRequest> | null> {
        const {
            organizationAndTeamData,
            repository,
            sourceBranch,
            targetBranch,
            baseBranch,
            title,
            description = '',
            commitMessage,
            author,
            files,
        } = params;

        const resolvedSourceBranch =
            sourceBranch || buildDefaultSourceBranchName();
        const resolvedTitle = title?.trim() || DEFAULT_PR_TITLE;
        const resolvedCommitMessage =
            commitMessage?.trim() || DEFAULT_COMMIT_MESSAGE;

        try {
            const resolvedTargetBranch =
                targetBranch ||
                (await this.getDefaultBranch({
                    organizationAndTeamData,
                    repository,
                })) ||
                EMPTY_REPO_DEFAULT_BRANCH;
            const resolvedBaseBranch = baseBranch || resolvedTargetBranch;

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!gitlabAuthDetail) {
                throw new Error('GitLab authentication details not found');
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            // An empty project has no default-branch ref yet, so branch
            // creation and the MR below fail. Seed an initial commit so the
            // base branch exists. No-op when the branch is already there.
            await this.ensureBaseBranchExists({
                gitlabAPI,
                repositoryId: repository.id,
                baseBranch: resolvedBaseBranch,
                author,
            });

            const uploadResult = await this.uploadFiles({
                organizationAndTeamData,
                repository,
                branchName: resolvedSourceBranch,
                baseBranch: resolvedBaseBranch,
                files,
                message: resolvedCommitMessage,
                author,
            });

            if (!uploadResult) {
                throw new BadRequestException(
                    'Failed to upload files to GitLab',
                );
            }

            const newMergeRequest = await gitlabAPI.MergeRequests.create(
                repository.id,
                resolvedSourceBranch,
                resolvedTargetBranch,
                resolvedTitle,
                {
                    description,
                },
            );

            return {
                id: newMergeRequest.iid.toString(),
                number: newMergeRequest.iid,
                title: newMergeRequest.title,
                prURL: newMergeRequest.web_url,
            };
        } catch (error) {
            this.logger.error({
                message: 'Error creating pull request with files in GitLab',
                context: GitlabService.name,
                error,
                metadata: params,
            });
            // Propagate the real cause so the caller can surface it.
            throw error;
        }
    }

    async uploadFiles(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        branchName?: string;
        baseBranch?: string;
        files: PullRequestFileChange[];
        message?: string;
        author?: { name: string; email?: string };
    }): Promise<boolean> {
        const {
            organizationAndTeamData,
            repository,
            branchName,
            baseBranch,
            files,
            message,
            author,
        } = params;

        try {
            const defaultBranch = await this.getDefaultBranch({
                organizationAndTeamData,
                repository,
            });
            const resolvedBaseBranch = baseBranch || defaultBranch;
            const resolvedBranchName = branchName || resolvedBaseBranch;
            const resolvedMessage = message?.trim() || DEFAULT_COMMIT_MESSAGE;

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!gitlabAuthDetail) {
                throw new Error('GitLab authentication details not found');
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const branchAlreadyExists =
                resolvedBranchName === resolvedBaseBranch
                    ? true
                    : await this.checkGitlabBranchExists(
                          gitlabAPI,
                          repository.id,
                          resolvedBranchName,
                      );

            const commitOptions =
                resolvedBranchName === resolvedBaseBranch || branchAlreadyExists
                    ? undefined
                    : {
                          startBranch: resolvedBaseBranch,
                      };

            const fileExistsReferenceBranch = branchAlreadyExists
                ? resolvedBranchName
                : resolvedBaseBranch;

            const tokenAuthorIdentity =
                gitlabAuthDetail.authMode === AuthMode.TOKEN && author?.name
                    ? {
                          authorName: author.name,
                          authorEmail: author.email || 'kody@kodus.io',
                      }
                    : undefined;

            const fileExistsEntries = await Promise.all(
                files.map(async (file) => {
                    const operation = file.operation || 'upsert';

                    if (operation === 'upsert' || operation === 'delete') {
                        const exists = await this.checkGitlabFileExists(
                            gitlabAPI,
                            repository.id,
                            fileExistsReferenceBranch,
                            file.path,
                        );

                        return [file.path, exists] as const;
                    }

                    return [file.path, false] as const;
                }),
            );

            const fileExistsByPath = new Map(fileExistsEntries);

            const actions = files
                .map((file) => {
                    const operation = file.operation || 'upsert';
                    const fileExists = fileExistsByPath.get(file.path) === true;

                    if (operation === 'delete') {
                        if (!fileExists) {
                            return null;
                        }

                        return {
                            action: 'delete' as const,
                            filePath: file.path,
                        };
                    }

                    if (typeof file.content !== 'string') {
                        throw new Error(
                            `File content is required for upsert operation: ${file.path}`,
                        );
                    }

                    return {
                        action: fileExists
                            ? ('update' as const)
                            : ('create' as const),
                        filePath: file.path,
                        content: file.content,
                        encoding: 'text' as const,
                    };
                })
                .filter(
                    (action): action is NonNullable<typeof action> =>
                        action !== null,
                );

            if (actions.length === 0) {
                return true;
            }

            const res = await gitlabAPI.Commits.create(
                repository.id,
                resolvedBranchName,
                resolvedMessage,
                actions,
                {
                    ...(commitOptions || {}),
                    ...(tokenAuthorIdentity || {}),
                },
            );

            if (!res || !res.id) {
                throw new Error('Failed to create commit with files');
            }

            return true;
        } catch (error) {
            this.logger.error({
                message: 'Error uploading files to GitLab',
                context: GitlabService.name,
                error,
                metadata: params,
            });
            return false;
        }
    }

    private async checkGitlabBranchExists(
        gitlabAPI: any,
        repositoryId: string,
        branchName: string,
    ): Promise<boolean> {
        try {
            await gitlabAPI.Branches.show(repositoryId, branchName);
            return true;
        } catch (error) {
            if (this.isGitlabNotFoundError(error)) {
                return false;
            }

            throw error;
        }
    }

    // Seeds an empty project with an initial commit so the base branch exists
    // for the branch + MR flow. A no-op when the branch already exists.
    private async ensureBaseBranchExists(params: {
        gitlabAPI: any;
        repositoryId: string;
        baseBranch: string;
        author?: { name: string; email?: string };
    }): Promise<void> {
        const { gitlabAPI, repositoryId, baseBranch, author } = params;

        const exists = await this.checkGitlabBranchExists(
            gitlabAPI,
            repositoryId,
            baseBranch,
        );
        if (exists) {
            return;
        }

        // On a commit-less project, GitLab's Commits API creates the target
        // branch as the initial commit when no `startBranch` is given.
        await gitlabAPI.Commits.create(
            repositoryId,
            baseBranch,
            EMPTY_REPO_SEED_COMMIT_MESSAGE,
            [
                {
                    action: 'create',
                    filePath: EMPTY_REPO_SEED_PATH,
                    content: EMPTY_REPO_SEED_CONTENT,
                    encoding: 'text',
                },
            ],
            author?.name
                ? {
                      authorName: author.name,
                      authorEmail: author.email || 'kody@kodus.io',
                  }
                : {},
        );

        this.logger.log({
            message:
                'Seeded empty GitLab project with an initial commit for centralized config',
            context: GitlabService.name,
            metadata: { repositoryId, baseBranch },
        });
    }

    private async checkGitlabFileExists(
        gitlabAPI: any,
        repositoryId: string,
        branchName: string,
        filePath: string,
    ): Promise<boolean> {
        try {
            await gitlabAPI.RepositoryFiles.show(
                repositoryId,
                filePath,
                branchName,
            );
            return true;
        } catch (error) {
            if (this.isGitlabNotFoundError(error)) {
                return false;
            }

            throw error;
        }
    }

    private isGitlabNotFoundError(error: unknown): boolean {
        const candidate = error as
            | {
                  status?: number;
                  statusCode?: number;
                  response?: { status?: number };
                  cause?: { response?: { status?: number } };
              }
            | undefined;

        const status =
            candidate?.status ||
            candidate?.statusCode ||
            candidate?.response?.status ||
            candidate?.cause?.response?.status;

        return status === 404;
    }

    private async handleIntegration(
        integration: any,
        authDetails: any,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<string | undefined> {
        if (!integration) {
            const created = await this.addAccessToken(
                organizationAndTeamData,
                authDetails,
            );
            return created?.uuid;
        }
        await this.updateAuthIntegration({
            organizationAndTeamData,
            authIntegrationId: integration?.authIntegration?.uuid,
            integrationId: integration?.uuid,
            authDetails,
        });
        return integration?.uuid;
    }

    async createOrUpdateIntegrationConfig(params: any): Promise<any> {
        try {
            const integration = await this.integrationService.findOne({
                organization: {
                    uuid: params.organizationAndTeamData.organizationId,
                },
                team: { uuid: params.organizationAndTeamData.teamId },
                ...connectionScope(params.organizationAndTeamData),
                platform: PlatformType.GITLAB,
            });

            if (!integration && params.expectedRepositories) {
                throw new ConflictException(
                    'Git connection no longer available.',
                );
            }
            if (!integration) {
                return;
            }

            await this.integrationConfigService.createOrUpdateConfig(
                params.configKey,
                params.configValue,
                integration?.uuid,
                params.organizationAndTeamData,
                params.type,
                ...(params.expectedRepositories
                    ? [params.expectedRepositories]
                    : []),
            );

            // Deliberately not awaited (webhook creation must not block the
            // integration-config save) — but the promise MUST be caught:
            // createMergeRequestWebhook rethrows on failure, and an orphaned
            // rejection escalates to an unhandledRejection that can crash the
            // API process (observed on the Bitbucket twin of this call). The
            // failure still gets a loud error log from the method's own
            // catch; this catch only stops the crash.
            // Skipped for an intermediate chunk of a chunked save: the
            // selection persisted so far is partial, and reconciling webhooks
            // against a partial selection removes the hooks of everything not
            // in it. The last chunk arrives with the complete selection and
            // runs this once.
            if (!params.deferWebhooks) {
                void this.createMergeRequestWebhook({
                    organizationAndTeamData: params.organizationAndTeamData,
                }).catch(() => undefined);
            }
        } catch (err) {
            if (err instanceof ConflictException) throw err;
            throw new BadRequestException(err);
        }
    }

    async createAuthIntegration(
        params: any,
    ): Promise<CreateAuthIntegrationResult> {
        try {
            let res: {
                success: boolean;
                status?: CreateAuthIntegrationStatus;
            } = {
                success: true,
                status: CreateAuthIntegrationStatus.SUCCESS,
            };
            if (params && params?.authMode === AuthMode.OAUTH) {
                res = await this.authenticateWithCodeOauth(params);
            } else if (params && params?.authMode === AuthMode.TOKEN) {
                res = await this.authenticateWithToken(params);
            }

            this.mcpManagerService?.createKodusMCPIntegration(
                params.organizationAndTeamData.organizationId,
            );

            return res;
        } catch (err) {
            // Same rule as the OAuth link's own catch, so its faults are not
            // mapped into refusals here.
            const linkError = toIntegrationLinkError(err, 'GitLab', {
                kodusCredentials: params?.authMode === AuthMode.OAUTH,
            });
            logIntegrationLinkFailure(this.logger, {
                provider: 'GitLab',
                context: GitlabService.name,
                err,
                linkError,
                // Named fields only: params carries the PAT or OAuth code.
                metadata: {
                    organizationAndTeamData: params?.organizationAndTeamData,
                    authMode: params?.authMode,
                    host: params?.host,
                },
            });
            throw linkError;
        }
    }

    async authenticateWithCodeOauth(params: any): Promise<any> {
        try {
            const tokenResponse = await axios
                .post(
                    process.env.API_GITLAB_TOKEN_URL,
                    {
                        client_id: process.env.GLOBAL_GITLAB_CLIENT_ID,
                        client_secret: process.env.GLOBAL_GITLAB_CLIENT_SECRET,
                        code: params.code,
                        grant_type: 'authorization_code',
                        redirect_uri: process.env.GLOBAL_GITLAB_REDIRECT_URL,
                    },
                    { timeout: INTEGRATION_REQUEST_TIMEOUT_MS },
                )
                .catch((exchangeError: unknown) => {
                    if (!axios.isAxiosError(exchangeError)) {
                        throw exchangeError;
                    }
                    // The body carries the user's authorization code, which log
                    // redaction keeps (`code` is also GitHub's installation id).
                    if (exchangeError.config) {
                        exchangeError.config.data = undefined;
                    }
                    // A code that expired or was used (a callback reloaded or
                    // opened late) is the user's to retry; any other 400 is ours.
                    if (
                        exchangeError.response?.status === 400 &&
                        exchangeError.response.data?.error === 'invalid_grant'
                    ) {
                        throw new BadRequestException(
                            'GitLab did not accept the authorization. Start the GitLab connection again.',
                            { cause: exchangeError },
                        );
                    }
                    throw exchangeError;
                });

            if (!tokenResponse || !tokenResponse.data) {
                throw new BadRequestException(
                    'Gitlab failed to generate auth token',
                );
            }

            const gitlabHost = process.env.API_GITLAB_TOKEN_URL
                ? new URL(process.env.API_GITLAB_TOKEN_URL).origin
                : '';

            const authDetails = {
                accessToken: tokenResponse?.data?.access_token,
                refreshToken: tokenResponse?.data?.refresh_token,
                tokenType: tokenResponse?.data?.token_type,
                scope: tokenResponse?.data?.scope,
                authMode: params?.authMode || AuthMode.OAUTH,
                ...(gitlabHost &&
                    gitlabHost !== 'https://gitlab.com' && {
                        host: gitlabHost,
                    }),
            };

            const checkRepos = await this.checkRepositoryPermissions({
                authDetails: authDetails,
            });

            if (!checkRepos.success) return checkRepos;

            const integration =
                await this.integrationService.connectionToUpdate(
                    params.organizationAndTeamData,
                    PlatformType.GITLAB,
                    params?.newConnection,
                );

            const integrationId = await this.handleIntegration(
                integration,
                authDetails,
                params.organizationAndTeamData,
            );

            return {
                success: true,
                status: CreateAuthIntegrationStatus.SUCCESS,
                integrationId,
            };
        } catch (err) {
            // The exchange authenticates with Kodus's OAuth client: a 401 is
            // GitLab refusing our client secret, not anything the user gave.
            throw toIntegrationLinkError(err, 'GitLab', {
                kodusCredentials: true,
            });
        }
    }

    async authenticateWithToken(params: any): Promise<any> {
        try {
            const { token, host: hostParam } = params;
            const normalizedHost = this.normalizeGitlabHost(hostParam);
            const userApiUrl = `${this.getGitlabWebBaseUrl(hostParam)}/api/v4/user`;
            if (normalizedHost) await assertGitServerUrlAllowed(userApiUrl);

            const testResponse = await axios.get(userApiUrl, {
                headers: {
                    Authorization: `Bearer ${token}`,
                },
                timeout: 30000,
                ...integrationRequestGuard(userApiUrl, 'Git server'),
            });

            if (!testResponse || !testResponse.data) {
                throw new BadRequestException(
                    'GitLab failed to validate the PAT.',
                );
            }

            const authDetails = {
                accessToken: encrypt(token),
                authMode: params?.authMode || AuthMode.OAUTH,
                host: normalizedHost ?? '',
            };

            const checkRepos = await this.checkRepositoryPermissions({
                authDetails: authDetails,
            });

            if (!checkRepos.success) return checkRepos;

            const integration =
                await this.integrationService.connectionToUpdate(
                    params.organizationAndTeamData,
                    PlatformType.GITLAB,
                    params?.newConnection,
                );

            const integrationId = await this.handleIntegration(
                integration,
                authDetails,
                params.organizationAndTeamData,
            );

            return {
                success: true,
                status: CreateAuthIntegrationStatus.SUCCESS,
                integrationId,
            };
        } catch (err) {
            throw toIntegrationLinkError(err, 'GitLab');
        }
    }

    private async checkRepositoryPermissions(params: {
        authDetails: GitlabAuthDetail;
    }) {
        try {
            const { authDetails } = params;

            const gitlabAPI = this.instanceGitlabApi(authDetails);

            const projects = await gitlabAPI.Projects.all<false, 'offset'>({
                perPage: 50,
                membership: true,
                statistics: true,
            });

            if (projects.length === 0) {
                return {
                    success: false,
                    status: CreateAuthIntegrationStatus.NO_REPOSITORIES,
                };
            }

            return {
                success: true,
                status: CreateAuthIntegrationStatus.SUCCESS,
            };
        } catch (error) {
            this.logger.error({
                message:
                    'Failed to list repositories when creating integration',
                context: GitlabService.name,
                error: error,
                // Named fields only: authDetails carries the access and
                // refresh tokens.
                metadata: {
                    host: params?.authDetails?.host,
                    authMode: params?.authDetails?.authMode,
                },
            });
            return {
                success: false,
                status: CreateAuthIntegrationStatus.NO_REPOSITORIES,
            };
        }
    }

    async updateAuthIntegration(params: any): Promise<any> {
        await this.integrationService.update(
            {
                uuid: params.integrationId,
                authIntegration: params.authIntegrationId,
                organization: {
                    uuid: params.organizationAndTeamData.organizationId,
                },
                team: { uuid: params.organizationAndTeamData.teamId },
            },
            {
                status: true,
            },
        );

        return await this.authIntegrationService.update(
            {
                uuid: params.authIntegrationId,
                organization: {
                    uuid: params.organizationAndTeamData.organizationId,
                },
                team: { uuid: params.organizationAndTeamData.teamId },
            },
            {
                status: true,
                authDetails: params?.authDetails,
                organization: {
                    uuid: params.organizationAndTeamData.organizationId,
                },
                team: { uuid: params.organizationAndTeamData.teamId },
            },
        );
    }

    async getRepositories(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        filters?: {
            archived?: boolean;
            organizationSelected?: string;
            visibility?: 'all' | 'public' | 'private';
            language?: string;
        };
        options?: {
            includePullRequestMetrics?: {
                lastNDays?: number;
            };
        };
    }): Promise<Repositories[]> {
        try {
            const gitlabAuthDetail = await this.getAuthDetails(
                params.organizationAndTeamData,
            );

            if (!gitlabAuthDetail) {
                return [];
            }

            const integration = await this.integrationService.findOne({
                organization: {
                    uuid: params.organizationAndTeamData.organizationId,
                },
                team: {
                    uuid: params.organizationAndTeamData.teamId,
                },
                ...connectionScope(params.organizationAndTeamData),
                platform: PlatformType.GITLAB,
            });

            const integrationConfig =
                await this.integrationConfigService.findOne({
                    integration: { uuid: integration?.uuid },
                    configKey: IntegrationConfigKey.REPOSITORIES,
                    team: { uuid: params.organizationAndTeamData.teamId },
                });

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const projects = await gitlabAPI.Projects.all<false, 'offset'>({
                perPage: 100,
                membership: true,
                statistics: true,
                simple: false,
                withCustomAttributes: true,
            });

            const repositories: Repositories[] = [];

            const batchSize = 30;

            for (let i = 0; i < projects?.length; i += batchSize) {
                const batch = projects.slice(i, i + batchSize);

                const batchResults = await Promise.all(
                    batch.map(async (project) => {
                        try {
                            const buildRepository = async (
                                defaultBranch?: string,
                            ): Promise<Repositories> => {
                                return {
                                    id: project.id.toString(),
                                    name: project.path_with_namespace,
                                    full_name: project.path_with_namespace,
                                    http_url: project.http_url_to_repo,
                                    avatar_url: project.namespace?.avatar_url,
                                    organizationName: project.namespace?.name,
                                    visibility: (project?.visibility ===
                                    'public'
                                        ? 'public'
                                        : 'private') as 'public' | 'private',
                                    selected:
                                        integrationConfig?.configValue?.some(
                                            (repository: { name: string }) =>
                                                repository?.name ===
                                                project?.path_with_namespace,
                                        ),
                                    default_branch: defaultBranch,
                                    lastActivityAt: project.last_activity_at,
                                    ...gitlabRepositoryFlags(project),
                                };
                            };

                            if (project?.default_branch) {
                                return buildRepository(project?.default_branch);
                            }

                            const projectDetails =
                                await gitlabAPI.Projects.show(project.id);

                            return buildRepository(
                                projectDetails?.default_branch,
                            );
                        } catch (error) {
                            this.logger.warn({
                                message: `Failed to fetch details for project ${project?.id}`,
                                context: GitlabService.name,
                                error,
                                metadata: {
                                    projectId: project?.id,
                                    projectName: project?.path_with_namespace,
                                },
                            });

                            if (project?.default_branch) {
                                return {
                                    id: project.id.toString(),
                                    name: project.path_with_namespace,
                                    full_name: project.path_with_namespace,
                                    http_url: project.http_url_to_repo,
                                    avatar_url: project.namespace?.avatar_url,
                                    organizationName: project.namespace?.name,
                                    visibility: (project?.visibility ===
                                    'public'
                                        ? 'public'
                                        : 'private') as 'public' | 'private',
                                    selected:
                                        integrationConfig?.configValue?.some(
                                            (repository: { name: string }) =>
                                                repository?.name ===
                                                project?.path_with_namespace,
                                        ),
                                    default_branch: project?.default_branch,
                                    ...gitlabRepositoryFlags(project),
                                };
                            }
                        }
                    }),
                );

                repositories.push(
                    ...batchResults.filter(
                        (repository) => repository !== undefined,
                    ),
                );

                // Adicionar delay entre lotes para evitar rate limiting
                if (i + batchSize < projects?.length) {
                    await new Promise((resolve) => setTimeout(resolve, 500));
                }
            }

            return repositories;
        } catch (error) {
            this.logger.error({
                message: 'Failed to fetch GitLab repositories',
                context: GitlabService.name,
                error,
                metadata: {
                    organizationId:
                        params.organizationAndTeamData.organizationId,
                    teamId: params.organizationAndTeamData.teamId,
                },
            });
            throw new BadRequestException(error);
        }
    }

    /**
     * Retrieves merge requests from GitLab based on the provided parameters.
     * @param params - The parameters for fetching merge requests.
     * @param params.organizationAndTeamData - The organization and team data.
     * @param params.repository - Optional filter for a specific repository name.
     * @param params.filters - Optional filters for dates, state, author, and branch.
     * @returns A promise that resolves to an array of transformed PullRequest objects.
     */
    async getPullRequests(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository?: {
            id: string;
            name: string;
        };
        filters?: {
            startDate?: Date;
            endDate?: Date;
            state?: PullRequestState;
            author?: string;
            branch?: string;
        };
    }): Promise<PullRequest[]> {
        const { organizationAndTeamData, repository, filters = {} } = params;

        try {
            if (!organizationAndTeamData.organizationId) {
                this.logger.warn({
                    message:
                        'Organization ID is required to fetch pull requests.',
                    context: GitlabService.name,
                    metadata: params,
                });
                return [];
            }

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const allRepositories = <Repositories[]>(
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                )
            );

            if (
                !gitlabAuthDetail ||
                !allRepositories ||
                allRepositories.length === 0
            ) {
                this.logger.warn({
                    message: 'GitLab auth details or repositories not found.',
                    context: GitlabService.name,
                    metadata: params,
                });

                return [];
            }

            let reposToProcess = allRepositories;

            if (repository && (repository.name || repository.id)) {
                const foundRepo = allRepositories.find(
                    (r) => r.name === repository.name || r.id === repository.id,
                );

                if (!foundRepo) {
                    this.logger.warn({
                        message: `Repository ${repository.name} (id: ${repository.id}) not found in the list of repositories.`,
                        context: GitlabService.name,
                        metadata: params,
                    });
                    return [];
                }
                reposToProcess = [foundRepo];
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const promises = reposToProcess.map(async (r) => {
                const mrs = await this.getMergeRequestsByRepo({
                    gitlabAPI,
                    repo: r,
                    filters,
                });

                return mrs.map((mr) =>
                    this.transformPullRequest(mr, r, organizationAndTeamData),
                );
            });

            const results = await Promise.all(promises);
            const mergeRequests = results.flat();

            return mergeRequests;
        } catch (error) {
            this.logger.error({
                message: 'Error fetching merge requests from GitLab',
                context: GitlabService.name,
                error,
                metadata: params,
            });
            return [];
        }
    }

    /**
     * Retrieves merge requests from a specific GitLab repository.
     * @param params - The parameters for fetching, including the API instance, repository object, and filters.
     * @returns A promise that resolves to an array of raw merge request data, augmented with repository info.
     */
    private async getMergeRequestsByRepo(params: {
        gitlabAPI: InstanceType<typeof Gitlab<false>>; // false refers to camelize option
        repo: Repositories;
        filters?: {
            startDate?: Date;
            endDate?: Date;
            state?: PullRequestState;
            author?: string;
            branch?: string;
        };
    }): Promise<MergeRequestSchema[]> {
        const { gitlabAPI, repo, filters = {} } = params;
        const { startDate, endDate, state, author, branch } = filters;

        const mergeRequests = await gitlabAPI.MergeRequests.all({
            projectId: repo.id,
            // @ts-expect-error - value 'all' is valid according to GitLab API docs
            state: state
                ? this._prStateMapReverse.get(state)
                : this._prStateMapReverse.get(PullRequestState.ALL),
            sort: 'desc',
            orderBy: 'created_at',
            createdAfter: startDate?.toISOString(),
            createdBefore: endDate?.toISOString(),
            authorUsername: author,
            targetBranch: branch,
            perPage: 100,
        });

        return mergeRequests;
    }

    /**
     * Fetches all commits from Gitlab based on the provided parameters.
     * @param params - The parameters for fetching commits, including organization and team data, repository filters, and commit filters.
     * @param params.organizationAndTeamData - The organization and team data containing organizationId and teamId.
     * @param params.repository - Optional repository filter to fetch commits from a specific repository.
     * @param params.filters - Optional filters for commits, including startDate, endDate, author, and branch.
     * @param params.filters.startDate - The start date for filtering commits.
     * @param params.filters.endDate - The end date for filtering commits.
     * @param params.filters.author - The author of the commits to filter.
     * @param params.filters.branch - The branch from which to fetch commits.
     * @returns A promise that resolves to an array of Commit objects.
     */
    async getCommits(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository?: Partial<Repository>;
        filters?: {
            startDate?: Date;
            endDate?: Date;
            author?: string;
            branch?: string;
        };
    }): Promise<Commit[]> {
        const { organizationAndTeamData, repository, filters = {} } = params;

        try {
            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const configuredRepositories = <Repositories[]>(
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                )
            );

            if (
                !gitlabAuthDetail ||
                !configuredRepositories ||
                configuredRepositories.length === 0
            ) {
                this.logger.warn({
                    message: 'GitLab auth details or repositories not found.',
                    context: GitlabService.name,
                    metadata: params,
                });
                return [];
            }

            let reposToProcess: Repositories[] = configuredRepositories;

            if (repository && repository.name) {
                const foundRepo = configuredRepositories.find(
                    (r) => r.name === repository.name,
                );

                if (!foundRepo) {
                    this.logger.warn({
                        message: `Repository ${repository.name} not found in the list of configured repositories.`,
                        context: GitlabService.name,
                        metadata: params,
                    });
                    return [];
                }

                reposToProcess = [foundRepo];
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const promises = reposToProcess.map((repo) =>
                this.getCommitsByRepo({
                    gitlabAPI,
                    projectId: repo.id,
                    filters,
                }),
            );

            const results = await Promise.all(promises);
            const rawCommits = results.flat();

            return rawCommits.map((rawCommit) =>
                this.transformCommit(rawCommit),
            );
        } catch (error) {
            this.logger.error({
                message: 'Error fetching commits from GitLab',
                context: GitlabService.name,
                error,
                metadata: params,
            });
            return [];
        }
    }

    /**
     * Fetches all commits for a single GitLab repository based on the provided filters.
     * @param params - The parameters for fetching commits.
     * @returns A promise that resolves to an array of raw commit data.
     */
    private async getCommitsByRepo(params: {
        gitlabAPI: InstanceType<typeof Gitlab<false>>; // false refers to camelize option
        projectId: string | number;
        filters?: {
            startDate?: Date;
            endDate?: Date;
            author?: string;
            branch?: string;
        };
    }): Promise<CommitSchema[]> {
        const { gitlabAPI, projectId, filters = {} } = params;
        const { startDate, endDate, author, branch } = filters;

        const commits = await gitlabAPI.Commits.all(projectId, {
            since: startDate?.toISOString(),
            until: endDate?.toISOString(),
            author: author, // doesn't seem to work
            refName: branch,
            perPage: 100,
            all: true,
        });

        const filteredCommits = commits.filter((commit) => {
            let isValid = true;

            if (author) {
                isValid =
                    isValid &&
                    (commit.author_name === author ||
                        commit.committer_name === author);
            }

            return isValid;
        });

        return filteredCommits.reverse();
    }

    async getListMembers(
        params: any,
    ): Promise<{ name: string; id: string | number; type?: string }[]> {
        const gitlabAuthDetail = await this.getAuthDetails(
            params.organizationAndTeamData,
        );

        if (!gitlabAuthDetail) {
            return [];
        }

        const integration = await this.integrationService.findOne({
            organization: {
                uuid: params.organizationAndTeamData.organizationId,
            },
            team: {
                uuid: params.organizationAndTeamData.teamId,
            },
            ...connectionScope(params.organizationAndTeamData),
            platform: PlatformType.GITLAB,
        });

        const integrationConfig = await this.integrationConfigService.findOne({
            integration: { uuid: integration?.uuid },
            configKey: IntegrationConfigKey.REPOSITORIES,
            team: { uuid: params.organizationAndTeamData.teamId },
        });

        const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

        // A connection with no repositories saved yet has no members to list.
        const repositories = integrationConfig?.configValue ?? [];
        const users = [];
        const batchSize = 10;

        for (let i = 0; i < repositories.length; i += batchSize) {
            const batch = repositories.slice(i, i + batchSize);
            const results = await Promise.allSettled(
                batch.map((repository) =>
                    gitlabAPI.Projects.allUsers(repository.id),
                ),
            );

            results.forEach((result, index) => {
                if (result.status === 'fulfilled') {
                    users.push(...result.value);
                } else {
                    this.logger.error({
                        message: 'Failed to fetch users for repository',
                        context: GitlabService.name,
                        error: result.reason,
                        metadata: {
                            organizationId:
                                params.organizationAndTeamData?.organizationId,
                            teamId: params.organizationAndTeamData?.teamId,
                            repositoryId: batch[index].id,
                        },
                    });
                }
            });

            // A caller that revokes access on absence cannot read a repository
            // it failed to list as "nobody has access there".
            const failed = results.find(
                (result): result is PromiseRejectedResult =>
                    result.status === 'rejected',
            );
            if (params.requireComplete && failed) {
                throw failed.reason;
            }
        }

        const uniqueUsersMap = new Map();
        for (const user of users) {
            if (!uniqueUsersMap.has(user.id)) {
                uniqueUsersMap.set(user.id, user);
            }
        }

        const types = params.determineBots
            ? await this.classifyGitlabUsers(gitlabAPI, [
                  ...uniqueUsersMap.keys(),
              ])
            : undefined;

        for (const [id, user] of uniqueUsersMap) {
            uniqueUsersMap.set(id, {
                ...user,
                type: types?.get(String(id)) ?? 'user',
            });
        }

        const uniqueUsers = Array.from(uniqueUsersMap.values());

        return uniqueUsers.map((user) => {
            return {
                name: user.name,
                id: user.id,
                type: user.type,
            };
        });
    }

    async verifyConnection(
        params: any,
    ): Promise<CodeManagementConnectionStatus> {
        try {
            if (!params.organizationAndTeamData.organizationId)
                return {
                    platformName: PlatformType.GITLAB,
                    isSetupComplete: false,
                    hasConnection: false,
                    config: {},
                };

            const [gitlabRepositories, gitlabOrg] = await Promise.all([
                this.findOneByOrganizationAndTeamDataAndConfigKey(
                    params.organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                ),
                this.integrationService.findOne({
                    organization: {
                        uuid: params.organizationAndTeamData.organizationId,
                    },
                    team: { uuid: params.organizationAndTeamData.teamId },
                    ...connectionScope(params.organizationAndTeamData),
                    status: true,
                    platform: PlatformType.GITLAB,
                }),
            ]);

            const hasRepositories = gitlabRepositories?.length > 0;

            const gitlabAuthDetails = gitlabOrg?.authIntegration?.authDetails;

            // Unchanged for setup, and deliberately so: the TOKEN branch below
            // does not require repositories, so letting a derived TOKEN through
            // would stop a legacy PAT with none from being rejected as
            // unconfigured.
            const authMode = gitlabAuthDetails?.authMode
                ? gitlabAuthDetails.authMode
                : AuthMode.OAUTH;

            // What the settings card reads, and only that: its
            // `=== AuthMode.OAUTH` check is the only thing keeping an OAuth
            // connection away from a rotation modal that saves a PAT, which
            // REPLACES authDetails and drops the refresh token for good.
            const cardAuthMode = deriveGitlabAuthMode(gitlabAuthDetails);

            const isSetupComplete =
                (!!hasRepositories &&
                    authMode === AuthMode.OAUTH &&
                    !!gitlabOrg?.authIntegration?.authDetails.accessToken) ||
                (authMode === AuthMode.TOKEN &&
                    !!gitlabOrg?.authIntegration?.authDetails?.accessToken);

            return {
                platformName: PlatformType.GITLAB,
                isSetupComplete,
                hasConnection: !!gitlabOrg,
                config: {
                    hasRepositories: hasRepositories,
                    status: gitlabRepositories?.installationStatus,
                    host: gitlabOrg?.authIntegration?.authDetails?.host ?? '',
                    // The settings card reads this to decide whether it may
                    // offer the token rotation, so it carries the DERIVED mode.
                    // The setup check above keeps its own reading of a missing
                    // mode, on purpose.
                    authMode: cardAuthMode,
                },
                category: IntegrationCategory.CODE_MANAGEMENT,
            };
        } catch (err) {
            throw new BadRequestException(err);
        }
    }

    async addAccessToken(
        organizationAndTeamData: OrganizationAndTeamData,
        authDetails: any,
    ): Promise<IntegrationEntity> {
        const authUuid = uuidv4();

        const authIntegration = await this.authIntegrationService.create({
            uuid: authUuid,
            status: true,
            authDetails,
            organization: { uuid: organizationAndTeamData.organizationId },
            team: { uuid: organizationAndTeamData.teamId },
        });

        return this.addIntegration(
            organizationAndTeamData,
            authIntegration?.uuid,
        );
    }

    async addIntegration(
        organizationAndTeamData: OrganizationAndTeamData,
        authIntegrationId: string,
    ): Promise<IntegrationEntity> {
        const integrationUuid = uuidv4();

        return this.integrationService.create({
            uuid: integrationUuid,
            platform: PlatformType.GITLAB,
            integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
            status: true,
            organization: { uuid: organizationAndTeamData.organizationId },
            team: { uuid: organizationAndTeamData.teamId },
            authIntegration: { uuid: authIntegrationId },
        });
    }

    async getAuthDetails(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<GitlabAuthDetail> {
        const gitlabAuthDetail =
            await this.integrationService.getPlatformAuthDetails<GitlabAuthDetail>(
                organizationAndTeamData,
                PlatformType.GITLAB,
            );

        return {
            ...gitlabAuthDetail,
            // Not the card's derivation: `instanceGitlabApi` reads this mode to
            // decide whether the stored token is raw (OAuth) or encrypted
            // (PAT), so inferring TOKEN for a record that predates the field and
            // carries a raw token would send it to `decrypt` and break the
            // connection. A missing mode keeps the reading this path has always
            // had; the settings card derives its own, for the UI only.
            authMode: gitlabAuthDetail?.authMode || AuthMode.OAUTH,
        };
    }

    async findOneByOrganizationAndTeamDataAndConfigKey(
        organizationAndTeamData: OrganizationAndTeamData,
        configKey:
            | IntegrationConfigKey.INSTALLATION_GITHUB
            | IntegrationConfigKey.REPOSITORIES,
    ): Promise<any> {
        try {
            const integration = await this.integrationService.findOne({
                organization: { uuid: organizationAndTeamData.organizationId },
                team: { uuid: organizationAndTeamData.teamId },
                ...connectionScope(organizationAndTeamData),
                platform: PlatformType.GITLAB,
            });

            if (!integration) return;

            const integrationConfig =
                await this.integrationConfigService.findOne({
                    integration: { uuid: integration?.uuid },
                    team: { uuid: organizationAndTeamData.teamId },
                    configKey,
                });

            return integrationConfig?.configValue || null;
        } catch (err) {
            throw new BadRequestException(err);
        }
    }

    async getMergeRequestFromRepository(
        gitlab: InstanceType<typeof Gitlab>,
        projectId: string,
        startDate?: string,
        endDate?: string,
        state: string = 'all',
    ): Promise<any[]> {
        const options: any = {
            projectId,
            sort: 'desc',
            createdAfter: startDate,
            createdBefore: endDate,
        };

        if (state !== 'all' && state !== null) {
            options.state = state;
        }

        return await gitlab.MergeRequests.all(options);
    }

    async getPullRequestsWithFiles(
        params: any,
    ): Promise<PullRequestWithFiles[] | null> {
        try {
            if (!params?.organizationAndTeamData.organizationId) {
                return null;
            }

            const filters = params?.filters ?? {};
            const { startDate, endDate } = filters?.period || {};
            const prStatus = filters?.prStatus || 'all';
            const perRepoLimit = Math.min(Math.max(filters?.limit || 5, 1), 10);
            const repoFilter = filters?.repositoryId
                ? new Set([String(filters.repositoryId)])
                : null;
            const useFastPath = Boolean(
                filters?.repositoryId || filters?.limit,
            );

            const gitlabAuthDetail = await this.getAuthDetails(
                params?.organizationAndTeamData,
            );

            const repositories =
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    params?.organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                );

            if (!gitlabAuthDetail || !repositories) {
                return null;
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const pullRequestsWithFiles: PullRequestWithFiles[] = [];

            for (const repo of repositories) {
                if (
                    repoFilter &&
                    !repoFilter.has(String(repo.id)) &&
                    !repoFilter.has(String(repo.name))
                ) {
                    continue;
                }

                let mergeRequests = await this.getMergeRequestFromRepository(
                    gitlabAPI,
                    repo.id,
                    startDate,
                    endDate,
                    prStatus,
                );

                if (useFastPath) {
                    mergeRequests = mergeRequests
                        .sort(
                            (a, b) =>
                                new Date(b.created_at).getTime() -
                                new Date(a.created_at).getTime(),
                        )
                        .slice(0, perRepoLimit);
                }

                const pullRequestDetails = await Promise.all(
                    mergeRequests.map(async (pullRequest) => {
                        const filesWithChanges = filters?.skipFiles
                            ? []
                            : await this.countChangesInMergeRequest(
                                  gitlabAPI,
                                  repo.id,
                                  pullRequest.iid,
                              );

                        return {
                            id: pullRequest.id,
                            pull_number: pullRequest.number ?? pullRequest.iid,
                            state: pullRequest.state,
                            title: pullRequest.title,
                            repository: repo,
                            pullRequestFiles: filesWithChanges, // Includes the files with changes
                        };
                    }),
                );

                pullRequestsWithFiles.push(...pullRequestDetails);
            }

            return pullRequestsWithFiles;
        } catch (error) {
            this.logger.error({
                message: 'getPullRequestsWithFiles failed',
                context: 'GitlabService',
                error,
            });
        }
    }

    private async getPullRequestFiles(
        gitlab: InstanceType<typeof Gitlab>,
        projectId: string,
        merge_number: number,
    ): Promise<any> {
        try {
            const files = await gitlab.MergeRequests.allDiffs(
                projectId,
                merge_number,
            );

            return files;
        } catch (error) {
            if (
                error?.cause?.response?.status === 404 ||
                error?.status === 404
            ) {
                // Fallback for GitLab < 15.7 where /diffs endpoint doesn't exist
                const mr = await gitlab.MergeRequests.showChanges(
                    projectId,
                    merge_number,
                    { accessRawDiffs: true },
                );

                return mr.changes || [];
            }

            throw error;
        }
    }

    async countChangesInMergeRequest(
        gitlab: InstanceType<typeof Gitlab>,
        projectId: string,
        mergeNumber: number,
    ): Promise<any[]> {
        const files = await this.getPullRequestFiles(
            gitlab,
            projectId,
            mergeNumber,
        );

        return files.map((file) => {
            const result = this.countChanges(file.diff);
            const changes = result.adds + result.deletes;

            return {
                changes,
            };
        });
    }

    private countChanges(diff: string): { adds: number; deletes: number } {
        const lines = diff.split('\n');
        let adds = 0;
        let deletes = 0;

        lines.forEach((line) => {
            if (line.startsWith('+') && !line.startsWith('+++')) {
                adds++;
            } else if (line.startsWith('-') && !line.startsWith('---')) {
                deletes++;
            }
        });

        return { adds, deletes };
    }

    async getPullRequestsForRTTM(
        params: any,
    ): Promise<PullRequestCodeReviewTime[] | null> {
        try {
            if (!params?.organizationAndTeamData.organizationId) {
                return null;
            }

            const filters = params?.filters ?? {};
            const { startDate, endDate } = filters?.period || {};

            const gitlabAuthDetail = await this.getAuthDetails(
                params?.organizationAndTeamData,
            );

            const repositories =
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    params?.organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                );

            if (!gitlabAuthDetail || !repositories) {
                return null;
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const pullRequestCodeReviewTime: PullRequestCodeReviewTime[] = [];

            for (const repo of repositories) {
                const mergeRequests = await this.getMergeRequestFromRepository(
                    gitlabAPI,
                    repo.id,
                    startDate,
                    endDate,
                    'closed',
                );

                const pullRequestsFormatted = mergeRequests?.map(
                    (pullRequest) => ({
                        id: pullRequest.id,
                        created_at: pullRequest.created_at,
                        closed_at: pullRequest.merged_at,
                    }),
                );

                pullRequestCodeReviewTime.push(...pullRequestsFormatted);
            }

            return pullRequestCodeReviewTime;
        } catch (error) {
            this.logger.error({
                message: 'getPullRequestsForRTTM failed',
                context: 'GitlabService',
                error,
            });
        }
    }

    async getFilesByPullRequestId(params: any): Promise<any[] | null> {
        const { organizationAndTeamData, repository, prNumber } = params;

        const gitlabAuthDetail = await this.getAuthDetails(
            organizationAndTeamData,
        );

        const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

        const files = await this.getPullRequestFiles(
            gitlabAPI,
            repository.id,
            prNumber,
        );

        return files.map((file) => {
            const changeCount = this.countChanges(file.diff);
            return {
                filename: file.new_path,
                sha: file?.sha ?? null,
                status: this.mapGitlabStatus(file),
                additions: changeCount.adds,
                deletions: changeCount.deletes,
                changes: changeCount.adds + changeCount.deletes,
                patch: file.diff,
                previous_filename: file.renamed_file
                    ? file.old_path
                    : undefined,
            };
        });
    }

    async getChangedFilesSinceLastCommit(params: any) {
        const {
            organizationAndTeamData,
            repository,
            prNumber,
            lastCommit,
            keepRemovedFiles,
        } = params;

        const gitlabAuthDetail = await this.getAuthDetails(
            organizationAndTeamData,
        );

        const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

        // 1. Get the SHA of the last analyzed commit
        const baseSha = lastCommit?.sha;

        // 2. Get all commits in the MR and find the most recent one (head)
        const commits = await gitlabAPI.MergeRequests.allCommits(
            repository.id,
            prNumber,
        );

        const sortedCommits = [...commits].sort(
            (a, b) =>
                new Date(a.created_at).getTime() -
                new Date(b.created_at).getTime(),
        );

        const headSha = sortedCommits[sortedCommits?.length - 1]?.id;

        if (!headSha || !baseSha || baseSha === headSha) {
            return [];
        }

        // 3. Compare the two commits to get only the new changes
        // This returns the diff between the last reviewed commit and the latest commit
        const comparison = await gitlabAPI.Repositories.compare(
            repository.id,
            baseSha,
            headSha,
        );

        // GitLab leaves diffs out past its limits and says so here; a partial
        // list can drop the MR's own files (#2268).
        if (comparison.compare_timeout) {
            this.logger.warn({
                message: `Compare for MR!${prNumber} since ${baseSha} timed out`,
                context: GitlabService.name,
                metadata: {
                    organizationId: organizationAndTeamData?.organizationId,
                    repositoryId: repository?.id,
                    prNumber,
                    baseSha,
                    headSha,
                    reason: 'compare_timeout',
                },
            });
            return null;
        }

        const diffs = comparison.diffs || [];

        // 4. Get the MR diffs to filter out files that came from merge commits
        // MergeRequests.allDiffs only returns files that belong to the MR (relative to target branch)
        // Fallback to showChanges for GitLab < 15.7 where /diffs endpoint doesn't exist
        let mrDiffs: Array<{ new_path: string }>;
        try {
            mrDiffs = await gitlabAPI.MergeRequests.allDiffs(
                repository.id,
                prNumber,
            );
        } catch (error) {
            if (
                error?.cause?.response?.status === 404 ||
                error?.status === 404
            ) {
                const mr = await gitlabAPI.MergeRequests.showChanges(
                    repository.id,
                    prNumber,
                    { accessRawDiffs: true },
                );
                mrDiffs = mr.changes || [];
            } else {
                throw error;
            }
        }

        const mrFileNames = new Set(mrDiffs.map((f) => f.new_path));

        // 5. Keep only files that exist in both compare AND MR diffs list.
        // A file the MR added and a later push deleted is no longer in the
        // MR's diffs; a caller that asks for removed files gets it too.
        return diffs
            .filter(
                (file) =>
                    mrFileNames.has(file.new_path) ||
                    (keepRemovedFiles && file.deleted_file),
            )
            .map((file) => {
                const changeCount = this.countChanges(file.diff);

                return {
                    filename: file.new_path,
                    status: this.mapGitlabStatus(file),
                    additions: changeCount.adds,
                    deletions: changeCount.deletes,
                    changes: changeCount.adds + changeCount.deletes,
                    patch: file.diff,
                };
            });
    }

    async getPullRequestFilesAtCommit(
        params: Parameters<
            ICodeManagementService['getPullRequestFilesAtCommit']
        >[0],
    ): Promise<FileChange[] | null> {
        const {
            organizationAndTeamData,
            repository,
            prNumber,
            baseBranch,
            baseSha,
            headSha,
        } = params;

        try {
            const gitlabAPI = this.instanceGitlabApi(
                await this.getAuthDetails(organizationAndTeamData),
            );

            // Not straight: from the merge base, so only the MR's own changes.
            // The base the review saw, when known: a rewritten target branch
            // (a stacked MR's lower branch) no longer leads there (#2872).
            const comparison = await gitlabAPI.Repositories.compare(
                repository.id,
                baseSha || baseBranch,
                headSha,
                { straight: false },
            );

            return (comparison.diffs || []).map((file) => {
                const changeCount = this.countChanges(file.diff || '');
                return {
                    filename: file.new_path,
                    previous_filename:
                        file.old_path !== file.new_path
                            ? file.old_path
                            : undefined,
                    status: this.mapGitlabStatus(file),
                    additions: changeCount.adds,
                    deletions: changeCount.deletes,
                    changes: changeCount.adds + changeCount.deletes,
                    patch: file.diff,
                } as FileChange;
            });
        } catch (error) {
            // A rate limit is not a missing diff: the caller must not answer it
            // with a full review.
            if (is429Error(error)) throw error;
            this.logger.warn({
                message: `Could not read the diff of MR!${prNumber} at ${headSha}`,
                context: GitlabService.name,
                error,
                metadata: {
                    organizationId: organizationAndTeamData?.organizationId,
                    repositoryId: repository?.id,
                    prNumber,
                    baseBranch,
                    baseSha,
                    headSha,
                    reason: 'compare_failed',
                },
            });
            return null;
        }
    }

    /*************  ✨ Codeium Command ⭐  *************/
    /**
     * Maps the GitLab commit status to a standard status.
     *
     * Returns 'added', 'removed', 'renamed', or 'modified'.
     *
     * @param change - The commit change object.
     * @returns The mapped status.
     */
    private mapGitlabStatus(change: any): string {
        if (change.new_file) {
            return 'added';
        }
        if (change.deleted_file) {
            return 'removed';
        }
        if (change.renamed_file) {
            return 'renamed';
        }

        return 'modified';
    }

    formatCodeBlock(language: string, code: string) {
        return `\`\`\`${language}\n${code}\n\`\`\``;
    }

    private dedentCode(code: string): string {
        const lines = code.split('\n');
        const indents = lines
            .filter((line) => line.trim().length > 0)
            .map((line) => line.match(/^[ \t]*/)?.[0].length ?? 0);
        if (indents.length === 0) return code;
        const minIndent = Math.min(...indents);
        if (minIndent === 0) return code;
        return lines
            .map((line) =>
                line.length >= minIndent ? line.slice(minIndent) : line,
            )
            .join('\n');
    }

    formatSub(text: string) {
        return `<sub>${text}</sub>\n\n`;
    }

    formatBodyForGitLab(
        lineComment: any,
        repository: any,
        translations: any,
        suggestionCopyPrompt: boolean,
    ) {
        const severityShield = lineComment?.suggestion
            ? getSeverityLevelShield(lineComment.suggestion.severity)
            : '';
        const suggestionContent = `${formatTitleLine(lineComment?.suggestion?.oneSentenceSummary)}${lineComment?.body?.suggestionContent || ''}`;
        const actionStatement = lineComment?.body?.actionStatement
            ? `${lineComment.body.actionStatement}\n\n`
            : '';

        const badges =
            [
                getCodeReviewBadge(),
                lineComment?.suggestion
                    ? getSuggestionShield(lineComment.suggestion)
                    : '',
                severityShield,
            ].join(' ') + '\n\n';

        const copyPrompt = formatFixBlock({
            copyPrompt: suggestionCopyPrompt ?? true,
            path: lineComment?.path,
            startLine: lineComment?.start_line,
            endLine: lineComment?.line,
            prompt: resolveAgentPrompt(lineComment?.suggestion),
            improvedCode: this.dedentCode(
                lineComment?.body?.improvedCode || '',
            ),
            language: lineComment?.suggestion?.language || repository?.language,
        });

        return [
            badges,
            suggestionContent,
            actionStatement,
            copyPrompt,
            this.formatSub(translations.talkToKody),
            this.formatSub(translations.feedback) +
                '<!-- kody-codereview -->&#8203;\n&#8203;',
        ]
            .join('\n')
            .trim();
    }

    async createReviewComment(params: any): Promise<ReviewComment | null> {
        const {
            organizationAndTeamData,
            repository,
            prNumber,
            lineComment,
            commit,
            language,
            suggestionCopyPrompt = true,
        } = params;

        const gitlabAuthDetail = await this.getAuthDetails(
            organizationAndTeamData,
        );

        const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

        try {
            // 1. Retrieve the MR versions to determine the `baseSha` and `startSha`
            const versions = await gitlabAPI.MergeRequests.allDiffVersions(
                repository.id,
                prNumber,
            );

            // 2. The `baseSha` usually comes from the `base_commit_sha` of the first version
            const baseSha = versions[0].base_commit_sha;

            // 3. The `startSha` is typically the first commit of the diff in the first version
            const startSha = versions[0].start_commit_sha;
            const translations = getTranslationsForLanguageByCategory(
                language as LanguageValue,
                TranslationsCategory.ReviewComment,
            );

            const bodyFormatted = this.formatBodyForGitLab(
                lineComment,
                repository,
                translations,
                suggestionCopyPrompt,
            );

            // Only while the range still is the one resolved from the diff: a
            // line-mismatch retry that collapses it posts a single-line note.
            // And only while the merge request's latest version is the commit
            // that was reviewed: a push during the review moves the line codes
            // away from the lines the range was resolved on, and GitLab does
            // not validate them, so the note keeps its single line instead.
            const range = lineComment.gitlabRange;
            const lineRange =
                range &&
                lineComment.start_line === range.start.line &&
                lineComment.line === range.end.line &&
                !!commit?.sha &&
                versions[0].head_commit_sha === commit.sha
                    ? buildGitlabLineRange(lineComment.path, range)
                    : undefined;

            const discussion = await gitlabAPI.MergeRequestDiscussions.create(
                repository.id,
                prNumber,
                bodyFormatted,
                {
                    position: {
                        positionType: 'text',
                        baseSha: baseSha,
                        startSha: startSha,
                        headSha: commit?.sha,
                        newPath: lineComment.path,
                        // GitLab has no `endLine` on a discussion position (a
                        // range needs `line_range` with line codes), so a
                        // `start_line` here pinned the note to the top of the
                        // range, above the defect. `line` is the range's last
                        // line, where the note sits; `lineRange` makes GitLab
                        // highlight the whole range, so the defect is inside it.
                        newLine: lineComment.line,
                        ...(lineRange && { lineRange }),
                    },
                },
            );

            this.logger.log({
                message: `Created line comment for PR#${prNumber}`,
                context: GitlabService.name,
                metadata: { ...params },
            });

            return {
                id: discussion?.notes[0]?.id,
                pullRequestReviewId: discussion?.id,
                body: discussion?.notes[0]?.body,
                createdAt: discussion?.notes[0]?.created_at,
                updatedAt: discussion?.notes[0]?.updated_at,
            };
        } catch (error) {
            // A rate-limit error carries no `cause`; reading it threw a
            // TypeError that hid the 429 from the caller.
            const isLineMismatch = !!error?.cause?.description?.includes(
                'must be a valid line code',
            );

            const errorType = isLineMismatch
                ? 'failed_lines_mismatch'
                : 'failed';

            this.logger.error({
                message: `Error creating line comment for PR#${prNumber}`,
                context: GitlabService.name,
                error: error,
                metadata: {
                    ...params,
                    errorType,
                },
            });

            throw {
                ...error,
                errorType,
            };
        }
    }

    async createIssueComment(params: any): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository, prNumber, body } =
                params;

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            // Status and summary comments must not open resolvable threads.
            // PR-level findings carry a suggestion and remain discussions.
            const response = params.suggestion
                ? await gitlabAPI.MergeRequestDiscussions.create(
                      repository.id,
                      prNumber,
                      body,
                  )
                : await gitlabAPI.MergeRequestNotes.create(
                      repository.id,
                      prNumber,
                      body,
                  );

            return response;
        } catch (error) {
            this.logger.error({
                message: 'Error creating the comment:',
                context: GitlabService.name,
                serviceName: 'GitlabService createIssueComment',
                error: error,
                metadata: {
                    ...params,
                },
            });
            return null;
        }
    }

    async createSingleIssueComment(params: any): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository, prNumber, body } =
                params;

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            // Create the comment in the Merge Request
            const response = await gitlabAPI.MergeRequestNotes.create(
                repository.id,
                prNumber,
                body,
            );

            return response;
        } catch (error) {
            this.logger.error({
                message: 'Error creating the comment:',
                context: GitlabService.name,
                serviceName: 'GitlabService createIssueComment',
                error: error,
                metadata: {
                    ...params,
                },
            });
            return null;
        }
    }

    async createCommentInPullRequest(params: any): Promise<any | null> {
        const {
            organizationAndTeamData,
            repository,
            prNumber,
            overallComment,
        } = params;

        const gitlabAuthDetail = await this.getAuthDetails(
            organizationAndTeamData,
        );

        const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

        try {
            const response = await gitlabAPI.MergeRequestNotes.create(
                repository.id,
                prNumber,
                overallComment,
            );
            return response;
        } catch (error) {
            console.error('Error creating comment in GitLab:', error);
            return null;
        }
    }

    async getRepositoryContentFile(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        file: any;
        pullRequest: any;
        throwOnReadError?: boolean;
    }): Promise<any | null> {
        const gitlabAuthDetail = await this.getAuthDetails(
            params.organizationAndTeamData,
        );

        const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

        try {
            const filePath = params.file?.filename;
            if (!filePath) {
                return null;
            }

            const headRef = params?.pullRequest?.head?.ref;
            const baseRef = params?.pullRequest?.base?.ref;

            const headProjectId =
                params?.pullRequest?.head?.repo?.id ??
                params?.pullRequest?.head?.projectId ??
                params?.pullRequest?.head?.repoId ??
                params?.repository?.id;
            const baseProjectId =
                params?.pullRequest?.base?.repo?.id ??
                params?.pullRequest?.base?.projectId ??
                params?.pullRequest?.base?.repoId ??
                params?.repository?.id;

            const attempts: Array<{
                projectId: string;
                ref: string;
                source: string;
            }> = [];

            if (headRef && headProjectId) {
                attempts.push({
                    projectId: headProjectId,
                    ref: headRef,
                    source: 'head',
                });
            }

            if (baseRef && baseProjectId) {
                attempts.push({
                    projectId: baseProjectId,
                    ref: baseRef,
                    source: 'base',
                });
            }

            const tried = new Set<string>();
            for (const attempt of attempts) {
                const key = `${attempt.projectId}:${attempt.ref}`;
                if (tried.has(key)) continue;
                tried.add(key);

                try {
                    const fileContent = await gitlabAPI.RepositoryFiles.show(
                        attempt.projectId,
                        filePath,
                        attempt.ref,
                    );

                    return {
                        data: {
                            content: fileContent.content,
                            encoding: 'base64',
                        },
                    };
                } catch (attemptError: any) {
                    const isNotFound = this.isGitlabNotFoundError(attemptError);

                    const logPayload = {
                        message: isNotFound
                            ? 'File not found in GitLab attempt'
                            : 'Error fetching file content from GitLab attempt',
                        context: GitlabService.name,
                        error: attemptError,
                        metadata: {
                            repository: params.repository,
                            file: filePath,
                            attempt,
                        },
                    };

                    if (isNotFound) {
                        this.logger.warn(logPayload);
                        continue; // Try next ref/project combo
                    }

                    this.logger.error(logPayload);
                    if (
                        params.throwOnReadError &&
                        isTransientProviderError(attemptError)
                    ) {
                        throw attemptError;
                    }
                }
            }

            // Final fallback: try default branch only if all prior attempts failed
            if (params.repository?.id) {
                try {
                    const defaultBranch = await this.getDefaultBranch({
                        organizationAndTeamData: params.organizationAndTeamData,
                        repository: {
                            id: params.repository?.id,
                            name: params.repository?.name,
                        },
                    });

                    if (defaultBranch) {
                        try {
                            const fileContent =
                                await gitlabAPI.RepositoryFiles.show(
                                    params.repository.id,
                                    filePath,
                                    defaultBranch,
                                );

                            return {
                                data: {
                                    content: fileContent.content,
                                    encoding: 'base64',
                                },
                            };
                        } catch (defaultAttemptError: any) {
                            const isNotFound =
                                this.isGitlabNotFoundError(defaultAttemptError);

                            const logPayload = {
                                message: isNotFound
                                    ? 'File not found in GitLab default branch attempt'
                                    : 'Error fetching file content from GitLab default branch attempt',
                                context: GitlabService.name,
                                error: defaultAttemptError,
                                metadata: {
                                    repository: params.repository,
                                    file: filePath,
                                    attempt: {
                                        projectId: params.repository.id,
                                        ref: defaultBranch,
                                        source: 'default',
                                    },
                                },
                            };

                            if (isNotFound) {
                                this.logger.warn(logPayload);
                            } else {
                                this.logger.error(logPayload);
                                if (
                                    params.throwOnReadError &&
                                    isTransientProviderError(
                                        defaultAttemptError,
                                    )
                                ) {
                                    throw defaultAttemptError;
                                }
                            }
                        }
                    }
                } catch (defaultBranchError) {
                    if (
                        params.throwOnReadError &&
                        isTransientProviderError(defaultBranchError)
                    ) {
                        throw defaultBranchError;
                    }
                    this.logger.warn({
                        message:
                            'Could not resolve default branch while fetching file content',
                        context: GitlabService.name,
                        error: defaultBranchError,
                        metadata: {
                            repository: params.repository,
                            file: filePath,
                        },
                    });
                }
            }

            this.logger.warn({
                message:
                    'Exhausted all attempts to fetch file content from GitLab',
                context: GitlabService.name,
                metadata: {
                    repository: params.repository,
                    file: filePath,
                    attempts,
                },
            });
            return null;
        } catch (error) {
            this.logger.error({
                message: 'Error fetching file content from GitLab',
                context: GitlabService.name,
                error,
                metadata: { repository: params.repository, file: params.file },
            });
            if (params.throwOnReadError && isTransientProviderError(error)) {
                throw error;
            }
            return null;
        }
    }

    /**
     * The repositories config of `repository` on the GitLab instance that
     * sent the webhook (`host`, or the same `group/project` under that id).
     * GitLab numbers projects per instance, so the id alone matches projects
     * of other connected instances, and of other platforms.
     */
    async findTeamAndOrganizationIdByConfigKey(params: {
        repository: { id?: string | number; name?: string };
        host?: string;
        repositoryFullName?: string;
    }): Promise<IntegrationConfigEntity | null> {
        try {
            const repositoryId = String(params?.repository?.id ?? '');
            if (!repositoryId) {
                return null;
            }

            const configs =
                await this.integrationConfigService.findIntegrationConfigWithTeams(
                    IntegrationConfigKey.REPOSITORIES,
                    repositoryId,
                    PlatformType.GITLAB,
                );

            return (
                instanceConfigsForWebhook(configs, {
                    host: params.host,
                    repositoryId,
                    repositoryFullName: params.repositoryFullName,
                })[0] ?? null
            );
        } catch (err) {
            throw new BadRequestException(err);
        }
    }

    async updateIssueComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string };
        prNumber: number;
        commentId: string | number;
        body: string;
        noteId?: number;
        threadId?: string | number;
    }): Promise<any | null> {
        try {
            const {
                organizationAndTeamData,
                repository,
                prNumber,
                commentId,
                body,
                noteId,
                threadId,
            } = params;

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const response =
                threadId != null
                    ? await gitlabAPI.MergeRequestDiscussions.editNote(
                          repository.id,
                          prNumber,
                          String(threadId),
                          noteId ?? Number(commentId),
                          { body },
                      )
                    : await gitlabAPI.MergeRequestNotes.edit(
                          repository.id,
                          prNumber,
                          noteId ?? Number(commentId),
                          { body },
                      );

            return response;
        } catch (error) {
            this.logger.error({
                message: 'Error updating the comment:',
                context: GitlabService.name,
                serviceName: 'GitlabService updateIssueComment',
                error: error,
                metadata: {
                    ...params,
                },
            });
            throw error;
        }
    }

    async getCommitsForPullRequestForCodeReview(
        params: any,
    ): Promise<any[] | null> {
        const { organizationAndTeamData, repository, prNumber } = params;

        try {
            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const commits = await gitlabAPI.MergeRequests.allCommits(
                repository.id,
                prNumber,
            );

            this.logger.log({
                message: `Processing ${commits.length} commits for PR #${prNumber}`,
                context: GitlabService.name,
                serviceName:
                    'GitlabService getCommitsForPullRequestForCodeReview',
                metadata: {
                    prNumber,
                    repositoryId: repository.id,
                    commitsCount: commits.length,
                },
            });

            const authorKey = (email?: string, name?: string) =>
                `${(email || '').toLowerCase()}|${name || ''}`;
            const uniqueAuthors = new Map<
                string,
                { email?: string; userName?: string }
            >();
            for (const commit of commits) {
                const key = authorKey(
                    commit?.author_email,
                    commit?.author_name,
                );
                if (!uniqueAuthors.has(key)) {
                    uniqueAuthors.set(key, {
                        email: commit?.author_email,
                        userName: commit?.author_name,
                    });
                }
            }

            const USER_LOOKUP_CONCURRENCY = 5;
            const authorEntries = Array.from(uniqueAuthors.entries());
            const userByAuthorKey = new Map<string, any>();
            for (
                let i = 0;
                i < authorEntries.length;
                i += USER_LOOKUP_CONCURRENCY
            ) {
                const batch = authorEntries.slice(
                    i,
                    i + USER_LOOKUP_CONCURRENCY,
                );
                const results = await Promise.all(
                    batch.map(([key, a]) =>
                        this.getUserByEmailOrNameWithRetry({
                            organizationAndTeamData,
                            email: a.email,
                            userName: a.userName || '',
                        }).then((user) => [key, user] as const),
                    ),
                );
                for (const [key, user] of results) {
                    userByAuthorKey.set(key, user);
                }
            }

            const commitDetails = commits.map((commit) => {
                const user = userByAuthorKey.get(
                    authorKey(commit?.author_email, commit?.author_name),
                );

                return {
                    sha: commit?.id,
                    message: commit?.message,
                    created_at: commit?.created_at,
                    author: {
                        name: commit?.author_name,
                        email: commit?.author_email,
                        date: commit?.authored_date,
                        username: user ? user.username : null,
                        id: user && user.id ? user.id : null,
                    },
                    parents:
                        commit?.parent_ids
                            ?.map((p) => ({ sha: p ?? '' }))
                            ?.filter((p) => p.sha) ?? [],
                };
            });

            const sortedCommits = commitDetails.sort((a, b) => {
                return (
                    new Date(a?.created_at).getTime() -
                    new Date(b?.created_at).getTime()
                );
            });

            return sortedCommits;
        } catch (error) {
            this.logger.error({
                message: `Error fetching commits for PR #${prNumber}`,
                context: GitlabService.name,
                serviceName:
                    'GitlabService getCommitsForPullRequestForCodeReview',
                error: error,
                metadata: params,
            });
            throw error;
        }
    }

    async createMergeRequestWebhook(params: any) {
        const { organizationAndTeamData } = params;

        // When this run began observing. The failure record carries the moment
        // it was written, and a run whose observation predates the stored one
        // does not write at all — the caller fires this method without awaiting
        // it, so two saves can finish out of order and the older one must not
        // erase or resurrect what the newer one recorded (#2003 review).
        const startedAt = new Date().toISOString();

        const webhookUrl = process.env.API_GITLAB_CODE_MANAGEMENT_WEBHOOK; // Replace with your webhook URL

        // Read the selection first: if auth resolution fails, the failure still
        // has to be recorded per selected repository, and the selection is what
        // names them (#1983 review). Reading it later also let a missing config
        // make the loop non-iterable before anything was written.
        //
        // The read sits in its own try on purpose: the repository wraps ANY
        // failure in a BadRequestException, and with the read outside every try
        // that rejection escaped the method unlogged and unrecorded while the
        // only caller swallows it — a transient DB failure left no
        // reconciliation, no record and no trace. Without a selection there is
        // nothing that can name the projects, so the log is what carries it.
        let selection: Repositories[] = [];

        try {
            const repositories = <Repositories[]>(
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    params?.organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                )
            );
            selection = Array.isArray(repositories) ? repositories : [];
        } catch (error) {
            this.logger.error({
                message:
                    'Error reading the repository selection for GitLab webhook reconciliation',
                context: GitlabService.name,
                serviceName: 'GitlabService createMergeRequestWebhook',
                error: error,
                metadata: { organizationAndTeamData },
            });
            return;
        }

        try {
            // Upstream reconciles through `ensureSingleKodusHook` (one Kodus
            // hook left on the project, duplicates removed) rather than a bare
            // existence check: concurrent passes each added their own hook and
            // GitLab delivers every event once per hook. A throw from it is a
            // provider failure like any other, so it is recorded per repository
            // below — the whole point of this PR is that a project without a
            // hook says WHY (#1983).
            let gitlabAPI: ReturnType<GitlabService['instanceGitlabApi']>;
            let integrationId: string | undefined;
            let host: string | undefined;
            let signExisting = false;
            try {
                const gitlabAuthDetail = await this.getAuthDetails(
                    organizationAndTeamData,
                );

                gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);
                integrationId = gitlabAuthDetail?.integrationId;
                host = gitlabAuthDetail?.host;
                signExisting = signsExistingWebhooks(gitlabAuthDetail);
            } catch (error) {
                // An expired or revoked token means no webhook can be created
                // for ANY selected project: record one failure per project
                // before rethrowing, otherwise the alert this PR adds never
                // renders and the silent failure #1983 is about survives.
                // Through the same guard as the success path: this write
                // replaces the stored value wholesale, so a run whose auth
                // failed after a newer run already recorded its own state must
                // not overwrite it with entries for repositories that are no
                // longer selected.
                await this.recordWebhookCreationFailuresGuarded(
                    organizationAndTeamData,
                    selection,
                    this.failuresForSelection(selection, error),
                    startedAt,
                );
                throw error;
            }

            const failures: Record<string, { reason: string; at: string }> = {};
            let unsigned = 0;

            // One project failing must not cost the others their hook, and it
            // must leave a trace. The caller fires this method without awaiting
            // it and swallows the rejection, so a 403 used to leave the
            // selection looking saved while the project stayed without a
            // webhook and no review ever ran (#1983).
            for (const repo of selection) {
                try {
                    const signed = await this.ensureSingleKodusHook(
                        gitlabAPI,
                        repo.id,
                        webhookUrl,
                        organizationAndTeamData,
                        deriveWebhookSecret({
                            platformType: PlatformType.GITLAB,
                            host,
                            repositoryId: repo.id,
                        }),
                        signExisting,
                    );
                    if (!signed) {
                        unsigned += 1;
                    }
                    this.logger.log({
                        message: 'Webhook added to project',
                        context: GitlabService.name,
                        serviceName: 'GitlabService createMergeRequestWebhook',
                        metadata: { repositoryId: repo.id },
                    });
                } catch (error) {
                    failures[String(repo.id)] = {
                        reason: this.describeWebhookCreationFailure(error),
                        at: new Date().toISOString(),
                    };

                    this.logger.error({
                        message: 'Error creating webhook:',
                        context: GitlabService.name,
                        serviceName: 'GitlabService createMergeRequestWebhook',
                        error: error,
                        metadata: {
                            organizationId:
                                organizationAndTeamData?.organizationId,
                            teamId: organizationAndTeamData?.teamId,
                            repositoryId: repo.id,
                        },
                    });
                }
            }

            await this.recordWebhookCreationFailuresGuarded(
                organizationAndTeamData,
                selection,
                failures,
                startedAt,
            );

            // Every selected project now sends the token, so unsigned
            // deliveries for this integration can go.
            if (
                integrationId &&
                selection.length > 0 &&
                unsigned === 0 &&
                Object.keys(failures).length === 0
            ) {
                await this.authIntegrationService.markWebhooksSigned(
                    integrationId,
                );
            }
        } catch (error) {
            // The caller fires this method unawaited and only swallows the
            // rejection: auth resolution, or a missing REPOSITORIES config that
            // makes the loop below non-iterable, used to escape the method as
            // an unhandled rejection instead of reaching this log.
            this.logger.error({
                message: 'Error creating GitLab webhooks',
                context: GitlabService.name,
                serviceName: 'GitlabService createMergeRequestWebhook',
                error: error,
                metadata: { organizationAndTeamData },
            });
        }
    }

    async ensureRepositoryWebhooks(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositories: Repositories[];
    }): Promise<WebhookSetupResult> {
        const { organizationAndTeamData, repositories = [] } = params;
        const labels = {
            provider: 'GitLab',
            permissionHint:
                'Creating a project webhook needs the Maintainer or Owner role on the project.',
        };

        if (!repositories.length) {
            return { configured: [], failed: {}, notAttempted: [] };
        }

        let gitlabAPI: ReturnType<GitlabService['instanceGitlabApi']>;
        let host: string | undefined;
        let signExisting = false;
        const webhookUrl = process.env.API_GITLAB_CODE_MANAGEMENT_WEBHOOK;

        try {
            if (!webhookUrl) {
                throw new Error(
                    'The GitLab webhook URL is not configured (API_GITLAB_CODE_MANAGEMENT_WEBHOOK)',
                );
            }

            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            host = authDetails?.host;
            signExisting = signsExistingWebhooks(authDetails);
            gitlabAPI = this.instanceGitlabApi(authDetails);
        } catch (error) {
            this.logger.error({
                message: 'Could not start GitLab webhook setup',
                context: GitlabService.name,
                error,
                metadata: {
                    organizationAndTeamData,
                    repositoryCount: repositories.length,
                },
            });
            return failWebhookSetupForAll(repositories, error, labels);
        }

        let unsigned = 0;
        const setup = await runWebhookSetup(
            repositories,
            async (repo) => {
                const signed = await this.ensureSingleKodusHook(
                    gitlabAPI,
                    repo.id,
                    webhookUrl,
                    organizationAndTeamData,
                    deriveWebhookSecret({
                        platformType: PlatformType.GITLAB,
                        host,
                        repositoryId: repo.id,
                    }),
                    signExisting,
                );
                if (!signed) {
                    unsigned += 1;
                }
            },
            labels,
        );
        const result = unsigned ? { ...setup, unsigned } : setup;

        this.logger.log({
            message: 'GitLab webhook setup finished',
            context: GitlabService.name,
            metadata: {
                organizationAndTeamData,
                configured: result.configured.length,
                failed: Object.keys(result.failed).length,
                notAttempted: result.notAttempted.length,
            },
        });

        return result;
    }

    /**
     * Persist a webhook-failure set only while the selection this run
     * reconciled is still the persisted one: overlapping reconciliations are
     * real (two tabs, or a save followed by another selection change) and the
     * caller fires this method unawaited, so the run that started first can
     * finish last and replace a newer record wholesale.
     *
     * The guard read must never COST the record. It wraps any failure in a
     * BadRequestException, and letting that rejection propagate would discard
     * the per-project reasons #1983 exists to surface, on a read whose only job
     * is to protect a wholesale replacement — a failed read therefore logs and
     * records anyway.
     */
    private async recordWebhookCreationFailuresGuarded(
        organizationAndTeamData: OrganizationAndTeamData,
        selection: Repositories[],
        failures: Record<string, { reason: string; at: string }>,
        startedAt: string,
    ): Promise<void> {
        let currentRepositories: Repositories[];

        try {
            currentRepositories = <Repositories[]>(
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                )
            );
        } catch (error) {
            this.logger.error({
                message:
                    'Could not re-read the repository selection before recording webhook creation failures; recording anyway',
                context: GitlabService.name,
                serviceName: 'GitlabService createMergeRequestWebhook',
                error: error,
                metadata: { organizationAndTeamData },
            });

            await this.recordWebhookCreationFailures(
                organizationAndTeamData,
                failures,
                startedAt,
            );
            return;
        }

        if (this.sameSelection(selection, currentRepositories)) {
            await this.recordWebhookCreationFailures(
                organizationAndTeamData,
                failures,
                startedAt,
            );
            return;
        }

        this.logger.log({
            message:
                'Skipping the webhook failure record: the repository selection changed while this run was creating webhooks',
            context: GitlabService.name,
            serviceName: 'GitlabService createMergeRequestWebhook',
            metadata: { organizationAndTeamData },
        });
    }

    /** The write queue is per organization AND team: two teams of one
     * organization reconcile different selections. */

    private describeWebhookCreationFailure(error: any): string {
        const status =
            error?.response?.status ??
            error?.statusCode ??
            error?.response?.statusCode ??
            error?.cause?.response?.status;

        const detail =
            error?.response?.statusText ??
            error?.cause?.response?.statusText ??
            error?.message;

        const head = status
            ? `GitLab refused the webhook (HTTP ${status})`
            : 'GitLab refused the webhook';

        const suffix = detail ? `: ${detail}` : '';

        return status === 403
            ? `${head}${suffix}. Creating a project webhook needs the Maintainer or Owner role on the project.`
            : `${head}${suffix}.`;
    }

    /**
     * One failure entry per selected repository, for a failure that hits all of
     * them (auth resolution or API setup).
     */
    private failuresForSelection(
        repositories: Repositories[],
        error: unknown,
    ): Record<string, { reason: string; at: string }> {
        const reason = this.describeWebhookCreationFailure(error);
        const at = new Date().toISOString();
        const failures: Record<string, { reason: string; at: string }> = {};
        for (const repo of repositories) {
            failures[String(repo.id)] = { reason, at };
        }
        return failures;
    }

    /**
     * Whether two persisted REPOSITORIES values name the same projects. Order is
     * not meaningful in the config, and a null or absent value is the empty
     * selection rather than a wildcard.
     */
    private sameSelection(
        left: Repositories[] | null | undefined,
        right: Repositories[] | null | undefined,
    ): boolean {
        const ids = (value: Repositories[] | null | undefined): string[] =>
            (Array.isArray(value) ? value : [])
                .map((repo) => String(repo?.id))
                .sort();
        const leftIds = ids(left);
        const rightIds = ids(right);
        return (
            leftIds.length === rightIds.length &&
            leftIds.every((id, index) => id === rightIds[index])
        );
    }

    private async recordWebhookCreationFailures(
        organizationAndTeamData: OrganizationAndTeamData,
        failures: Record<string, { reason: string; at: string }>,
        startedAt: string,
    ): Promise<void> {
        try {
            const integration = await this.integrationService.findOne({
                organization: {
                    uuid: organizationAndTeamData.organizationId,
                },
                team: { uuid: organizationAndTeamData.teamId },
                ...connectionScope(organizationAndTeamData),
                platform: PlatformType.GITLAB,
            });

            if (!integration) {
                return;
            }

            // A run that began observing BEFORE the stored record was written
            // must not overwrite it: the caller fires createMergeRequestWebhook
            // without awaiting it, so a save that started earlier can finish
            // later and would otherwise resurrect a failure a newer save just
            // cleared, or erase the one the newer save surfaced (#2003 review).
            // The record carries when it was written, so the stale run is a
            // no-op instead of a blind wholesale replace.
            const stored =
                await this.integrationConfigService.findIntegrationConfigFormatted<{
                    startedAt?: string;
                    recordedAt?: string;
                    failures?: Record<string, { reason: string; at: string }>;
                }>(
                    IntegrationConfigKey.WEBHOOK_CREATION_FAILURES,
                    organizationAndTeamData,
                );

            // Compare observation STARTS, not write times (#2003 review): an
            // older run that finishes while a newer one is still reconciling
            // used to find a later `recordedAt` and step aside, leaving the
            // older observation in place. With the record carrying when its
            // observation began, the stale run is the one whose start is
            // earlier, whatever the finishing order.
            if (stored?.startedAt && stored.startedAt > startedAt) {
                this.logger.log({
                    message:
                        'Skipping the webhook failure record: a newer reconciliation already wrote it',
                    context: GitlabService.name,
                    serviceName: 'GitlabService recordWebhookCreationFailures',
                    metadata: {
                        organizationId: organizationAndTeamData?.organizationId,
                        teamId: organizationAndTeamData?.teamId,
                    },
                });
                return;
            }

            // Replaced wholesale on every save: the loop above visits every
            // selected project, so a project missing from `failures` has no
            // creation failure left to report. `startedAt` is what lets a
            // later-finishing, older-observing run recognise itself as stale;
            // `recordedAt` stays as the moment the record was written.
            await this.integrationConfigService.createOrUpdateConfig(
                IntegrationConfigKey.WEBHOOK_CREATION_FAILURES,
                {
                    startedAt,
                    recordedAt: new Date().toISOString(),
                    failures,
                },
                integration.uuid,
                organizationAndTeamData,
            );
        } catch (error) {
            this.logger.error({
                message: 'Error recording webhook creation failures:',
                context: GitlabService.name,
                serviceName: 'GitlabService recordWebhookCreationFailures',
                error: error,
                metadata: {
                    organizationAndTeamData,
                },
            });
        }
    }

    /**
     * Leaves one Kodus hook on the project: GitLab delivers every event once
     * per hook. Passes running at once can each add a hook, so every pass
     * keeps the same survivor and removes the rest; concurrent passes, on any
     * instance, agree on it. This also clears older duplicates.
     *
     * Among duplicates, the survivor is the oldest hook GitLab still calls
     * (not disabled after failures), preferring one with note and merge
     * request events, so a disabled copy or one created by hand without those
     * events is never kept over a working one; if the survivor lacks those
     * events they are turned on. A single hook is left as it is.
     */
    private async ensureSingleKodusHook(
        gitlabAPI: any,
        projectId: string | number,
        webhookUrl: string,
        organizationAndTeamData: OrganizationAndTeamData,
        token?: string,
        signExisting = webhookSecretUpgradePolicy.enabled,
    ): Promise<boolean> {
        const listKodusHooks = async () =>
            ((await gitlabAPI.ProjectHooks.all(projectId)) ?? []).filter(
                (hook) => hook?.url === webhookUrl,
            );

        // GitLab never returns a hook's token, so a hook that may predate it
        // is edited to set it rather than compared first, and only by the
        // secret upgrade or for an integration already signed: otherwise an
        // existing hook is left as it was. A failure here must reach the
        // caller: the integration is only marked as signed when every
        // project's hook took the token.
        const upgrade = !!token && signExisting;
        const setToken = (hook) =>
            gitlabAPI.ProjectHooks.edit(projectId, hook.id, webhookUrl, {
                noteEvents: true,
                mergeRequestsEvents: true,
                token,
            });

        let hooks = await listKodusHooks();
        let created = false;

        if (hooks.length === 0) {
            await gitlabAPI.ProjectHooks.add(projectId, webhookUrl, {
                mergeRequestsEvents: true,
                enableSslVerification: true,
                noteEvents: true,
                issuesEvents: true,
                ...(token ? { token } : {}),
            });
            created = true;
            // Another pass may have added its own hook in the meantime.
            hooks = await listKodusHooks();
        }

        if (hooks.length <= 1) {
            if (upgrade && hooks.length === 1 && !created) {
                await setToken(hooks[0]);
            }
            return !!token && hooks.length === 1 && (created || upgrade);
        }

        // The hook this pass just added carries the token, and the one kept
        // may be another, so the kept one gets it too.
        const signKept = !!token && (created || upgrade);

        const isExecutable = (hook) =>
            (hook?.alert_status ?? 'executable') === 'executable';
        const hasEvents = (hook) =>
            hook?.note_events !== false &&
            hook?.merge_requests_events !== false;

        // Executable first: GitLab never calls a disabled hook, while missing
        // events on an executable one are fixed by the edit below.
        const [kept, ...duplicates] = hooks.sort(
            (a, b) =>
                Number(isExecutable(b)) - Number(isExecutable(a)) ||
                Number(hasEvents(b)) - Number(hasEvents(a)) ||
                Number(a.id) - Number(b.id),
        );

        // When signing, `setToken` turns the events on too, after the cleanup.
        if (!signKept && !hasEvents(kept)) {
            try {
                await gitlabAPI.ProjectHooks.edit(
                    projectId,
                    kept.id,
                    webhookUrl,
                    {
                        noteEvents: true,
                        mergeRequestsEvents: true,
                    },
                );
            } catch (error) {
                this.logger.warn({
                    message: `Could not enable events on Kodus webhook ${kept.id} in GitLab project ${projectId}`,
                    context: GitlabService.name,
                    error,
                    metadata: { organizationAndTeamData, projectId },
                });
            }
        }

        // Best effort: a failed removal must not stop the pass from setting
        // up the hooks of the repositories that come after this one.
        const removedHookIds = [];
        for (const hook of duplicates) {
            try {
                await gitlabAPI.ProjectHooks.remove(projectId, hook.id);
                removedHookIds.push(hook.id);
            } catch (error) {
                // 404: a concurrent pass removed it first.
                if (!this.isGitlabNotFoundError(error)) {
                    this.logger.warn({
                        message: `Could not remove duplicate Kodus webhook ${hook.id} from GitLab project ${projectId}`,
                        context: GitlabService.name,
                        error,
                        metadata: { organizationAndTeamData, projectId },
                    });
                }
            }
        }

        if (removedHookIds.length > 0) {
            this.logger.warn({
                message: `Removed ${removedHookIds.length} duplicate Kodus webhook(s) from GitLab project ${projectId}`,
                context: GitlabService.name,
                metadata: {
                    organizationAndTeamData,
                    projectId,
                    keptHookId: kept.id,
                    removedHookIds,
                },
            });
        }

        // Last, so a failure here still leaves the duplicates removed.
        if (signKept) {
            await setToken(kept);
        }
        return signKept;
    }

    async getPullRequestReviewComment(params: any): Promise<any | null> {
        const { organizationAndTeamData, filters } = params;

        try {
            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const comments = await gitlabAPI.MergeRequestDiscussions.all(
                filters.repository.id,
                filters.pullRequestNumber,
                { perPage: GITLAB_MAX_PER_PAGE },
            );

            const originalCommit = comments?.find(
                (comment) => comment.id === filters.discussionId,
            )?.notes[0];

            if (
                filters?.discussionId === undefined ||
                filters.discussionId === ''
            ) {
                return comments;
            } else {
                return comments
                    ?.filter((comment) => comment.id === filters.discussionId)
                    .flatMap((comment) =>
                        comment.notes.map((note) => ({
                            id: note.id,
                            body: note.body,
                            createdAt: note.created_at,
                            discussionId: filters.discussionId ?? comment.id,
                            originalCommit: {
                                body: originalCommit.body,
                                id: originalCommit.id,
                            },
                            author: {
                                id: note.author.id,
                                username: note.author.username,
                                name: note.author.name,
                            },
                        })),
                    )
                    .sort(
                        (a, b) =>
                            new Date(b.createdAt).getTime() -
                            new Date(a.createdAt).getTime(),
                    );
            }
        } catch (error) {
            this.logger.error({
                message: 'Error fetching pull request comments:',
                context: GitlabService.name,
                serviceName: 'GitlabService getPullRequestReviewComment',
                error: error,
                metadata: {
                    ...params,
                },
            });

            // Listing discussions is one call per PR, so a rate limit here is
            // just as much a "back off" signal as one on the award emojis.
            // Rethrowing it raw would leave the caller's breaker blind to it
            // and it would count as an ordinary per-PR failure.
            if (isGitlabRateLimitError(error)) {
                throw toGitlabRateLimitError(error, organizationAndTeamData);
            }

            throw error;
        }
    }

    async getDefaultBranch(params: any): Promise<string> {
        const { organizationAndTeamData, repository } = params;

        const gitlabAuthDetail = await this.getAuthDetails(
            organizationAndTeamData,
        );

        const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

        const project = await gitlabAPI.Projects.show(repository.id);

        return project?.default_branch;
    }

    async updateDescriptionInPullRequest(params: any): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository, prNumber, summary } =
                params;

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            await gitlabAPI.MergeRequests.edit(repository.id, prNumber, {
                // Truncate at the adapter boundary so the per-platform limit
                // is enforced consistently — see fit-pr-description.ts.
                description: fitPRDescription(summary, PlatformType.GITLAB),
            });
        } catch (error) {
            this.logger.error({
                message: 'Error update description in pull request:',
                context: GitlabService.name,
                serviceName: 'GitlabService updateDescriptionInPullRequest',
                error: error,
                metadata: {
                    ...params,
                },
            });
            throw error;
        }
    }

    async createResponseToComment(params: any): Promise<any | null> {
        const {
            organizationAndTeamData,
            repository,
            prNumber,
            body,
            discussionId,
        } = params;

        const gitlabAuthDetail = await this.getAuthDetails(
            organizationAndTeamData,
        );

        const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

        try {
            const response = await gitlabAPI.MergeRequestDiscussions.addNote(
                repository.id,
                prNumber,
                discussionId,
                body,
            );

            return response;
        } catch (error) {
            console.error('Error creating response to comment:', error);
            return null;
        }
    }

    async countReactions(params: any) {
        const { comments, pr, organizationAndTeamData } = params;
        const summaryIds = new Set(params.summaryIds);

        const gitlabAuthDetail = await this.getAuthDetails(
            organizationAndTeamData,
        );
        const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

        const limit = pLimit(AWARD_EMOJI_CONCURRENCY);
        let rateLimited = false;

        const commentsWithReactions = await Promise.all(
            comments
                .filter((comment) => comment.notes?.length > 0)
                .map((comment) =>
                    limit(async () => {
                        // Whatever is still queued when the first rate-limit
                        // lands would hit the same exhausted bucket, so it
                        // drains without issuing a request.
                        if (rateLimited || params.signal?.aborted) {
                            return comment;
                        }

                        try {
                            const awards =
                                await gitlabAPI.MergeRequestNoteAwardEmojis.all(
                                    comment.notes[0].project_id,
                                    comment.notes[0].noteable_iid,
                                    comment.notes[0].id,
                                );

                            const thumbsUp = awards.filter((a) =>
                                a.name.startsWith('thumbsup'),
                            ).length;
                            const thumbsDown = awards.filter((a) =>
                                a.name.startsWith('thumbsdown'),
                            ).length;

                            return {
                                ...comment,
                                notes: [
                                    {
                                        ...comment.notes[0],
                                        reactions: {
                                            thumbsUp: thumbsUp,
                                            thumbsDown: thumbsDown,
                                        },
                                    },
                                ],
                            };
                        } catch (error) {
                            // A rate limit is about the instance, not this
                            // note — swallowing it here is what let the cron
                            // keep hammering a GitLab that was already
                            // refusing requests. Everything else stays
                            // isolated to its own comment, as before.
                            if (isGitlabRateLimitError(error)) {
                                rateLimited = true;

                                // The use case only knows the PR. The note and
                                // project below are the last identifiers before
                                // the error is translated and loses them.
                                this.logger.warn({
                                    message:
                                        'GitLab refused the award emoji request rate',
                                    context: GitlabService.name,
                                    error,
                                    metadata: {
                                        organizationId:
                                            organizationAndTeamData?.organizationId,
                                        teamId: organizationAndTeamData?.teamId,
                                        projectId: comment.notes[0]?.project_id,
                                        noteId: comment.notes[0]?.id,
                                        prNumber: pr?.pull_number,
                                    },
                                });

                                throw toGitlabRateLimitError(
                                    error,
                                    organizationAndTeamData,
                                );
                            }

                            this.logger.warn({
                                message:
                                    'Failed to fetch award emojis for note',
                                context: GitlabService.name,
                                error,
                                metadata: {
                                    organizationId:
                                        organizationAndTeamData?.organizationId,
                                    noteId: comment.notes[0]?.id,
                                    prNumber: pr?.pull_number,
                                },
                            });
                            return comment;
                        }
                    }),
                ),
        );

        return commentsWithReactions
            .filter((comment) => {
                const reactions = comment.notes[0].reactions || {
                    thumbsUp: 0,
                    thumbsDown: 0,
                };
                return (
                    reactions.thumbsUp > 0 ||
                    reactions.thumbsDown > 0 ||
                    (comment.notes[0].reactions &&
                        (summaryIds.has(comment.id) ||
                            summaryIds.has(comment.notes[0].id)))
                );
            })
            .map((comment) => ({
                reactions: comment.notes[0].reactions || {
                    thumbsUp: 0,
                    thumbsDown: 0,
                },
                comment: {
                    id: comment.notes[0].id,
                    body: comment.notes[0].body,
                    pull_request_review_id: comment.id,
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
    }

    async addReactionToPR(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id?: string; name?: string };
        prNumber: number;
        reaction: Reaction;
    }): Promise<void> {
        try {
            if (!params.repository.id) {
                this.logger.warn({
                    message: 'Repository ID is required for GitLab reactions',
                    context: GitlabService.name,
                    metadata: params,
                });
                return;
            }

            const gitlabAuthDetail = await this.getAuthDetails(
                params.organizationAndTeamData,
            );
            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            await gitlabAPI.MergeRequestAwardEmojis.award(
                params.repository.id,
                params.prNumber,
                params.reaction,
            );

            this.logger.log({
                message: `Added reaction ${params.reaction} to MR#${params.prNumber}`,
                context: GitlabService.name,
            });
        } catch (error) {
            this.logger.error({
                message: `Error adding reaction to MR#${params.prNumber}`,
                context: GitlabService.name,
                error: error,
                metadata: params,
            });
        }
    }

    async addReactionToComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id?: string; name?: string };
        prNumber: number;
        commentId: number;
        reaction: Reaction;
    }): Promise<void> {
        try {
            if (!params.repository.id) {
                this.logger.warn({
                    message: 'Repository ID is required for GitLab reactions',
                    context: GitlabService.name,
                    metadata: params,
                });
                return;
            }

            const gitlabAuthDetail = await this.getAuthDetails(
                params.organizationAndTeamData,
            );
            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            await gitlabAPI.MergeRequestNoteAwardEmojis.award(
                params.repository.id,
                params.prNumber,
                params.commentId,
                params.reaction,
            );

            this.logger.log({
                message: `Added reaction ${params.reaction} to note ${params.commentId} on MR#${params.prNumber}`,
                context: GitlabService.name,
            });
        } catch (error) {
            this.logger.error({
                message: `Error adding reaction to note ${params.commentId}`,
                context: GitlabService.name,
                error: error,
                metadata: params,
            });
        }
    }

    async removeReactionsFromPR(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id?: string; name?: string };
        prNumber: number;
        reactions: Reaction[];
    }): Promise<void> {
        try {
            if (!params.repository.id) {
                this.logger.warn({
                    message: 'Repository ID is required for GitLab reactions',
                    context: GitlabService.name,
                    metadata: params,
                });
                return;
            }

            const gitlabAuthDetail = await this.getAuthDetails(
                params.organizationAndTeamData,
            );
            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const awards = await gitlabAPI.MergeRequestAwardEmojis.all(
                params.repository.id,
                params.prNumber,
            );

            const awardsToRemove = awards.filter((award: any) =>
                params.reactions.includes(award.name),
            );

            await Promise.all(
                awardsToRemove.map((award) =>
                    gitlabAPI.MergeRequestAwardEmojis.remove(
                        params.repository.id,
                        params.prNumber,
                        award.id,
                    ),
                ),
            );

            this.logger.log({
                message: `Removed reactions from MR#${params.prNumber}`,
                context: GitlabService.name,
                metadata: { awardsRemoved: awardsToRemove.length },
            });
        } catch (error) {
            this.logger.error({
                message: `Error removing reactions from MR#${params.prNumber}`,
                context: GitlabService.name,
                error: error,
                metadata: params,
            });
        }
    }

    async removeReactionsFromComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id?: string; name?: string };
        prNumber: number;
        commentId: number;
        reactions: Reaction[];
    }): Promise<void> {
        try {
            if (!params.repository.id) {
                this.logger.warn({
                    message: 'Repository ID is required for GitLab reactions',
                    context: GitlabService.name,
                    metadata: params,
                });
                return;
            }

            const gitlabAuthDetail = await this.getAuthDetails(
                params.organizationAndTeamData,
            );
            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const awards = await gitlabAPI.MergeRequestNoteAwardEmojis.all(
                params.repository.id,
                params.prNumber,
                params.commentId,
            );

            const awardsToRemove = awards.filter((award: any) =>
                params.reactions.includes(award.name),
            );

            await Promise.all(
                awardsToRemove.map((award) =>
                    gitlabAPI.MergeRequestNoteAwardEmojis.remove(
                        params.repository.id,
                        params.prNumber,
                        params.commentId,
                        award.id,
                    ),
                ),
            );

            this.logger.log({
                message: `Removed reactions from note ${params.commentId} on MR#${params.prNumber}`,
                context: GitlabService.name,
                metadata: { awardsRemoved: awardsToRemove.length },
            });
        } catch (error) {
            this.logger.error({
                message: `Error removing reactions from note ${params.commentId}`,
                context: GitlabService.name,
                error: error,
                metadata: params,
            });
        }
    }

    async getLanguageRepository(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
    }): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository } = params;

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const languages = await gitlabAPI.Projects.showLanguages(
                repository.id,
            );

            // If there is no data or if it's empty, return null
            if (!languages || !Object.keys(languages).length) {
                return null;
            }

            // Converting to an array of [language, percentage]
            // and finding the one with the highest percentage
            let [maxLang, maxValue] = Object.entries(languages)[0];
            for (const [lang, value] of Object.entries(languages)) {
                if (value > maxValue) {
                    maxValue = value;
                    maxLang = lang;
                }
            }

            return maxLang;
        } catch (error) {
            console.error('Error fetching languages:', error);
            return null;
        }
    }

    async mergePullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
    }) {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            await gitlabAPI.MergeRequests.merge(repository.id, prNumber);

            this.logger.log({
                message: `Merged pull request #${prNumber}`,
                context: GitlabService.name,
                serviceName: 'GitlabService mergePullRequest',
                metadata: params,
            });
        } catch (error) {
            this.logger.error({
                message: `Error to merge pull request #${params.prNumber}`,
                context: GitlabService.name,
                serviceName: 'GitlabService mergePullRequest',
                error: error,
                metadata: params,
            });
            return null;
        }
    }

    /**
     * The current `path_with_namespace` for a project, looked up by its numeric
     * id.
     *
     * `repository.fullName` is whatever was persisted when the repository was
     * first selected, and it is not reliably the URL slug: it can hold the
     * display form (`My Group/My Project` rather than `my-group/my-project`)
     * and it goes stale when a project is renamed or moved between groups, which
     * also drops any subgroup added along the way (`group/project` where the
     * project now lives at `parent/group/project`). Cloning such a URL fails
     * with a 302 to `/users/sign_in` — git reports it as
     * `unable to update url base from redirection`, which reads like an auth
     * problem but is really a path that GitLab won't resolve.
     *
     * The numeric id survives renames and moves, which is why every REST call in
     * this service keeps working while only the clone breaks. Falls back to the
     * stored `fullName` so a lookup failure is no worse than the old behaviour.
     *
     * Callers without a real project id are expected to skip this entirely —
     * see `hasResolvableProjectId`.
     *
     * The result is cached for 30 minutes per
     * `(organizationId, repository.id)`: every clone otherwise pays this
     * round-trip on its critical path, including repeated clones of the same
     * repository across reviews. The slug only changes on a rename or group
     * move, so a short TTL is enough to pick that up without keeping the
     * common case on the network. A failed lookup is not cached — that falls
     * back to `fullName` for this call only, and retries the API next time.
     */
    private async resolveProjectPathWithNamespace(
        gitlabAuthDetail: GitlabAuthDetail,
        repository: Pick<Repository, 'id' | 'fullName'>,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<string> {
        // The GitLab integration (and therefore the numeric project id) is
        // resolved per team, not per organization — two teams in the same
        // org can point to different GitLab instances and share a numeric
        // project id, so the key must include teamId and the instance host
        // or one team can serve another's cached path_with_namespace.
        // Normalized through the same getGitlabWebBaseUrl used to build the
        // clone URL and the API client host, so equivalent raw values
        // (`gitlab.example.com`, `https://gitlab.example.com/`, ...) share
        // one cache entry instead of missing on every representation.
        const normalizedHost = this.getGitlabWebBaseUrl(gitlabAuthDetail?.host);
        const cacheKey = `gitlab-project-path-${organizationAndTeamData?.organizationId}-${organizationAndTeamData?.teamId}-${normalizedHost}-${repository?.id}`;

        try {
            const cachedPath =
                await this.cacheService.getFromCache<string>(cacheKey);
            if (cachedPath) {
                return cachedPath;
            }
        } catch (cacheError) {
            this.logger.warn({
                message:
                    'Error reading project path from cache, continuing with API call',
                context: GitlabService.name,
                serviceName: 'GitlabService resolveProjectPathWithNamespace',
                error: cacheError,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: repository?.id,
                },
            });
        }

        try {
            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);
            const project = await gitlabAPI.Projects.show(repository.id);

            if (project?.path_with_namespace) {
                const path = project.path_with_namespace as string;

                try {
                    await this.cacheService.addToCache(
                        cacheKey,
                        path,
                        1800000, // 30 minutos
                    );
                } catch (cacheError) {
                    this.logger.warn({
                        message: 'Error caching project path',
                        context: GitlabService.name,
                        serviceName:
                            'GitlabService resolveProjectPathWithNamespace',
                        error: cacheError,
                        metadata: {
                            organizationAndTeamData,
                            repositoryId: repository?.id,
                        },
                    });
                }

                return path;
            }

            this.logger.warn({
                message: `Project ${repository?.id} returned no path_with_namespace; falling back to the stored fullName`,
                context: GitlabService.name,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: repository?.id,
                    fullName: repository?.fullName,
                },
            });
        } catch (error) {
            this.logger.warn({
                message: `Could not resolve path_with_namespace for project ${repository?.id}; falling back to the stored fullName`,
                context: GitlabService.name,
                error,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: repository?.id,
                    fullName: repository?.fullName,
                },
            });
        }

        return repository?.fullName || '';
    }

    /**
     * Whether `repository.id` is a real GitLab project id worth a lookup.
     *
     * CLI mode has no project id to give — it builds its params straight from
     * the local git remote and passes the placeholder `'0'` with a `fullName`
     * parsed from that remote, which is already the authoritative slug. Note
     * `'0'` is a truthy string, so a plain truthiness check does not catch it
     * and every CLI clone would spend a guaranteed-failing round-trip.
     */
    private hasResolvableProjectId(id?: string | number): boolean {
        const normalized = String(id ?? '').trim();

        return normalized !== '' && normalized !== '0';
    }

    async getCloneParams(params: {
        repository: Pick<
            Repository,
            'id' | 'defaultBranch' | 'fullName' | 'name'
        >;
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<GitCloneParams> {
        try {
            const gitlabAuthDetail = await this.getAuthDetails(
                params.organizationAndTeamData,
            );

            // getAuthDetails spreads the lookup and defaults authMode, so it is
            // always truthy — a plain `!gitlabAuthDetail` check never fires for
            // an organization with no GitLab integration. Assert on the auth
            // material instead: without it we would fall back to the
            // gitlab.com base URL and hand back a tokenless clone URL for a
            // host the caller never asked for (same failure as #1541).
            if (!gitlabAuthDetail?.accessToken) {
                throw new Error('GitLab authentication details not found');
            }

            // Resolve the slug from the numeric project id instead of trusting
            // the stored `fullName`. See resolveProjectPathWithNamespace. With
            // no real id (CLI mode) `fullName` came straight from the local
            // remote and is already authoritative, so skip the round-trip.
            const projectPath = this.hasResolvableProjectId(
                params.repository?.id,
            )
                ? await this.resolveProjectPathWithNamespace(
                      gitlabAuthDetail,
                      params.repository,
                      params.organizationAndTeamData,
                  )
                : params.repository?.fullName || '';

            const encodedPath = projectPath
                .split('/')
                .map(encodeURIComponent)
                .join('/');
            const fullGitlabUrl = `${this.getGitlabWebBaseUrl(gitlabAuthDetail.host)}/${encodedPath}`;

            return {
                organizationId: params.organizationAndTeamData.organizationId,
                repositoryId: params.repository?.id,
                repositoryName: params.repository?.name,
                url: fullGitlabUrl,
                provider: PlatformType.GITLAB,
                branch: params.repository?.defaultBranch,
                auth: {
                    type: gitlabAuthDetail.authMode,
                    token:
                        gitlabAuthDetail.authMode === AuthMode.OAUTH
                            ? gitlabAuthDetail.accessToken
                            : decrypt(gitlabAuthDetail.accessToken),
                },
            };
        } catch (error) {
            this.logger.error({
                message: `Failed to clone repository ${params?.repository?.fullName} from Gitlab`,
                context: GitlabService.name,
                serviceName: 'GitlabService cloneRepository',
                error: error,
                metadata: {
                    ...params,
                },
            });
            return null;
        }
    }

    async getReviewStatusByPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<PullRequestReviewState | null> {
        const { organizationAndTeamData, repository, prNumber } = params;
        try {
            if (
                !organizationAndTeamData ||
                !repository ||
                !repository.id ||
                !repository.name ||
                !prNumber
            ) {
                this.logger.warn({
                    message:
                        'Missing required parameters to get review status by pull request',
                    context: GitlabService.name,
                    serviceName: 'GitlabService getReviewStatusByPullRequest',
                    metadata: {
                        repository: params.repository,
                        prNumber: params.prNumber,
                    },
                });
                return null;
            }

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const [approvalSettings, currentUser] = await Promise.all([
                gitlabAPI.MergeRequestApprovals.showConfiguration(
                    repository.id,
                    { mergerequestIId: prNumber },
                ),
                gitlabAPI.Users.showCurrentUser(),
            ]);

            const approvedByUsers = approvalSettings?.approved_by ?? [];

            const isApprovedByCurrentUser = approvedByUsers.some(
                (approval) => approval?.user?.id === currentUser.id,
            );

            return isApprovedByCurrentUser
                ? PullRequestReviewState.APPROVED
                : PullRequestReviewState.NONE;
        } catch (error) {
            this.logger.error({
                message: `Error fetching review status for MR #${params.prNumber}`,
                context: GitlabService.name,
                serviceName: 'GitlabService getReviewStatusByPullRequest',
                error: error,
                metadata: {
                    repository: params.repository,
                    prNumber: params.prNumber,
                },
            });
            return null;
        }
    }

    /** Whether GitLab reset Kody's approval on a push (#3101). */
    async getOwnApprovalState(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<OwnApprovalState | null> {
        const { organizationAndTeamData, repository, prNumber } = params;
        if (!repository?.id || !prNumber) return null;
        try {
            const gitlabAPI = this.instanceGitlabApi(
                await this.getAuthDetails(organizationAndTeamData),
            );
            const [approvalSettings, currentUser] = await Promise.all([
                gitlabAPI.MergeRequestApprovals.showConfiguration(
                    repository.id,
                    { mergerequestIId: prNumber },
                ),
                gitlabAPI.Users.showCurrentUser(),
            ]);
            // No list is no evidence either way: the state stays unknown.
            if (
                !Array.isArray(approvalSettings?.approved_by) ||
                currentUser?.id === undefined
            )
                return null;
            const approvedByKody = approvalSettings.approved_by.some(
                (approval) => approval?.user?.id === currentUser.id,
            );
            if (approvedByKody) return 'approved';
            const notes = await gitlabAPI.MergeRequestNotes.all(
                repository.id,
                prNumber,
                { sort: 'asc', orderBy: 'created_at' },
            );
            return gitlabOwnApprovalState({
                approvedByKody,
                kody: { id: currentUser.id, username: currentUser.username },
                notes,
            });
        } catch (error) {
            this.logger.warn({
                message: `Could not read Kody's approval history on MR!${prNumber}`,
                context: GitlabService.name,
                error,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: repository.id,
                    prNumber,
                },
            });
            return null;
        }
    }

    async checkIfPullRequestShouldBeApproved(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        prNumber: number;
        repository: { id: string; name: string };
    }): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;

            const reviewStatus = await this.getReviewStatusByPullRequest({
                organizationAndTeamData,
                repository,
                prNumber,
            });

            if (reviewStatus === PullRequestReviewState.APPROVED) {
                return null;
            }

            await this.approvePullRequest({
                organizationAndTeamData,
                prNumber,
                repository,
            });

            this.logger.log({
                message: `Approved pull request #${prNumber}`,
                context: GitlabService.name,
                serviceName: 'GitlabService approvePullRequest',
                metadata: params,
            });
        } catch (error) {
            this.logger.error({
                message: `Error to approve pull request #${params.prNumber}`,
                context: GitlabService.name,
                serviceName: 'GitlabService checkIfPullRequestShouldBeApproved',
                error: error,
                metadata: params,
            });
            return null;
        }
    }

    /**
     * Removes the token user's approval when a later review holds it, so an
     * MR Kody approved does not stay approved under an "approval held" note.
     * Returns how many approvals were removed (0 or 1).
     */
    async dismissOwnPullRequestApprovals(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        reason: string;
    }): Promise<number> {
        const { organizationAndTeamData, repository, prNumber } = params;
        if (!repository?.id || !prNumber) {
            throw new Error(
                'Repository and MR number are required to dismiss approval',
            );
        }
        const gitlabAPI = this.instanceGitlabApi(
            await this.getAuthDetails(organizationAndTeamData),
        );
        const [approvalSettings, currentUser] = await Promise.all([
            gitlabAPI.MergeRequestApprovals.showConfiguration(repository.id, {
                mergerequestIId: prNumber,
            }),
            gitlabAPI.Users.showCurrentUser(),
        ]);
        const approvedByKody = (approvalSettings?.approved_by ?? []).some(
            (approval) => approval?.user?.id === currentUser.id,
        );
        if (!approvedByKody) return 0;
        await gitlabAPI.MergeRequestApprovals.unapprove(
            repository.id,
            prNumber,
        );
        return 1;
    }

    async approvePullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
        headSha?: string;
    }) {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            await gitlabAPI.MergeRequestApprovals.approve(
                repository.id,
                prNumber,
                ...(params.headSha ? [{ sha: params.headSha }] : []),
            );

            this.logger.log({
                message: `Approved pull request #${prNumber}`,
                context: GitlabService.name,
                serviceName: 'GitlabService approvePullRequest',
                metadata: params,
            });
        } catch (error) {
            // if we already approved this will throw an error 401 unauthorized
            this.logger.error({
                message: `Error to approve pull request #${params.prNumber}`,
                context: GitlabService.name,
                serviceName: 'GitlabService approvePullRequest',
                error: error,
                metadata: params,
            });
            if (params.headSha) throw error;
            return null;
        }
    }

    async requestChangesPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        prNumber: number;
        repository: { id: string; name: string };
        criticalComments: CommentResult[];
    }) {
        try {
            const {
                organizationAndTeamData,
                prNumber,
                repository,
                criticalComments,
            } = params;

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            // Unapprove MR if previously approved
            // On GitLab CE this may fail with 403 (Premium-only feature)
            try {
                await gitlabAPI.MergeRequestApprovals.unapprove(
                    repository.id,
                    prNumber,
                );
            } catch (unapproveError) {
                this.logger.warn({
                    message: `Could not unapprove MR #${prNumber} (may require GitLab Premium)`,
                    context: GitlabService.name,
                    serviceName: 'GitlabService requestChangesPullRequest',
                    error: unapproveError,
                    metadata: params,
                });
            }

            const listOfCriticalIssues =
                this.getListOfCriticalIssues(criticalComments);

            const requestChangeBodyTitle =
                '# Found critical issues please review the requested changes';

            const formattedBody = withChangeRequestExitNote(
                `${requestChangeBodyTitle}\n\n${listOfCriticalIssues}`,
            );

            const discussion = await gitlabAPI.MergeRequestDiscussions.create(
                repository.id,
                prNumber,
                formattedBody,
            );

            this.logger.log({
                message: `Requested changes on MR #${prNumber} with ${criticalComments.length} critical issues`,
                context: GitlabService.name,
                serviceName: 'GitlabService requestChangesPullRequest',
                metadata: params,
            });

            // On GitLab this discussion IS the request: it stays unresolved,
            // and blocks the merge where every thread must be resolved, until
            // it is resolved by id.
            return discussion?.id
                ? { summaryCommentId: String(discussion.id) }
                : undefined;
        } catch (error) {
            this.logger.error({
                message: `Error requesting changes on MR #${params.prNumber}`,
                context: GitlabService.name,
                serviceName: 'GitlabService requestChangesPullRequest',
                error: error,
                metadata: params,
            });
            throw error;
        }
    }

    private getListOfCriticalIssues(criticalComments: CommentResult[]): string {
        return criticalComments
            .map((comment) => {
                const summary =
                    comment.comment?.suggestion?.oneSentenceSummary ?? '';
                return `- ${summary}`;
            })
            .join('\n');
    }

    async getAllCommentsInPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
        failOnError?: boolean;
    }) {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const discussions = await gitlabAPI.MergeRequestDiscussions.all(
                repository.id,
                prNumber,
                { perPage: GITLAB_MAX_PER_PAGE },
            );

            return discussions.flatMap((discussion) =>
                discussion.notes.map((note) => ({
                    ...note,
                    threadId: discussion.id,
                })),
            );
        } catch (error) {
            this.logger.error({
                message: 'Error to get all comments in pull request',
                context: GitlabService.name,
                serviceName: 'GitlabService getAllCommentsInPullRequest',
                error: error.message,
                metadata: params,
            });
            if (params.failOnError) throw error;
            return [];
        }
    }

    private async getUserByEmailOrNameWithRetry(
        params: {
            organizationAndTeamData: OrganizationAndTeamData;
            email?: string;
            userName: string;
        },
        maxRetries: number = 3,
        timeout: number = 5000,
    ): Promise<any | null> {
        const { userName, email } = params;

        // Scoped by organization and connection: each resolves against its
        // own GitLab (and credentials), so a user found for one must never
        // answer another.
        // The entry wraps the result so "not found" is cacheable too.
        const cacheKey = `gitlab-user-${connectionCacheScope(params.organizationAndTeamData)}-${email || 'no-email'}-${userName}`;
        const remember = async (user: any, ttl: number) => {
            try {
                await this.cacheService.addToCache(cacheKey, { user }, ttl);
            } catch (cacheError) {
                this.logger.warn({
                    message: 'Error saving to cache',
                    context: GitlabService.name,
                    serviceName: 'GitlabService getUserByEmailOrNameWithRetry',
                    error: cacheError,
                    metadata: {
                        organizationAndTeamData: params.organizationAndTeamData,
                    },
                });
            }
        };

        try {
            const cached = await this.cacheService.getFromCache<{
                user: any;
            }>(cacheKey);
            if (cached) {
                return cached.user ?? null;
            }
        } catch (cacheError) {
            this.logger.warn({
                message: 'Error reading from cache, continuing with API call',
                context: GitlabService.name,
                serviceName: 'GitlabService getUserByEmailOrNameWithRetry',
                error: cacheError,
            });
        }

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                const timeoutPromise = new Promise((_, reject) => {
                    setTimeout(
                        () => reject(new Error('Request timeout')),
                        timeout,
                    );
                });

                const userPromise = this.findUserByEmailOrName({
                    organizationAndTeamData: params.organizationAndTeamData,
                    email: params.email || '',
                    userName: params.userName,
                });

                const user = await Promise.race([userPromise, timeoutPromise]);

                // 30 min either way: an author missing from GitLab stays
                // missing for the next review of the same PR.
                await remember(user ?? null, 1800000);

                return user;
            } catch (error) {
                this.logger.warn({
                    message: `Attempt ${attempt}/${maxRetries} failed for user: ${email || userName}`,
                    context: GitlabService.name,
                    serviceName: 'GitlabService getUserByEmailOrNameWithRetry',
                    error: error,
                    metadata: { attempt, maxRetries, email, userName },
                });

                if (attempt === maxRetries) {
                    this.logger.error({
                        message: `All ${maxRetries} attempts failed for user: ${email || userName}, returning null to continue flow`,
                        context: GitlabService.name,
                        serviceName:
                            'GitlabService getUserByEmailOrNameWithRetry',
                        error: error,
                        metadata: params,
                    });
                    // Shorter than a hit: the flow tolerates a null author, and
                    // re-paying every timeout on each review is what it cost.
                    await remember(null, 600000);
                    return null;
                }

                await new Promise((resolve) =>
                    setTimeout(resolve, Math.pow(2, attempt) * 1000),
                );
            }
        }

        return null;
    }

    async getUserByEmailOrName(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        email: string;
        userName: string;
    }): Promise<any | null> {
        try {
            return await this.findUserByEmailOrName(params);
        } catch (error) {
            this.logger.error({
                message: `Error retrieving user by email or name: ${params.email || params.userName}`,
                context: GitlabService.name,
                serviceName: 'GitlabService getUserByEmailOrName',
                error: error,
                metadata: params,
            });
            return null;
        }
    }

    /**
     * null only means "no such user"; a failed search throws, so a caller that
     * caches the answer can tell the two apart.
     */
    private async findUserByEmailOrName(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        email: string;
        userName: string;
    }): Promise<any | null> {
        const { userName, email, organizationAndTeamData } = params;

        if (!email && !userName) {
            return null;
        }

        const gitlabAuthDetail = await this.getAuthDetails(
            organizationAndTeamData,
        );

        if (!gitlabAuthDetail) {
            return null;
        }

        const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

        if (email) {
            const usersByEmail = await gitlabAPI.Users.all({
                search: email,
            });
            const exactMatchUserByEmail = usersByEmail.find(
                (user) => user.email === email,
            );
            if (exactMatchUserByEmail) {
                return exactMatchUserByEmail;
            }
        }

        if (userName) {
            const users = await gitlabAPI.Users.all({ search: userName });

            const exactMatchUser = users.find((user) => user.name === userName);

            return exactMatchUser || null;
        }

        return null;
    }

    async getUserByUsername(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        username: string;
    }): Promise<any> {
        const { username, organizationAndTeamData } = params;

        try {
            if (!username) {
                return null;
            }

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!gitlabAuthDetail) {
                return null;
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const users = await gitlabAPI.Users.all({ search: username });
            const exactMatchUser = users.find(
                (user) => user.username === username,
            );

            return exactMatchUser || null;
        } catch (error) {
            if (this.isGitlabNotFoundError(error)) {
                this.logger.warn({
                    message: `Gitlab user not found: ${username}`,
                    context: GitlabService.name,
                    metadata: { username, organizationAndTeamData },
                });
                return null;
            }

            this.logger.error({
                message: `Error retrieving user by username: ${params.username}`,
                context: GitlabService.name,
                serviceName: 'GitlabService getUserByUsername',
                error: error,
                metadata: params,
            });
            return null;
        }
    }

    async getUserById(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        userId: string;
    }): Promise<any | null> {
        try {
            const { userId, organizationAndTeamData } = params;

            if (!userId) {
                return null;
            }

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!gitlabAuthDetail) {
                return null;
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const user = await gitlabAPI.Users.show(Number(userId));

            return user || null;
        } catch (error) {
            // A deleted/blocked author is a normal answer, not a failure.
            if (this.isGitlabNotFoundError(error)) {
                this.logger.warn({
                    message: `Gitlab user not found by ID: ${params.userId}`,
                    context: GitlabService.name,
                    metadata: params,
                });
                return null;
            }

            this.logger.error({
                message: `Error retrieving user by ID: ${params.userId}`,
                context: GitlabService.name,
                serviceName: 'GitlabService getUserById',
                error: error,
                metadata: params,
            });
            return null;
        }
    }

    /**
     * GitLab webhooks expose `payload.user` as the actor that fired the hook
     * (the pusher on a sync, the commenter on a Note Hook), not the MR author.
     * Other providers' webhooks expose the PR author directly, so license
     * validation works there. This resolves the real author by `author_id`
     * (only field GitLab gives us in the payload) and caches the result.
     *
     * On a Note Hook, `object_attributes.author_id` is the *commenter*, so we
     * must prefer `merge_request.author_id` whenever a `merge_request` block
     * is present in the payload.
     */
    async resolveMrAuthorFromWebhookPayload(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        payload: any;
    }): Promise<any | null> {
        const { payload, organizationAndTeamData } = params;

        const authorId =
            payload?.merge_request?.author_id ??
            payload?.object_attributes?.author_id;

        if (!authorId || !organizationAndTeamData?.organizationId) {
            return null;
        }

        const cacheKey = `gitlab-mr-author-${connectionCacheScope(organizationAndTeamData)}-${authorId}`;

        try {
            const cached = await this.cacheService.getFromCache<any>(cacheKey);
            if (cached) {
                return cached;
            }
        } catch (cacheError) {
            this.logger.warn({
                message: 'Error reading MR author from cache',
                context: GitlabService.name,
                serviceName: 'GitlabService resolveMrAuthorFromWebhookPayload',
                error: cacheError,
            });
        }

        const author = await this.getUserById({
            organizationAndTeamData,
            userId: String(authorId),
        });

        if (author) {
            try {
                await this.cacheService.addToCache(cacheKey, author, 1800000);
            } catch (cacheError) {
                this.logger.warn({
                    message: 'Error caching MR author',
                    context: GitlabService.name,
                    serviceName:
                        'GitlabService resolveMrAuthorFromWebhookPayload',
                    error: cacheError,
                });
            }
        }

        return author ?? null;
    }

    async getCurrentUser(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<any | null> {
        try {
            const gitlabAuthDetail = await this.getAuthDetails(
                params.organizationAndTeamData,
            );

            if (!gitlabAuthDetail) {
                return null;
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);
            const user = await gitlabAPI.Users.showCurrentUser();

            return user || null;
        } catch (error) {
            this.logger.error({
                message: 'Error retrieving current GitLab user',
                context: GitlabService.name,
                serviceName: 'GitlabService getCurrentUser',
                error: error,
                metadata: params,
            });
            return null;
        }
    }

    async getPullRequestsByRepository(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: {
            id: string;
            name: string;
        };
        filters?: {
            startDate: string;
            endDate: string;
            dateField?: 'created' | 'updated';
            maxResults?: number;
        };
    }): Promise<any[]> {
        try {
            const { organizationAndTeamData, repository, filters } = params;

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!gitlabAuthDetail) {
                return null;
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const mergeRequests = await gitlabAPI.MergeRequests.all({
                projectId: repository.id,
                ...(filters?.maxResults
                    ? {
                          perPage: filters.maxResults,
                          maxPages: 1,
                          orderBy:
                              filters.dateField === 'updated'
                                  ? ('updated_at' as const)
                                  : ('created_at' as const),
                          sort: 'desc' as const,
                      }
                    : {}),
                ...(filters?.dateField === 'updated'
                    ? {
                          updatedAfter: filters.startDate,
                          updatedBefore: filters.endDate,
                      }
                    : {
                          createdAfter: filters?.startDate,
                          createdBefore: filters?.endDate,
                      }),
            });

            return mergeRequests.map(
                (pr: MergeRequestSchemaWithBasicLabels) => ({
                    id: pr.id?.toString(),
                    author_id: pr.author?.id.toString(),
                    author_name: pr.author?.name,
                    author_created_at: pr.created_at,
                    // The GitHub-shaped fields shared code reads. The PR
                    // backfill only reads these, so without them every GitLab
                    // merge request was stored with no author, title or dates,
                    // and stored authors are what the member list unions in.
                    title: pr.title,
                    user: pr.author
                        ? {
                              id: String(pr.author.id),
                              login: pr.author.username,
                              name: pr.author.name,
                          }
                        : undefined,
                    created_at: pr.created_at,
                    closed_at: pr.closed_at ?? pr.merged_at ?? null,
                    merged_at: pr.merged_at ?? null,
                    updated_at: pr.updated_at,
                    repository: repository.name,
                    repositoryId: repository.id,
                    message: pr.description,
                    state:
                        pr.state === GitlabPullRequestState.OPENED
                            ? PullRequestState.OPENED
                            : pr.state === GitlabPullRequestState.CLOSED
                              ? PullRequestState.CLOSED
                              : PullRequestState.ALL,
                    // GitLab's `iid` is the number a person sees on the merge
                    // request. Emitted under BOTH keys because consumers are
                    // split: `pull_number` is the legacy name this provider has
                    // always used, `number` is what the GitHub adapter emits and
                    // what shared code reads. Sending only `pull_number` made
                    // every GitLab merge request arrive as `#undefined` in
                    // anything written against the GitHub shape.
                    number: pr.iid,
                    pull_number: pr.iid,
                    project_id: pr.project_id,
                    prURL: pr.web_url,
                    organizationId:
                        params?.organizationAndTeamData?.organizationId,
                }),
            );
        } catch (error) {
            this.logger.error({
                message: 'Error to get pull requests by repository',
                context: GitlabService.name,
                serviceName: 'GitlabService getPullRequestsByRepository',
                error: error.message,
                metadata: params,
            });
            return null;
        }
    }

    async getPullRequestReviewComments(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<PullRequestReviewComment[] | null> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;

            const projectId = repository.id;
            const mergeRequestIid = prNumber;

            if (!projectId || !mergeRequestIid) {
                return null;
            }

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!gitlabAuthDetail) {
                return null;
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const discussions = await gitlabAPI.MergeRequestDiscussions.all(
                projectId,
                mergeRequestIid,
                { perPage: GITLAB_MAX_PER_PAGE },
            );

            const validRequestReviews = discussions
                .filter((discussion) => {
                    const firstDiscussionComment = discussion.notes[0];
                    return (
                        firstDiscussionComment.resolvable &&
                        !hasKodyMarker(firstDiscussionComment.body)
                    );
                })
                .map((discussion) => {
                    // The review comment will always be the first one.
                    const firstDiscussionComment = discussion.notes[0];
                    const isDiscussionResolved: boolean =
                        firstDiscussionComment.resolved &&
                        firstDiscussionComment.resolved === true
                            ? true
                            : false;

                    const comment: PullRequestReviewComment = {
                        id: firstDiscussionComment.id,
                        threadId: discussion.id,
                        body: firstDiscussionComment.body ?? '',
                        author: {
                            id: firstDiscussionComment?.author?.id ?? '',
                            name: firstDiscussionComment?.author?.name ?? '',
                            username:
                                firstDiscussionComment?.author?.username ?? '',
                        },
                        isResolved: isDiscussionResolved,
                        resolvedBy: isDiscussionResolved
                            ? discussionResolver(discussion.notes)
                            : null,
                        createdAt: firstDiscussionComment.created_at,
                        updatedAt: firstDiscussionComment.updated_at,
                    };

                    return comment;
                });

            return validRequestReviews || null;
        } catch (error) {
            this.logger.error({
                message: `Error retrieving discussions for merge request: ${params.prNumber}`,
                context: GitlabService.name,
                serviceName: 'GitlabService getPullRequestDiscussions',
                error: error,
                metadata: params,
            });
            return null;
        }
    }

    async getAnsweredReviewThreads(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        withReplyAuthors?: boolean;
    }): Promise<Map<string, ReviewThreadPerson[]> | null> {
        const { organizationAndTeamData, repository, prNumber } = params;
        try {
            if (!repository?.id || !prNumber) return null;

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!gitlabAuthDetail) return null;

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const discussions = await gitlabAPI.MergeRequestDiscussions.all(
                repository.id,
                prNumber,
                { perPage: GITLAB_MAX_PER_PAGE },
            );

            return answeredReviewThreads(
                (discussions ?? []).map((discussion) => {
                    const notes = discussion?.notes ?? [];
                    return {
                        // A file-level finding is saved under its first note's
                        // id, a PR-level one under the discussion id.
                        rootIds: [notes[0]?.id, discussion?.id],
                        replies: notes
                            .slice(1)
                            .filter((note) => note?.system !== true)
                            .map((note) => ({
                                body: note.body,
                                author: gitlabPerson(note.author),
                            })),
                    };
                }),
            );
        } catch (error) {
            this.logger.warn({
                message: `Could not read answered review threads for PR#${prNumber}`,
                context: GitlabService.name,
                error,
                metadata: {
                    organizationId: organizationAndTeamData?.organizationId,
                    teamId: organizationAndTeamData?.teamId,
                    repositoryId: repository?.id,
                    prNumber,
                },
            });
            return null;
        }
    }

    async markReviewCommentAsResolved(params: any): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository, prNumber, commentId } =
                params;

            const projectId = repository.id;
            const mergeRequestIid = prNumber;
            const discussionId = commentId.toString();
            if (!projectId || !mergeRequestIid || !discussionId) {
                return null;
            }

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!gitlabAuthDetail) {
                return null;
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const resolvedDiscussion =
                await gitlabAPI.MergeRequestDiscussions.resolve(
                    projectId,
                    mergeRequestIid,
                    discussionId,
                    true,
                );

            return resolvedDiscussion || null;
        } catch (error) {
            this.logger.error({
                message: `Failed to mark discussion as resolved for merge request`,
                context: GitlabService.name,
                serviceName: 'GitlabService markReviewCommentAsResolved',
                error: error,
                metadata: {
                    projectId: params.repository.id,
                    mergeRequestIid: params.prNumber,
                    discussionId: params.commentId,
                    organizationAndTeamData: params.organizationAndTeamData,
                },
            });
            throw new BadRequestException(
                'Failed to mark discussion as resolved for merge request',
            );
        }
    }

    async isWebhookActive(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
    }): Promise<boolean> {
        const { organizationAndTeamData, repositoryId } = params;

        try {
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!authDetails) {
                return false;
            }

            const gitlabAPI = this.instanceGitlabApi(authDetails);

            const webhookUrl =
                this.configService.get<string>(
                    'API_GITLAB_CODE_MANAGEMENT_WEBHOOK',
                ) ?? process.env.API_GITLAB_CODE_MANAGEMENT_WEBHOOK;

            if (!webhookUrl) {
                return false;
            }

            const normalizedProjectId =
                typeof repositoryId === 'string' && /^\d+$/.test(repositoryId)
                    ? Number(repositoryId)
                    : repositoryId;

            const hooks = await gitlabAPI.ProjectHooks.all(normalizedProjectId);

            return hooks.some((hook) => hook?.url === webhookUrl);
        } catch (error) {
            this.logger.error({
                message: 'Error verifying GitLab webhook status',
                context: GitlabService.name,
                serviceName: 'GitlabService isWebhookActive',
                error: error,
                metadata: {
                    organizationAndTeamData,
                    repositoryId,
                },
            });

            return false;
        }
    }

    async getApprovalTeamMembership(
        params: ApprovalTeamMembershipParams,
    ): Promise<ApprovalTeamMembership> {
        try {
            const auth = await this.getAuthDetails(
                params.organizationAndTeamData,
            );
            if (!auth?.accessToken) return 'unavailable';
            const api = this.instanceGitlabApi(auth);
            const group = await api.Groups.show(params.team.replace(/^@/, ''));
            const users = await api.Users.all({ username: params.author });
            const user = users.find(
                (candidate) =>
                    candidate.username.toLowerCase() ===
                    params.author.toLowerCase(),
            );
            if (!group?.id || !user?.id) return 'unavailable';
            try {
                const member = await api.GroupMembers.show(group.id, user.id, {
                    includeInherited: true,
                });
                if (member.state !== 'active') return 'not-member';
                if (
                    member.expires_at &&
                    new Date(member.expires_at).getTime() < Date.now()
                )
                    return 'not-member';
                return member.access_level > 0 ? 'member' : 'not-member';
            } catch (error) {
                return providerErrorStatus(error) === 404
                    ? 'not-member'
                    : 'unavailable';
            }
        } catch {
            return 'unavailable';
        }
    }

    /** Developer (30) or above, on the project or inherited from its group. */
    async userCanWrite(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string };
        userId?: string | number;
    }): Promise<boolean | undefined> {
        if (params.userId === undefined) {
            return undefined;
        }
        const authDetails = await this.getAuthDetails(
            params.organizationAndTeamData,
        );
        if (!authDetails) {
            return undefined;
        }
        try {
            const member = await this.instanceGitlabApi(
                authDetails,
            ).ProjectMembers.show(params.repository.id, Number(params.userId), {
                includeInherited: true,
            });
            return (member?.access_level ?? 0) >= 30;
        } catch (error) {
            // Not a member answers 404; a credential that can't look (401/403)
            // can't say.
            if (providerErrorStatus(error) === 404) {
                return false;
            }
            this.logger.warn({
                message: "Could not read a user's level on the project",
                context: GitlabService.name,
                error,
                metadata: {
                    organizationId:
                        params.organizationAndTeamData.organizationId,
                    teamId: params.organizationAndTeamData.teamId,
                    repositoryId: params.repository.id,
                    userId: params.userId,
                    reason: summarizeProviderError(error),
                },
            });
            return undefined;
        }
    }

    /** A merge request note as GitLab stores it, read by the project, MR and note id. */
    async readComment(
        params: ReadCommentParams,
    ): Promise<StoredComment | null | undefined> {
        const noteId = Number(params.commentId);
        const mergeRequestIid = Number(params.pullRequestNumber);
        if (
            !Number.isSafeInteger(noteId) ||
            !Number.isSafeInteger(mergeRequestIid) ||
            !params.repository.id
        ) {
            return undefined;
        }
        const authDetails = await this.getAuthDetails(
            params.organizationAndTeamData,
        );
        if (!authDetails) {
            return undefined;
        }
        try {
            const note: any = await this.instanceGitlabApi(
                authDetails,
            ).MergeRequestNotes.show(
                params.repository.id,
                mergeRequestIid,
                noteId,
            );
            if (!note || note.noteable_type !== 'MergeRequest') {
                return null;
            }
            return {
                login: note.author?.username ?? '',
                authorId:
                    note.author?.id === undefined || note.author?.id === null
                        ? undefined
                        : String(note.author.id),
                body: note.body ?? '',
                pullRequestNumber: Number(note.noteable_iid),
            };
        } catch (error) {
            if (providerErrorStatus(error) === 404) {
                return null;
            }
            this.logger.warn({
                message: 'Could not read a merge request note',
                context: GitlabService.name,
                error,
                metadata: {
                    organizationId:
                        params.organizationAndTeamData.organizationId,
                    teamId: params.organizationAndTeamData.teamId,
                    repositoryId: params.repository.id,
                    reason: summarizeProviderError(error),
                },
            });
            return undefined;
        }
    }

    /**
     * The Runtime archive (code-management.interface.ts): GitLab's tar.gz of
     * one commit, `GET /projects/:id/repository/archive.tar.gz?sha=`, by the
     * numeric project id the repository listing stores, so a renamed or moved
     * project is still the one the ticket names. The credential goes in a
     * header only (never the URL) and only to the connection's own server: a
     * self-managed host through the guard every org-typed Git server goes
     * through. A redirect is not followed, so a PRIVATE-TOKEN header never
     * reaches another host. A status other than 200 comes back without a body.
     */
    async streamRepositoryArchive(
        params: RepositoryArchiveRequest,
    ): Promise<RepositoryArchiveAnswer> {
        const projectId = String(params.repository?.id ?? '');
        if (
            !/^[1-9]\d{0,19}$/.test(projectId) ||
            !COMMIT_SHA_PATTERN.test(params.sha)
        ) {
            throw new RepositoryDownloadTokenError(
                'invalid_repository_id',
                'A source archive needs the numeric GitLab project id and a full commit SHA',
            );
        }
        const gitlabAuthDetail = await this.getAuthDetails(
            params.organizationAndTeamData,
        );
        const { apiBase, apiHost, selfManaged } =
            this.sourceApiOf(gitlabAuthDetail);
        const headers = this.sourceAuthHeaders(gitlabAuthDetail);
        const send: typeof fetch = selfManaged
            ? integrationGuardedFetch(undefined, 'Git server')
            : fetch;
        const response = await send(
            `${apiBase}/projects/${projectId}/repository/archive.tar.gz?sha=${params.sha}`,
            { headers, redirect: 'manual', signal: params.signal },
        );
        if (response.status !== 200 || !response.body) {
            await response.body?.cancel().catch(() => undefined);
            return { status: response.status === 200 ? 502 : response.status };
        }
        const length = Number(response.headers.get('content-length'));
        return {
            status: 200,
            body: response.body,
            contentLength:
                Number.isSafeInteger(length) && length > 0 ? length : undefined,
            format: 'tar.gz',
            apiHost,
        };
    }

    /**
     * The API host streamRepositoryArchive downloads from, read from the
     * stored connection only (GitLab is not called): gitlab.com, or the
     * self-managed host the org connected.
     */
    async repositorySourceApiHost(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<string> {
        const gitlabAuthDetail = await this.getAuthDetails(
            organizationAndTeamData,
        );
        // Throws unsupported_auth for a connection without a credential.
        this.sourceAuthHeaders(gitlabAuthDetail);
        return this.sourceApiOf(gitlabAuthDetail).apiHost;
    }

    private sourceApiOf(gitlabAuthDetail: GitlabAuthDetail | undefined): {
        apiBase: string;
        apiHost: string;
        selfManaged: boolean;
    } {
        const webBase = this.getGitlabWebBaseUrl(gitlabAuthDetail?.host);
        const apiHost = new URL(webBase).host.toLowerCase();
        return {
            apiBase: `${webBase}/api/v4`,
            apiHost,
            selfManaged: apiHost !== 'gitlab.com',
        };
    }

    /** PAT: `PRIVATE-TOKEN` (stored encrypted); OAuth: `Authorization: Bearer` (stored raw, as instanceGitlabApi reads it). */
    private sourceAuthHeaders(
        gitlabAuthDetail: GitlabAuthDetail | undefined,
    ): Record<string, string> {
        if (gitlabAuthDetail?.accessToken) {
            if (gitlabAuthDetail.authMode === AuthMode.TOKEN) {
                return {
                    'PRIVATE-TOKEN': decrypt(gitlabAuthDetail.accessToken),
                };
            }
            if (gitlabAuthDetail.authMode === AuthMode.OAUTH) {
                return {
                    Authorization: `Bearer ${gitlabAuthDetail.accessToken}`,
                };
            }
        }
        throw new RepositoryDownloadTokenError(
            'unsupported_auth',
            'A source archive needs a GitLab OAuth connection or a GitLab personal access token',
        );
    }

    /**
     * The default branch and the SHA at its head, straight from the API (no
     * cache: the Runtime setup boots exactly this commit). Null on 404 or an
     * empty project.
     */
    async getDefaultBranchHead(params: {
        branch?: string;
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; owner?: string };
    }): Promise<{ branch: string; sha: string } | null> {
        const gitlabAPI = this.instanceGitlabApi(
            await this.getAuthDetails(params.organizationAndTeamData),
        );
        try {
            const branch =
                params.branch ??
                (await gitlabAPI.Projects.show(params.repository.id))
                    ?.default_branch;
            if (!branch) return null;
            const head = await gitlabAPI.Branches.show(
                params.repository.id,
                branch,
            );
            const sha = head?.commit?.id;
            return typeof sha === 'string' && sha ? { branch, sha } : null;
        } catch (error) {
            if (providerErrorStatus(error) === 404) return null;
            throw error;
        }
    }

    /** One file at an exact commit (no fallback to another ref). Null on 404. */
    async getFileContentAtRef(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; owner?: string };
        path: string;
        ref: string;
        maxBytes: number;
    }): Promise<string | null> {
        const gitlabAPI = this.instanceGitlabApi(
            await this.getAuthDetails(params.organizationAndTeamData),
        );
        let file: { size?: unknown; encoding?: unknown; content?: unknown };
        try {
            file = await gitlabAPI.RepositoryFiles.show(
                params.repository.id,
                params.path,
                params.ref,
            );
        } catch (error) {
            if (providerErrorStatus(error) === 404) return null;
            throw error;
        }
        if (!file) return null;
        if (typeof file.size === 'number' && file.size > params.maxBytes) {
            throw new Error(
                `${params.path} is ${file.size} bytes, more than ${params.maxBytes}`,
            );
        }
        const text = Buffer.from(
            String(file.content ?? ''),
            file.encoding === 'base64' ? 'base64' : 'utf8',
        ).toString('utf8');
        if (Buffer.byteLength(text) > params.maxBytes) {
            throw new Error(
                `${params.path} is larger than ${params.maxBytes} bytes`,
            );
        }
        return text;
    }

    async diagnoseRepositoryAccess(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; fullName?: string };
    }): Promise<RepositoryAccessDiagnosis> {
        const result: RepositoryAccessDiagnosis = {
            ...UNKNOWN_REPOSITORY_ACCESS,
        };

        try {
            const authDetails = await this.getAuthDetails(
                params.organizationAndTeamData,
            );

            if (!authDetails) {
                result.error = 'GitLab auth details not found';
                return result;
            }

            const gitlabAPI = this.instanceGitlabApi(authDetails);

            const repositoryId = params.repository.id;
            const projectId =
                typeof repositoryId === 'string' && /^\d+$/.test(repositoryId)
                    ? Number(repositoryId)
                    : repositoryId;

            try {
                await gitlabAPI.Commits.all(projectId, {
                    perPage: 1,
                    maxPages: 1,
                });
                result.read = 'ok';
            } catch (error) {
                result.read = isDeniedStatus(error) ? 'denied' : 'unknown';
                result.error = summarizeProviderError(error);
            }

            try {
                const project = await gitlabAPI.Projects.show(projectId);
                // Posting MR notes needs Reporter (20); creating the webhook
                // needs Maintainer (40). Access may come from the project or
                // from its group, so the higher of the two applies.
                const projectAccess =
                    project?.permissions?.project_access?.access_level;
                const groupAccess =
                    project?.permissions?.group_access?.access_level;
                const levels = [projectAccess, groupAccess].filter(
                    (level): level is number => typeof level === 'number',
                );
                const maxLevel = levels.length ? Math.max(...levels) : null;

                if (maxLevel !== null && maxLevel >= 20) {
                    result.write = 'ok';
                } else if (levels.length === 2) {
                    result.write = 'denied';
                }

                // The role allows it, but a `read_api` token still cannot
                // post. Personal/project/group access tokens report their
                // scopes; an OAuth token cannot call this, so the role stands.
                if (result.write === 'ok') {
                    try {
                        const token: any =
                            await gitlabAPI.PersonalAccessTokens.show();
                        if (
                            Array.isArray(token?.scopes) &&
                            !token.scopes.includes('api')
                        ) {
                            result.write = 'denied';
                        }
                    } catch {
                        // not an access token: keep the role-based answer
                    }
                }
            } catch (error) {
                result.error ??= summarizeProviderError(error);
            }

            const webhookUrl =
                this.configService.get<string>(
                    'API_GITLAB_CODE_MANAGEMENT_WEBHOOK',
                ) ?? process.env.API_GITLAB_CODE_MANAGEMENT_WEBHOOK;

            // Unset URL: nothing to match, so the hook stays unknown (the
            // doctor reports the missing URL itself).
            if (webhookUrl) {
                try {
                    const hooks = await gitlabAPI.ProjectHooks.all(projectId);
                    result.hook = hooks.some((hook) => hook?.url === webhookUrl)
                        ? 'present'
                        : 'missing';
                } catch (error) {
                    // Listing hooks needs Maintainer on the project; without it
                    // we cannot tell whether the hook exists.
                    result.error ??= summarizeProviderError(error);
                }
            }
        } catch (error) {
            // A 401/403/404 before any repository call (resolving the owner,
            // building the client) still means the token cannot read.
            if (isDeniedStatus(error)) {
                result.read = 'denied';
            }
            result.error = summarizeProviderError(error);
        }

        return result;
    }

    async deleteWebhook(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<void> {
        try {
            const authDetails = await this.getAuthDetails(
                params.organizationAndTeamData,
            );

            const gitlabAPI = this.instanceGitlabApi(authDetails);

            const integration = await this.integrationService.findOne({
                organization: {
                    uuid: params.organizationAndTeamData.organizationId,
                },
                team: { uuid: params.organizationAndTeamData.teamId },
                ...connectionScope(params.organizationAndTeamData),
                platform: PlatformType.GITLAB,
            });

            if (!integration?.authIntegration?.authDetails) {
                return;
            }

            const repositories =
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    params.organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                );

            if (repositories) {
                // The hook URL is shared: a repository another connection
                // still lists keeps it.
                const listedElsewhere =
                    await this.integrationConfigService.repositoryIdsListedByOtherConnections(
                        params.organizationAndTeamData.organizationId,
                        integration.uuid,
                    );
                for (const repo of repositories.filter(
                    (r) => !listedElsewhere.has(String(r?.id)),
                )) {
                    try {
                        const webhooks = await gitlabAPI.ProjectHooks.all(
                            repo.id,
                        );
                        const webhookUrl = this.configService.get<string>(
                            'API_GITLAB_CODE_MANAGEMENT_WEBHOOK',
                        );

                        const webhookToDelete = webhooks.find(
                            (webhook) => webhook?.url === webhookUrl,
                        );

                        if (webhookToDelete) {
                            await gitlabAPI.ProjectHooks.remove(
                                repo.id,
                                webhookToDelete.id,
                            );
                        }
                    } catch (error) {
                        this.logger.error({
                            message: `Error deleting webhook for repository ${repo.name}`,
                            context: GitlabService.name,
                            error: error,
                            metadata: {
                                organizationAndTeamData:
                                    params.organizationAndTeamData,
                                repoId: repo.id,
                            },
                        });
                    }
                }
            }
        } catch (error) {
            this.logger.error({
                message: 'Error authenticating for webhook deletion',
                context: GitlabService.name,
                error: error,
                metadata: {
                    organizationAndTeamData: params.organizationAndTeamData,
                },
            });
        }
    }

    formatReviewCommentBody(params: {
        suggestion: any;
        repository: { name: string; language: string };
        includeHeader?: boolean;
        includeFooter?: boolean;
        language?: string;
        organizationAndTeamData: OrganizationAndTeamData;
        suggestionCopyPrompt?: boolean;
    }): Promise<string> {
        const {
            suggestion,
            repository,
            includeHeader = true,
            includeFooter = true,
            language,
            suggestionCopyPrompt = true,
        } = params;

        let commentBody = '';

        // HEADER - Badges (formato similar ao GitHub)
        if (includeHeader) {
            const severityShield = suggestion?.severity
                ? getSeverityLevelShield(suggestion.severity)
                : '';

            const badges = [
                getCodeReviewBadge(),
                getSuggestionShield(suggestion),
                severityShield,
            ]
                .filter(Boolean)
                .join(' ');

            commentBody += `${badges}\n\n`;
        }

        // BODY - Conteúdo principal
        commentBody += formatTitleLine(suggestion?.oneSentenceSummary);
        if (suggestion?.suggestionContent) {
            commentBody += `${suggestion.suggestionContent}\n\n`;
        }

        if (suggestion?.clusteringInformation?.actionStatement) {
            commentBody += `${suggestion.clusteringInformation.actionStatement}\n\n`;
        }

        commentBody += formatFixBlock({
            copyPrompt: suggestionCopyPrompt,
            prompt: resolveAgentPrompt(suggestion),
            improvedCode: suggestion?.improvedCode,
            language: suggestion?.language || params.repository?.language,
        });

        // FOOTER - Interação/Feedback
        if (includeFooter) {
            const translations = getTranslationsForLanguageByCategory(
                language as LanguageValue,
                TranslationsCategory.ReviewComment,
            );

            commentBody += this.formatSub(translations.talkToKody) + '\n';
            commentBody += this.formatSub(translations.feedback);
        }

        return Promise.resolve(commentBody.trim());
    }

    minimizeComment(_params: {
        organizationAndTeamData: OrganizationAndTeamData;
        commentId: string;
        reason?:
            | 'ABUSE'
            | 'OFF_TOPIC'
            | 'OUTDATED'
            | 'RESOLVED'
            | 'DUPLICATE'
            | 'SPAM';
    }): Promise<any | null> {
        throw new Error('Method not implemented.');
    }

    async getPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<PullRequest | null> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!gitlabAuthDetail) {
                return null;
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const mergeRequest = await gitlabAPI.MergeRequests.show(
                repository.id,
                prNumber,
            );

            if (!mergeRequest) {
                return null;
            }

            return this.transformPullRequest(
                mergeRequest,
                repository,
                organizationAndTeamData,
            );
        } catch (error) {
            this.logger.error({
                message: `Error retrieving pull request details for #${params.prNumber}`,
                context: GitlabService.name,
                serviceName: 'GitlabService getPullRequestDetails',
                error: error,
                metadata: params,
            });
            return null;
        }
    }

    async getRepositoryAllFiles(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        filters?: {
            branch?: string;
            filePatterns?: string[];
            excludePatterns?: string[];
            maxFiles?: number;
        };
        throwOnError?: boolean;
    }): Promise<RepositoryFile[]> {
        try {
            const {
                organizationAndTeamData,
                repository,
                filters = {},
            } = params;

            if (!repository?.id) {
                this.logger.warn({
                    message: 'Repository ID is required to get all files',
                    context: GitlabService.name,
                    serviceName: 'GitlabService getRepositoryAllFiles',
                    metadata: params,
                });

                return listingFailed(
                    params.throwOnError,
                    'Repository ID is required',
                );
            }

            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!gitlabAuthDetail) {
                this.logger.warn({
                    message: 'GitLab authentication details not found',
                    context: GitlabService.name,
                    serviceName: 'GitlabService getRepositoryAllFiles',
                    metadata: params,
                });

                return listingFailed(
                    params.throwOnError,
                    'GitLab authentication details not found',
                );
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const {
                filePatterns,
                excludePatterns,
                maxFiles = 1000,
            } = filters ?? {};

            let branch = filters?.branch;

            if (!branch || branch.length === 0) {
                branch = await this.getDefaultBranch({
                    organizationAndTeamData,
                    repository,
                });

                if (!branch) {
                    this.logger.warn({
                        message: 'Default branch not found for repository',
                        context: GitlabService.name,
                        serviceName: 'GitlabService getRepositoryAllFiles',
                        metadata: params,
                    });

                    return listingFailed(
                        params.throwOnError,
                        'Default branch not found',
                    );
                }
            }

            const scans = this.treeScansFor(filePatterns || []);
            const byPath = new Map<string, RepositoryFile>();

            for (const scan of scans) {
                try {
                    const trees =
                        await gitlabAPI.Repositories.allRepositoryTrees(
                            repository.id,
                            {
                                ref: branch,
                                recursive: scan.recursive,
                                perPage: 100,
                                ...(scan.path ? { path: scan.path } : {}),
                            } as OffsetTreeOptions,
                        );

                    for (const file of trees ?? []) {
                        if (file.type !== 'blob') continue;
                        byPath.set(
                            file.path,
                            this.transformRepositoryFile(file),
                        );
                    }
                } catch (dirError) {
                    this.logger.warn({
                        message: `Error fetching directory ${scan.path || '/'}`,
                        context: GitlabService.name,
                        error: dirError,
                        metadata: {
                            organizationId:
                                organizationAndTeamData?.organizationId,
                            teamId: organizationAndTeamData?.teamId,
                            repositoryId: repository.id,
                            repository: repository.name,
                            branch,
                            scan,
                        },
                    });
                    if (params.throwOnError) throw dirError;
                }
            }

            const allFiles = [...byPath.values()];

            // Filter files by patterns (if any pattern does not have a clear base directory)
            const filteredFiles: RepositoryFile[] = [];
            for (const file of allFiles) {
                if (maxFiles > 0 && filteredFiles.length >= maxFiles) {
                    break;
                }

                if (
                    filePatterns &&
                    filePatterns.length > 0 &&
                    !isFileMatchingGlobCaseInsensitive(file.path, filePatterns)
                ) {
                    continue;
                }

                if (
                    excludePatterns &&
                    excludePatterns.length > 0 &&
                    isFileMatchingGlob(file.path, excludePatterns)
                ) {
                    continue;
                }

                filteredFiles.push(file);
            }

            this.logger.log({
                message: `Retrieved ${filteredFiles.length} files from repository`,
                context: GitlabService.name,
                serviceName: 'GitlabService getRepositoryAllFiles',
                metadata: {
                    ...params,
                    retrievedFilesCount: filteredFiles.length,
                    scans,
                },
            });

            return filteredFiles;
        } catch (error) {
            this.logger.error({
                message: 'Error retrieving all files from repository',
                context: GitlabService.name,
                serviceName: 'GitlabService getRepositoryAllFiles',
                error: error.message,
                metadata: params,
            });

            return listingFailed(
                params.throwOnError,
                'Failed to get repository files',
                error,
            );
        }
    }

    /**
     * The tree listings that cover `patterns`: the whole tree, recursively,
     * when a pattern can match at any depth (`**\/AGENTS.md`); otherwise each
     * pattern's base directory, recursively, without one already covered by
     * an ancestor, plus the root alone for plain root filenames.
     */
    private treeScansFor(
        patterns: string[],
    ): Array<{ path?: string; recursive: boolean }> {
        const globChars = ['*', '?', '{', '}', '[', ']', '!'];
        const normalized = patterns.map((pattern) =>
            pattern.replace(/^\/+/, '').replace(/\\/g, '/'),
        );
        const anyDepth = normalized.some((pattern) => {
            const first = pattern.split('/')[0];
            return globChars.some((ch) => first.includes(ch));
        });
        if (!normalized.length || anyDepth) return [{ recursive: true }];

        const dirs =
            this.extractBaseDirectoriesFromPatterns(normalized).filter(Boolean);
        const covered = (dir: string) =>
            dirs.some((other) => other !== dir && dir.startsWith(`${other}/`));
        const scans: Array<{ path?: string; recursive: boolean }> = dirs
            .filter((dir) => !covered(dir))
            .map((dir) => ({ path: dir, recursive: true }));

        const rootFiles = normalized.some(
            (pattern) =>
                !pattern.includes('/') &&
                !globChars.some((ch) => pattern.includes(ch)),
        );
        return rootFiles ? [{ recursive: false }, ...scans] : scans;
    }

    private extractBaseDirectoriesFromPatterns(patterns: string[]): string[] {
        const globChars = ['*', '?', '{', '}', '[', ']', '!'];
        const baseDirs = new Set<string>();

        for (const pattern of patterns) {
            const normalized = pattern.replace(/^\/+/, '').replace(/\\/g, '/');

            if (!globChars.some((char) => normalized.includes(char))) {
                const lastSlash = normalized.lastIndexOf('/');
                if (lastSlash > 0) {
                    baseDirs.add(normalized.substring(0, lastSlash));
                }
                continue;
            }

            const parts = normalized.split('/');
            const basePathParts: string[] = [];

            for (const part of parts) {
                if (globChars.some((char) => part.includes(char))) {
                    break;
                }
                basePathParts.push(part);
            }

            if (basePathParts.length > 0) {
                const basePath = basePathParts.join('/');
                baseDirs.add(basePath.replace(/\/+$/, ''));
            }
        }

        return Array.from(baseDirs)
            .filter((dir) => dir.length > 0)
            .sort();
    }

    async updateResponseToComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        parentId: string;
        commentId: string;
        body: string;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<any | null> {
        const {
            organizationAndTeamData,
            parentId,
            commentId,
            body,
            repository,
            prNumber,
        } = params;

        try {
            const gitlabAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!gitlabAuthDetail) {
                throw new Error('GitLab authentication details not found');
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            return gitlabAPI.MergeRequestDiscussions.editNote(
                repository.id,
                prNumber,
                parentId,
                Number(commentId),
                { body },
            );
        } catch (error) {
            this.logger.error({
                message: `Error updating response to comment ${commentId} in PR #${prNumber}`,
                context: GitlabService.name,
                serviceName: 'GitlabService updateResponseToComment',
                error: error,
                metadata: params,
            });
            return null;
        }
    }

    async isDraftPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<boolean> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;

            const pr = await this.getPullRequest({
                organizationAndTeamData,
                repository,
                prNumber,
            });

            return pr?.isDraft ?? false;
        } catch (error) {
            this.logger.error({
                message: `Error checking if PR #${params.prNumber} is a draft`,
                context: GitlabService.name,
                serviceName: 'GitlabService isDraftPullRequest',
                error: error,
                metadata: params,
            });
            return false;
        }
    }

    //#region Transformers

    /**
     * Transforms a raw commit object from the GitLab API into the standard Commit interface.
     * @param rawCommit - The raw commit data from the GitLab API.
     * @returns A Commit object.
     */
    private transformCommit(rawCommit: CommitSchema): Commit {
        return {
            sha: rawCommit.id ?? '',
            commit: {
                author: {
                    id: '', // The author object in a GitLab commit doesn't have a user ID.
                    name:
                        rawCommit.author_name ?? rawCommit.committer_name ?? '',
                    email:
                        rawCommit.author_email ??
                        rawCommit.committer_email ??
                        '',
                    date:
                        rawCommit.created_at ??
                        rawCommit.authored_date ??
                        rawCommit.committed_date ??
                        '',
                },
                message: rawCommit.message ?? '',
            },
            parents:
                rawCommit.parent_ids
                    ?.map((parentId) => ({
                        sha: parentId ?? '',
                    }))
                    .filter((parent) => parent.sha) ?? [],
        };
    }

    private readonly _prStateMap = new Map<
        GitlabPullRequestState,
        PullRequestState
    >([
        [GitlabPullRequestState.OPENED, PullRequestState.OPENED],
        [GitlabPullRequestState.MERGED, PullRequestState.MERGED],
        [GitlabPullRequestState.CLOSED, PullRequestState.CLOSED],
        [GitlabPullRequestState.LOCKED, PullRequestState.CLOSED],
    ]);

    private readonly _prStateMapReverse = new Map<
        PullRequestState,
        GitlabPullRequestState | string
    >([
        [PullRequestState.OPENED, GitlabPullRequestState.OPENED],
        [PullRequestState.MERGED, GitlabPullRequestState.MERGED],
        [PullRequestState.CLOSED, GitlabPullRequestState.CLOSED],
        [PullRequestState.ALL, 'all'],
    ]);

    /**
     * Transforms a raw merge request object from the Gitlab API into the standard PullRequest interface.
     * @param mergeRequest - The raw merge request data from the Gitlab API.
     * @param organizationAndTeamData - The organization and team context.
     * @returns A PullRequest object.
     */
    private transformPullRequest(
        mergeRequest: MergeRequestSchema,
        repository: Partial<Repositories>,
        organizationAndTeamData: OrganizationAndTeamData,
    ): PullRequest {
        const hasDiffRefs = (
            value: MergeRequestSchema,
        ): value is ExpandedMergeRequestSchema => 'diff_refs' in value;
        const diffRefs = hasDiffRefs(mergeRequest)
            ? mergeRequest.diff_refs
            : undefined;
        return {
            id: mergeRequest?.id?.toString() ?? '',
            number: mergeRequest?.iid ?? -1,
            pull_number: mergeRequest?.iid ?? -1, // TODO: remove, legacy, use number
            organizationId: organizationAndTeamData?.organizationId ?? '',
            title: mergeRequest?.title ?? '',
            body: mergeRequest?.description ?? '',
            labels: (mergeRequest?.labels ?? []).map((label) =>
                typeof label === 'string' ? label : label.name,
            ),
            state:
                this._prStateMap.get(
                    mergeRequest?.state as GitlabPullRequestState,
                ) ?? PullRequestState.ALL,
            prURL: mergeRequest?.web_url ?? '',
            repository: repository?.name ?? '', // TODO: remove, legacy, use repositoryData
            repositoryId: repository?.id ?? '', // TODO: remove, legacy, use repositoryData
            repositoryData: {
                id: repository?.id ?? '',
                name: repository?.name ?? '',
            },
            message: mergeRequest?.title ?? '',
            created_at: mergeRequest?.created_at ?? '',
            closed_at: mergeRequest?.closed_at ?? '',
            updated_at: mergeRequest?.updated_at ?? '',
            merged_at: mergeRequest?.merged_at ?? '',
            participants: [
                {
                    id: mergeRequest?.author?.id?.toString() ?? '',
                },
            ],
            reviewers:
                mergeRequest?.reviewers?.map((r) => ({
                    id: r?.id?.toString() ?? '',
                })) ?? [],
            sourceRefName: mergeRequest?.source_branch ?? '', // TODO: remove, legacy, use head.ref
            head: {
                ref: mergeRequest?.source_branch ?? '',
                sha: diffRefs?.head_sha ?? mergeRequest?.sha ?? '',
                repo: {
                    id: mergeRequest?.source_project_id?.toString() ?? '',
                    name: '',
                    defaultBranch: '',
                    fullName: '',
                },
            },
            targetRefName: mergeRequest?.target_branch ?? '', // TODO: remove, legacy, use base.ref
            base: {
                ref: mergeRequest?.target_branch ?? '',
                sha: diffRefs?.start_sha ?? '',
                repo: {
                    id: repository?.id ?? '',
                    name: repository?.name ?? '',
                    defaultBranch: repository?.default_branch ?? '',
                    fullName: repository?.name ?? '',
                },
            },
            user: {
                login: mergeRequest?.author?.username ?? '',
                name: mergeRequest?.author?.name ?? '',
                id: mergeRequest?.author?.id?.toString() ?? '',
            },
            isDraft: resolveGitlabDraftStatus(mergeRequest),
        };
    }

    private transformRepositoryFile(
        file: RepositoryTreeSchema,
    ): RepositoryFile {
        return {
            filename: file?.path?.split('/').pop() ?? '',
            sha: file?.id ?? '',
            size: -1, // GitLab does not provide file size in the tree entry
            path: file?.path ?? '',
            type: file?.type ?? 'blob',
        };
    }

    async getRepositoryTree(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
    }): Promise<any[]> {
        try {
            const gitlabAuthDetail = await this.getAuthDetails(
                params.organizationAndTeamData,
            );

            if (!gitlabAuthDetail) {
                return [];
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            const tree = await gitlabAPI.Repositories.allRepositoryTrees(
                params.repositoryId,
                {
                    recursive: true,
                } as OffsetTreeOptions,
            );

            return tree.map((item: any) => ({
                path: item.path,
                type: item.type === 'tree' ? 'directory' : 'file',
                id: item.id,
                mode: item.mode,
                name: item.name,
            }));
        } catch (error) {
            this.logger.error({
                message: 'Error getting repository tree from GitLab',
                context: GitlabService.name,
                error: error,
                metadata: {
                    organizationAndTeamData: params.organizationAndTeamData,
                    repositoryId: params.repositoryId,
                },
            });
            return [];
        }
    }

    async getRepositoryTreeByDirectory(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
        directoryPath?: string;
    }): Promise<TreeItem[]> {
        try {
            const gitlabAuthDetail = await this.getAuthDetails(
                params.organizationAndTeamData,
            );

            if (!gitlabAuthDetail) {
                return [];
            }

            const gitlabAPI = this.instanceGitlabApi(gitlabAuthDetail);

            // Configurar opções da busca
            const options: any = {
                recursive: false, // ← IMPORTANTE: apenas 1 nível
            };

            // Se tem directoryPath, adicionar nas opções
            if (params.directoryPath) {
                options.path = params.directoryPath;
            }

            // Buscar a árvore do diretório
            const tree = await gitlabAPI.Repositories.allRepositoryTrees(
                params.repositoryId,
                options,
            );

            // Filtrar apenas diretórios e mapear para o formato padrão
            const directories = tree
                .filter((item: any) => item.type === 'tree')
                .map((item: any) => {
                    const fullPath = params.directoryPath
                        ? `${params.directoryPath}/${item.name}`
                        : item.name;

                    return {
                        path: fullPath,
                        type: 'directory' as const,
                        sha: item.id,
                        size: undefined,
                        url: undefined,
                        hasChildren: true,
                    };
                });

            return directories;
        } catch (error) {
            this.logger.error({
                message:
                    'Error getting repository tree by directory from GitLab',
                context: GitlabService.name,
                error: error,
                metadata: {
                    organizationAndTeamData: params.organizationAndTeamData,
                    repositoryId: params.repositoryId,
                    directoryPath: params.directoryPath,
                },
            });
            return [];
        }
    }

    async getRepositoryContentBatch(
        _params: any,
    ): Promise<Map<string, any> | null> {
        // Not implemented for GitLab — callers fall back to per-file
        // `getRepositoryContentFile`.
        return null;
    }

    async getUsersByUsername(_params: any): Promise<Map<string, any> | null> {
        // Not implemented for GitLab — callers fall back to per-user
        // `getUserByUsername`.
        return null;
    }
}

function gitlabRepositoryFlags(project: {
    archived?: boolean;
    forked_from_project?: unknown;
    mirror?: boolean;
}): { archived: boolean; fork: boolean; mirror: boolean } {
    return {
        archived: Boolean(project?.archived),
        fork: Boolean(project?.forked_from_project),
        mirror: Boolean(project?.mirror),
    };
}

/**
 * A GitLab user as `{ id, handle }`: the numeric id the members list gives
 * (`Projects.allUsers`) and the username team membership is checked by.
 * `resolved_by` comes back as a user object though gitbeaker types it as a
 * string, so anything that is not an object names nobody.
 */
function gitlabPerson(user: unknown): ReviewThreadPerson | null {
    if (!user || typeof user !== 'object') return null;
    const { id, username } = user as { id?: unknown; username?: unknown };
    const person: ReviewThreadPerson = {};
    if (typeof id === 'number' || typeof id === 'string') person.id = id;
    if (typeof username === 'string' && username) person.handle = username;
    return person.id !== undefined || person.handle ? person : null;
}

/** Resolving a discussion resolves all its notes, so any of them can name who did it. */
function discussionResolver(
    notes: Array<Record<string, unknown>> | undefined,
): ReviewThreadPerson | null {
    for (const note of notes ?? []) {
        const resolver = gitlabPerson(note?.resolved_by);
        if (resolver) return resolver;
    }
    return null;
}
