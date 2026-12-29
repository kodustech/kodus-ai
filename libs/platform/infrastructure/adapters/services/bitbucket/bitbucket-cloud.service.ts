import {
    COMMIT_SHA_PATTERN,
    RepositoryDownloadTokenError,
} from '../github/repository-download-token';
import {
    bitbucketCloudOwnApprovalState,
    type OwnApprovalState,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/own-approval-state';
import type {
    RepositoryArchiveAnswer,
    RepositoryArchiveRequest,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/repository-archive.type';
import { codeHostCredentialRefusal } from '../code-host-credential-refusal';
import { isTransientProviderError } from '../transient-provider-error';
import { withChangeRequestExitNote } from '@libs/common/utils/codeManagement/changeRequestNote';
import { connectionScope } from '@libs/integrations/domain/integrations/utils/connection-scope';
import { createLogger } from '@libs/core/log/logger';
import {
    deriveWebhookSecret,
    signsExistingWebhooks,
} from '@libs/common/utils/webhooks/webhookSignature';
import pLimit from 'p-limit';

import { fitPRDescription } from '@libs/code-review/utils/fit-pr-description';
import { INTEGRATION_REQUEST_TIMEOUT_MS } from '@libs/core/infrastructure/http/integration-timeouts';
import {
    is429Error,
    isTransientFetchError,
} from '@libs/core/infrastructure/http/rate-limit-retry';
import {
    parkRateGate,
    RateGateWaitExceededError,
    rateGateKey,
    recordRateGateSuccess,
    recordRateLimited,
    runWithRateGate,
} from '@libs/core/infrastructure/http/per-key-rate-gate';
import { hasKodyMarker } from '@libs/common/utils/codeManagement/codeCommentMarkers';
import { decrypt, encrypt } from '@libs/common/utils/crypto';
import { splitUnifiedDiff } from '@libs/common/utils/split-unified-diff';
import {
    isFileMatchingGlob,
    isFileMatchingGlobCaseInsensitive,
} from '@libs/common/utils/glob-utils';
import {
    CreateAuthIntegrationResult,
    CreateAuthIntegrationStatus,
    IntegrationCategory,
    IntegrationConfigKey,
    PlatformType,
    PullRequestState,
} from '@libs/core/domain/enums';
import {
    CommentResult,
    FileChange,
    Repository,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { Commit } from '@libs/core/infrastructure/config/types/general/commit.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { TreeItem } from '@libs/core/infrastructure/config/types/general/tree.type';
import {
    AUTH_INTEGRATION_SERVICE_TOKEN,
    IAuthIntegrationService,
} from '@libs/integrations/domain/authIntegrations/contracts/auth-integration.service.contracts';
import {
    BitbucketAuthDetail,
    isDataCenterAuth,
} from '@libs/integrations/domain/authIntegrations/types/bitbucket-auth-detail.type';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import { IntegrationConfigEntity } from '@libs/integrations/domain/integrationConfigs/entities/integration-config.entity';
import {
    IIntegrationService,
    INTEGRATION_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrations/contracts/integration.service.contracts';
import { IntegrationEntity } from '@libs/integrations/domain/integrations/entities/integration.entity';
import { MCPManagerService } from '@libs/mcp-server/services/mcp-manager.service';
import {
    CodeManagementConnectionStatus,
    PullRequestFileChange,
} from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';
import type {
    ReadCommentParams,
    StoredComment,
} from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';

import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';
import { ICodeManagementService } from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';
import { GitCloneParams } from '@libs/platform/domain/platformIntegrations/types/codeManagement/gitCloneParams.type';
import {
    CodeManagementIssue,
    GetIssueParams,
    ListIssuesParams,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/issues.type';
import {
    CheckEvidence,
    CheckEvidenceConclusion,
    GetCheckEvidenceParams,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/checkEvidence.type';
import {
    OneSentenceSummaryItem,
    PullRequest,
    PullRequestAuthor,
    PullRequestCodeReviewTime,
    PullRequestFile,
    PullRequestReviewComment,
    PullRequestReviewState,
    PullRequestsWithChangesRequested,
    PullRequestWithFiles,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import { Repositories } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositories.type';
import { RepositoryFile } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositoryFile.type';
import {
    isDeniedStatus,
    RepositoryAccessDiagnosis,
    providerErrorStatus,
    summarizeProviderError,
    UNKNOWN_REPOSITORY_ACCESS,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositoryAccessDiagnosis.type';
import { AuthorContribution } from '@libs/platformData/domain/pullRequests/interfaces/authorContributor.interface';
import { IRepository } from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import {
    BadRequestException,
    ConflictException,
    HttpException,
    HttpStatus,
    Inject,
    Injectable,
} from '@nestjs/common';

/**
 * Who a credential belongs to, carried on the auth detail so the fetch hook,
 * which only sees the request, can tag its rate-limit logs.
 */
const LOG_CONTEXT = Symbol('bitbucketLogContext');
type FetchLogContext = {
    organizationId?: string;
    teamId?: string;
    // Someone is waiting on a screen: see INTERACTIVE_429_WAIT_MS.
    interactive?: boolean;
};
import { ConfigService } from '@nestjs/config';
import { APIClient, Bitbucket, Schema } from 'bitbucket';
import { Response as BitbucketResponse } from 'bitbucket/src/request/types';
import { v4 } from 'uuid';
import {
    buildDefaultSourceBranchName,
    DEFAULT_COMMIT_MESSAGE,
    DEFAULT_PR_TITLE,
    EMPTY_REPO_DEFAULT_BRANCH,
    EMPTY_REPO_SEED_COMMIT_MESSAGE,
    EMPTY_REPO_SEED_CONTENT,
    EMPTY_REPO_SEED_PATH,
} from '../code-management-defaults.constants';
import { formatBitbucketSuggestionBody } from '@libs/common/utils/codeManagement/bitbucket-suggestion-comment';
import { attachRepliesToComments } from './bitbucket-comment-threads';
import { answeredThreadRootIds } from '@libs/common/utils/codeManagement/answered-review-threads';
import {
    getTranslationsForLanguageByCategory,
    TranslationsCategory,
} from '@libs/common/utils/translations/translations';
import { LanguageValue } from '@libs/core/domain/enums/language-parameter.enum';
import { listingFailed } from '../repository-listing';
import {
    failWebhookSetupForAll,
    runWebhookSetup,
    webhookSetupReachedEveryRepository,
    WebhookSetupResult,
} from '../webhook-setup/webhook-setup';
import { recordWebhookSetupOutcome } from '../webhook-setup/webhook-setup-failures.service';
import {
    logIntegrationLinkFailure,
    toIntegrationLinkError,
} from '../integration-link-error';

/** Bound on the pages `readAllPages` follows before calling a read incomplete. */
const MAX_PAGES = 200;

@Injectable()
export class BitbucketCloudService implements Omit<
    ICodeManagementService,
    | 'getOrganizations'
    | 'getListOfValidReviews'
    | 'getUserByEmailOrName'
    | 'getPullRequestReviewThreads'
    | 'getUserById'
    | 'getDataForCalculateDeployFrequency'
    | 'getCommitsByReleaseMode'
    | 'getAuthenticationOAuthToken'
    | 'formatCodeBlock'
    | 'getListOfCriticalIssues'
    | 'getCriticalIssuesSummaryArray'
    | 'findTeamAndOrganizationIdByConfigKey'
    | 'countReactions'
    | 'formatReviewCommentBody'
    | 'getWorkflows'
    | 'addReactionToPR'
    | 'addReactionToComment'
    | 'removeReactionsFromPR'
    | 'removeReactionsFromComment'
    | 'minimizeComment'
> {
    private readonly logger = createLogger(BitbucketCloudService.name);

    /**
     * Resolved head commit per (repo, ref), so reading N files costs N+1 API
     * calls instead of 2N.
     *
     * `getRepositoryContentFile` resolved the branch's commit with
     * `repositories.listCommits` before every single `source.read` — same
     * repo, same ref, same answer, once per file. A 200-file pull request
     * spent 400 calls where 201 were needed, and Bitbucket answered
     * `429 Too Many Requests`: 67 of them in three hours of production, all
     * concentrated on this one method, which is the shape of a loop without
     * spacing rather than of an abusive tenant.
     *
     * A short TTL is the whole point — long enough to cover one review's file
     * fan-out, short enough that a push landing mid-review is picked up by the
     * next one. Capped so a long-lived worker cannot grow it without bound.
     */
    private readonly headCommitMemo = new Map<
        string,
        { hash: string; at: number }
    >();
    private static readonly HEAD_COMMIT_TTL_MS = 60_000;
    private static readonly HEAD_COMMIT_MEMO_MAX = 500;

    private rememberHeadCommit(key: string, hash: string): void {
        if (
            this.headCommitMemo.size >=
            BitbucketCloudService.HEAD_COMMIT_MEMO_MAX
        ) {
            // Drop the oldest insertion; Map preserves insertion order.
            const oldest = this.headCommitMemo.keys().next().value;
            if (oldest !== undefined) this.headCommitMemo.delete(oldest);
        }
        this.headCommitMemo.set(key, { hash, at: Date.now() });
    }

    private recallHeadCommit(key: string): string | undefined {
        const hit = this.headCommitMemo.get(key);
        if (!hit) return undefined;
        if (Date.now() - hit.at > BitbucketCloudService.HEAD_COMMIT_TTL_MS) {
            this.headCommitMemo.delete(key);
            return undefined;
        }
        return hit.hash;
    }

    constructor(
        @Inject(INTEGRATION_SERVICE_TOKEN)
        private readonly integrationService: IIntegrationService,

        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,

        @Inject(AUTH_INTEGRATION_SERVICE_TOKEN)
        private readonly authIntegrationService: IAuthIntegrationService,

        private readonly configService: ConfigService,
        private readonly mcpManagerService?: MCPManagerService,
    ) {}

    async findRepositoryByName(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        name: string;
    }) {
        const { organizationAndTeamData, name } = params;

        try {
            const repositories = await this.getRepositories({
                organizationAndTeamData: organizationAndTeamData,
            });

            const wanted = name.trim().toLowerCase();
            const repository = repositories.find(
                (repo) =>
                    repo.name.toLowerCase() === wanted ||
                    repo.full_name?.toLowerCase() === wanted ||
                    `${repo.organizationName}/${repo.name}`.toLowerCase() ===
                        wanted,
            );

            if (!repository) {
                return null;
            }

            return {
                id: repository.id,
                name: repository.name,
                fullName: `${repository.organizationName}/${repository.name}`,
                url: repository.http_url,
                organizationName: repository.organizationName,
                defaultBranch: repository.default_branch,
                visibility: repository.visibility,
                workspaceId: repository.workspaceId,
                project: repository.project,
            };
        } catch (error) {
            this.logger.error({
                message: 'Error finding repository by name in Bitbucket',
                context: BitbucketCloudService.name,
                error,
                metadata: { params },
            });
            throw new BadRequestException(error);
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

            const bitbucketAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!bitbucketAuthDetail) {
                throw new BadRequestException(
                    'Failed to get Bitbucket authentication details',
                );
            }

            const bitbucketAPI = this.instanceBitbucketApi(bitbucketAuthDetail);

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            if (!workspace) {
                throw new BadRequestException(
                    'Failed to get workspace from repository',
                );
            }

            // An empty repository has no default-branch ref yet, so branch
            // creation and the PR below fail. Seed an initial commit so the
            // base branch exists. No-op when the branch is already there.
            await this.ensureBaseBranchExists({
                bitbucketAPI,
                workspace,
                repositoryId: repository.id,
                baseBranch: resolvedBaseBranch,
                author,
            });

            const uploadResult = await this.uploadFiles({
                organizationAndTeamData,
                branchName: resolvedSourceBranch,
                baseBranch: resolvedBaseBranch,
                repository,
                files,
                message: resolvedCommitMessage,
                author,
            });

            if (!uploadResult) {
                throw new BadRequestException(
                    'Failed to upload files to Bitbucket',
                );
            }

            const pr = await bitbucketAPI.pullrequests.create({
                workspace: `{${workspace}}`,
                repo_slug: `{${repository.id}}`,
                // @ts-expect-error: library type definition is incorrect for the body of this endpoint
                _body: {
                    title: resolvedTitle,
                    summary: {
                        raw: description,
                    },
                    source: {
                        branch: {
                            name: resolvedSourceBranch,
                        },
                    },
                    destination: {
                        branch: {
                            name: resolvedTargetBranch,
                        },
                    },
                },
            });

            return {
                id: pr.data.id.toString(),
                number: pr.data.id,
                title: pr.data.title,
                prURL: pr.data.links.html.href,
            };
        } catch (error) {
            this.logger.error({
                message: 'Error creating pull request with files in Bitbucket',
                context: BitbucketCloudService.name,
                error,
                metadata: { params },
            });
            throw new BadRequestException(error);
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

            const bitbucketAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!bitbucketAuthDetail) {
                throw new BadRequestException(
                    'Failed to get Bitbucket authentication details',
                );
            }

            const bitbucketAPI = this.instanceBitbucketApi(bitbucketAuthDetail);

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            if (!workspace) {
                throw new BadRequestException(
                    'Failed to get workspace from repository',
                );
            }

            const branchAlreadyExists =
                resolvedBranchName === resolvedBaseBranch
                    ? true
                    : await this.checkBitbucketBranchExists({
                          bitbucketAPI,
                          workspace,
                          repositoryId: repository.id,
                          branchName: resolvedBranchName,
                      });

            const baseBranchHead =
                !branchAlreadyExists &&
                resolvedBranchName !== resolvedBaseBranch
                    ? await this.getBitbucketBranchHeadHash({
                          bitbucketAPI,
                          workspace,
                          repositoryId: repository.id,
                          branchName: resolvedBaseBranch,
                      })
                    : null;

            if (
                !branchAlreadyExists &&
                resolvedBranchName !== resolvedBaseBranch &&
                !baseBranchHead
            ) {
                throw new BadRequestException(
                    `Base branch "${resolvedBaseBranch}" not found.`,
                );
            }

            const form = new FormData();

            form.append('branch', resolvedBranchName);
            form.append('message', resolvedMessage);

            if (!branchAlreadyExists && baseBranchHead) {
                form.append('parents', baseBranchHead);
            }

            if (
                bitbucketAuthDetail.authMode === AuthMode.TOKEN &&
                author?.name
            ) {
                form.append(
                    'author',
                    `${author.name} <${author.email || 'kody@kodus.io'}>`,
                );
            }

            files.forEach((file) => {
                const operation = file.operation || 'upsert';
                const repoPath = file.path.startsWith('/')
                    ? file.path
                    : `/${file.path}`;

                if (operation === 'delete') {
                    form.append('files', repoPath);
                    return;
                }

                if (typeof file.content !== 'string') {
                    throw new Error(
                        `File content is required for upsert operation: ${file.path}`,
                    );
                }

                form.append(repoPath, file.content);
            });

            await bitbucketAPI.source.createFileCommit({
                workspace: `{${workspace}}`,
                repo_slug: `{${repository.id}}`,
                _body: form,
            });

            return true;
        } catch (error) {
            this.logger.error({
                message: 'Error uploading files to Bitbucket',
                context: BitbucketCloudService.name,
                error,
                metadata: { params },
            });

            return false;
        }
    }

    private async checkBitbucketBranchExists(params: {
        bitbucketAPI: any;
        workspace: string;
        repositoryId: string;
        branchName: string;
    }): Promise<boolean> {
        const head = await this.getBitbucketBranchHeadHash(params);
        return Boolean(head);
    }

    // Seeds an empty repository with an initial commit so the base branch
    // exists for the branch + PR flow. A no-op when the branch already exists.
    private async ensureBaseBranchExists(params: {
        bitbucketAPI: any;
        workspace: string;
        repositoryId: string;
        baseBranch: string;
        author?: { name: string; email?: string };
    }): Promise<void> {
        const { bitbucketAPI, workspace, repositoryId, baseBranch, author } =
            params;

        const exists = await this.checkBitbucketBranchExists({
            bitbucketAPI,
            workspace,
            repositoryId,
            branchName: baseBranch,
        });
        if (exists) {
            return;
        }

        // Committing to /src with a `branch` and no `parents` creates the
        // first commit on an empty repository.
        const form = new FormData();
        form.append('branch', baseBranch);
        form.append('message', EMPTY_REPO_SEED_COMMIT_MESSAGE);
        if (author?.name) {
            form.append(
                'author',
                `${author.name} <${author.email || 'kody@kodus.io'}>`,
            );
        }
        form.append(`/${EMPTY_REPO_SEED_PATH}`, EMPTY_REPO_SEED_CONTENT);

        await bitbucketAPI.source.createFileCommit({
            workspace: `{${workspace}}`,
            repo_slug: `{${repositoryId}}`,
            _body: form,
        });

        this.logger.log({
            message:
                'Seeded empty Bitbucket repository with an initial commit for centralized config',
            context: BitbucketCloudService.name,
            metadata: { repositoryId, baseBranch },
        });
    }

    private async getBitbucketBranchHeadHash(params: {
        bitbucketAPI: any;
        workspace: string;
        repositoryId: string;
        branchName: string;
    }): Promise<string | null> {
        try {
            const commitsResponse = await params.bitbucketAPI.commits.list({
                repo_slug: `{${params.repositoryId}}`,
                workspace: `{${params.workspace}}`,
                include: params.branchName,
                pagelen: 1,
            });

            const commit = commitsResponse?.data?.values?.[0];
            return typeof commit?.hash === 'string' ? commit.hash : null;
        } catch (error) {
            if (this.isBitbucketBranchNotFoundError(error)) {
                return null;
            }

            throw error;
        }
    }

    private isBitbucketBranchNotFoundError(error: unknown): boolean {
        const candidate = error as
            | {
                  status?: number;
                  message?: string;
                  response?: {
                      status?: number;
                      data?: { error?: { message?: string } };
                  };
              }
            | undefined;

        const status = candidate?.status || candidate?.response?.status;
        const message =
            candidate?.response?.data?.error?.message ||
            candidate?.message ||
            '';

        const normalizedMessage = message.toLowerCase();

        return (
            status === 404 ||
            normalizedMessage.includes('not found') ||
            normalizedMessage.includes('unknown revision') ||
            normalizedMessage.includes('invalid branch')
        );
    }

    async getPullRequestAuthors(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<PullRequestAuthor[]> {
        try {
            const startDate = new Date();
            const endDate = new Date(startDate);
            endDate.setDate(startDate.getDate() - 60);

            // Use optimized method that limits PRs per repository for better performance
            const pullRequests = await this.getPullRequestsForAuthors({
                organizationAndTeamData: params.organizationAndTeamData,
                filters: {
                    startDate: endDate, // Reversing the dates to fetch the last 15 days
                    endDate: startDate,
                },
                limitPerRepo: 100, // Limit to 100 most recent PRs per repository
            });

            // Group the PRs by author and count the contributions
            const authorContributions = pullRequests.reduce<
                Record<string, AuthorContribution>
            >((acc, pr) => {
                const authorId = pr.user.id;
                const authorName = pr.user.name || pr.user.login || pr.user.id;

                if (!authorId) {
                    this.logger.warn({
                        message: 'Skipping PR with missing author ID',
                        context: BitbucketCloudService.name,
                        metadata: {
                            organizationAndTeamData:
                                params?.organizationAndTeamData,
                            pullRequest: pr?.number,
                        },
                    });
                    return acc;
                }

                if (!acc[authorId]) {
                    acc[authorId] = {
                        id: authorId,
                        name: authorName,
                        contributions: 0,
                    };
                }

                acc[authorId].contributions++;
                return acc;
            }, {});

            // Convert to array and sort by number of contributions
            const sortedAuthors = Object.values<AuthorContribution>(
                authorContributions,
            ).sort((a, b) => a.name.localeCompare(b.name));

            return sortedAuthors.map((author) => ({
                id: this.sanitizeUUID(author.id.toString()),
                name: author.name,
                type: 'user',
            }));
        } catch (error) {
            this.logger.error({
                message: 'Error fetching pull request authors',
                context: BitbucketCloudService.name,
                error,
                metadata: {
                    organizationAndTeamData: params?.organizationAndTeamData,
                },
            });
            throw error;
        }
    }

    async getPullRequestsWithChangesRequested(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
    }): Promise<PullRequestsWithChangesRequested[] | null> {
        try {
            const { organizationAndTeamData, repository } = params;

            const bitbucketAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!bitbucketAuthDetail) {
                return null;
            }

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            if (!workspace) {
                return null;
            }

            const bitbucketAPI = this.instanceBitbucketApi(bitbucketAuthDetail);

            // takes a while
            const activities: any[] = await bitbucketAPI.pullrequests
                .listActivitiesForRepo({
                    repo_slug: `{${repository.id}}`,
                    workspace: `{${workspace}}`,
                    pagelen: 50,
                })
                .then((res) => this.getPaginatedResults(bitbucketAPI, res));

            return activities
                .filter((activity) => activity.changes_requested)
                .map((filteredActivity) => ({
                    title: filteredActivity.pull_request.title ?? '',
                    number: filteredActivity.pull_request.id,
                    reviewDecision: PullRequestReviewState.CHANGES_REQUESTED,
                    date: new Date(filteredActivity.changes_requested.date),
                }))
                .sort((a, b) => a.date.getTime() - b.date.getTime())
                .map(({ date, ...rest }) => rest);
        } catch (error) {
            this.logger.error({
                message: 'Error to get pull requests with changes requested',
                context: BitbucketCloudService.name,
                serviceName:
                    'BitbucketCloudService getPullRequestsWithChangesRequested',
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
    }

    async getCloneParams(params: {
        repository: Pick<
            Repository,
            'id' | 'defaultBranch' | 'fullName' | 'name'
        >;
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<GitCloneParams> {
        try {
            const bitbucketAuthDetail = await this.getAuthDetails(
                params.organizationAndTeamData,
            );

            // getAuthDetails spreads the lookup and defaults authMode, so it is
            // always truthy — a plain `!bitbucketAuthDetail` check never fires
            // for an organization with no Bitbucket integration. Assert on the
            // auth material instead: without it we would hand back a
            // bitbucket.org clone URL carrying an empty token (same failure as
            // #1541).
            if (!bitbucketAuthDetail?.appPassword) {
                throw new BadRequestException('Installation not found');
            }
            const fullBitbucketUrl = `https://bitbucket.org/${params?.repository?.fullName}`;

            return {
                organizationId: params?.organizationAndTeamData?.organizationId,
                repositoryId: params?.repository?.id,
                repositoryName: params?.repository?.name,
                url: fullBitbucketUrl,
                branch: params?.repository?.defaultBranch,
                provider: PlatformType.BITBUCKET,
                auth: {
                    username: bitbucketAuthDetail.username,
                    type: bitbucketAuthDetail.authMode,
                    token: decrypt(bitbucketAuthDetail.appPassword),
                },
            };
        } catch (error) {
            this.logger.error({
                message: `Failed to clone repository ${params?.repository?.fullName} from Bitbucket`,
                context: BitbucketCloudService.name,
                error: error.message,
                metadata: params,
            });
            return null;
        }
    }

    /**
     * Retrieves pull requests from Bitbucket based on the provided parameters.
     * @param params - The parameters for fetching pull requests.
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
                        'Organization ID is required to fetch pull requests',
                    context: BitbucketCloudService.name,
                    metadata: params,
                });

                return [];
            }

            const bitbucketAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const allRepositories = <Repositories[]>(
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                )
            );

            if (
                !bitbucketAuthDetail ||
                !allRepositories ||
                allRepositories.length === 0
            ) {
                this.logger.warn({
                    message: 'Bitbucket auth details or repositories not found',
                    context: BitbucketCloudService.name,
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
                        context: BitbucketCloudService.name,
                        metadata: params,
                    });

                    return [];
                }
                reposToProcess = [foundRepo];
            }

            const bitbucketAPI = this.instanceBitbucketApi(bitbucketAuthDetail);

            const promises = reposToProcess.map((r) =>
                this.getPullRequestsByRepo({
                    bitbucketAPI,
                    repo: r,
                    filters,
                }),
            );

            const results = await Promise.all(promises);
            const rawPullRequests = results.flat();

            return rawPullRequests.map((rawPr) =>
                this.transformPullRequest(rawPr, organizationAndTeamData),
            );
        } catch (error) {
            this.logger.error({
                message: 'Error fetching pull requests from Bitbucket',
                context: BitbucketCloudService.name,
                error,
                metadata: params,
            });
            return [];
        }
    }

    /**
     * Retrieves pull requests from Bitbucket with optimization for author discovery.
     * Limits the number of PRs fetched per repository to improve performance.
     * @param params - The parameters for fetching pull requests.
     * @param params.organizationAndTeamData - The organization and team data.
     * @param params.repository - Optional filter for a specific repository name.
     * @param params.filters - Optional filters for dates, state, author, and branch.
     * @param params.limitPerRepo - Maximum number of PRs to fetch per repository (default: 100).
     * @returns A promise that resolves to an array of transformed PullRequest objects.
     */
    async getPullRequestsForAuthors(params: {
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
        limitPerRepo?: number;
    }): Promise<PullRequest[]> {
        const {
            organizationAndTeamData,
            repository,
            filters = {},
            limitPerRepo = 100,
        } = params;

        try {
            if (!organizationAndTeamData.organizationId) {
                this.logger.warn({
                    message:
                        'Organization ID is required to fetch pull requests',
                    context: BitbucketCloudService.name,
                    metadata: params,
                });

                return [];
            }

            const bitbucketAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const allRepositories = <Repositories[]>(
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                )
            );

            if (
                !bitbucketAuthDetail ||
                !allRepositories ||
                allRepositories.length === 0
            ) {
                this.logger.warn({
                    message: 'Bitbucket auth details or repositories not found',
                    context: BitbucketCloudService.name,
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
                        context: BitbucketCloudService.name,
                        metadata: params,
                    });

                    return [];
                }
                reposToProcess = [foundRepo];
            }

            const bitbucketAPI = this.instanceBitbucketApi(bitbucketAuthDetail);

            const promises = reposToProcess.map((r) =>
                this.getPullRequestsByRepoForAuthors({
                    bitbucketAPI,
                    repo: r,
                    filters,
                    limit: limitPerRepo,
                }),
            );

            const results = await Promise.all(promises);
            const rawPullRequests = results.flat();

            return rawPullRequests.map((rawPr) =>
                this.transformPullRequest(rawPr, organizationAndTeamData),
            );
        } catch (error) {
            this.logger.error({
                message:
                    'Error fetching pull requests for authors from Bitbucket',
                context: BitbucketCloudService.name,
                error,
                metadata: params,
            });
            return [];
        }
    }

    /**
     * Retrieves pull requests from a specific Bitbucket repository.
     * @param params - The parameters for fetching, including the API instance, repository object, and filters.
     * @returns A promise that resolves to an array of raw pull request data.
     */
    private async getPullRequestsByRepo(params: {
        bitbucketAPI: InstanceType<typeof Bitbucket>;
        repo: Repositories;
        filters?: {
            startDate?: Date;
            endDate?: Date;
            state?: PullRequestState;
            author?: string;
            branch?: string;
        };
    }): Promise<Schema.Pullrequest[]> {
        const { bitbucketAPI, repo, filters = {} } = params;
        const { startDate, endDate, state, author, branch } = filters;

        // see https://github.com/MunifTanjim/node-bitbucket/issues/74
        bitbucketAPI.pullrequests.list =
            // @ts-expect-error: defaults property is missing in the library type definition
            bitbucketAPI.pullrequests.list.defaults({
                request: {
                    validate: {
                        state: {
                            enum: undefined,
                            type: 'array',
                            items: {
                                enum: [
                                    'OPEN',
                                    'DECLINED',
                                    'MERGED',
                                    'SUPERSEDED',
                                ],
                                type: 'string',
                            },
                        },
                    },
                },
            });

        const response = await bitbucketAPI.pullrequests.list({
            repo_slug: `{${repo.id}}`,
            workspace: `{${repo.workspaceId}}`,
            // @ts-expect-error: state property type mismatch in library definition
            state: state
                ? this._prStateMapReversed.get(state)
                : this._prStateMapReversed.get(PullRequestState.ALL), // get all states if not specified
            sort: '-created_on', // Sort by creation date, descending
            fields: '+values.participants,+values.reviewers,+values.draft',
        });

        // PRs come back sorted `-created_on` (newest first), so once a page's
        // oldest PR predates startDate every later page is older still — stop
        // paging there instead of walking the entire PR history. The boundary
        // page still mixes in- and out-of-window PRs, so startDate is also
        // enforced in the filter below.
        const pullRequests = await this.getPaginatedResults(
            bitbucketAPI,
            response,
            {
                stopAfterPage: (page) => {
                    if (!startDate || !page.length) {
                        return false;
                    }
                    const oldest = page[page.length - 1];
                    return oldest?.created_on
                        ? new Date(oldest.created_on) < startDate
                        : false;
                },
            },
        );

        return pullRequests.filter((pr) => {
            let isValid = true;

            if (isValid && startDate) {
                isValid = new Date(pr.created_on) >= startDate;
            }

            if (isValid && endDate) {
                isValid = new Date(pr.created_on) <= endDate;
            }

            if (isValid && author) {
                isValid =
                    pr?.author?.display_name?.toLowerCase() ===
                    author.toLowerCase();
            }

            if (isValid && branch) {
                isValid =
                    pr.destination?.branch?.name?.toLowerCase() ===
                    branch.toLowerCase();
            }

            return isValid;
        });
    }

    /**
     * Retrieves pull requests from a specific Bitbucket repository with a limit for optimization.
     * Used specifically for scenarios where we only need recent data (like authors).
     * @param params - The parameters for fetching, including the API instance, repository object, and filters.
     * @param limit - Maximum number of pull requests to fetch per repository.
     * @returns A promise that resolves to an array of raw pull request data (limited).
     */
    private async getPullRequestsByRepoForAuthors(params: {
        bitbucketAPI: InstanceType<typeof Bitbucket>;
        repo: Repositories;
        filters?: {
            startDate?: Date;
            endDate?: Date;
            state?: PullRequestState;
            author?: string;
            branch?: string;
        };
        limit?: number;
    }): Promise<Schema.Pullrequest[]> {
        const { bitbucketAPI, repo, filters = {}, limit = 100 } = params;
        const { startDate, endDate, state, author, branch } = filters;

        // see https://github.com/MunifTanjim/node-bitbucket/issues/74
        bitbucketAPI.pullrequests.list =
            // @ts-expect-error: defaults property is missing in the library type definition
            bitbucketAPI.pullrequests.list.defaults({
                request: {
                    validate: {
                        state: {
                            enum: undefined,
                            type: 'array',
                            items: {
                                enum: [
                                    'OPEN',
                                    'DECLINED',
                                    'MERGED',
                                    'SUPERSEDED',
                                ],
                                type: 'string',
                            },
                        },
                    },
                },
            });

        const response = await bitbucketAPI.pullrequests.list({
            repo_slug: `{${repo.id}}`,
            workspace: `{${repo.workspaceId}}`,
            // @ts-expect-error: state property type mismatch in library definition
            state: state
                ? this._prStateMapReversed.get(state)
                : this._prStateMapReversed.get(PullRequestState.ALL), // get all states if not specified
            sort: '-created_on', // Sort by creation date, descending
            fields: '+values.participants,+values.reviewers,+values.draft',
            pagelen: 50,
        });

        // Newest first, so a page whose oldest PR predates startDate ends the
        // window: later pages are older still. startDate is also enforced in
        // the filter below for the boundary page.
        const pullRequests = await this.getPaginatedResults(
            bitbucketAPI,
            response,
            {
                limit,
                stopAfterPage: (page) => {
                    if (!startDate || !page.length) {
                        return false;
                    }
                    const oldest = page[page.length - 1];
                    return oldest?.created_on
                        ? new Date(oldest.created_on) < startDate
                        : false;
                },
            },
        );

        return pullRequests.filter((pr) => {
            let isValid = true;

            if (isValid && startDate) {
                isValid = new Date(pr.created_on) >= startDate;
            }

            if (isValid && endDate) {
                isValid = new Date(pr.created_on) <= endDate;
            }

            if (isValid && author) {
                isValid =
                    pr?.author?.display_name?.toLowerCase() ===
                    author.toLowerCase();
            }

            if (isValid && branch) {
                isValid =
                    pr.destination?.branch?.name?.toLowerCase() ===
                    branch.toLowerCase();
            }

            return isValid;
        });
    }

    async getPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        stateOnly?: boolean;
    }): Promise<PullRequest | null> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;

            if (
                !organizationAndTeamData.organizationId ||
                !repository.id ||
                !prNumber
            ) {
                return null;
            }

            const bitbucketAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!bitbucketAuthDetail) {
                return null;
            }

            const bitbucketAPI = this.instanceBitbucketApi(bitbucketAuthDetail);

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            if (!workspace) {
                return null;
            }

            const prDetails = (
                await bitbucketAPI.pullrequests.get({
                    repo_slug: `{${repository.id}}`,
                    workspace: `{${workspace}}`,
                    pull_request_id: prNumber,
                    fields: '+values.participants,+values.reviewers,+values.draft',
                })
            ).data;

            const pr = this.transformPullRequest(
                prDetails,
                organizationAndTeamData,
            );
            if (params.stateOnly) {
                return pr;
            }
            // The PR object abbreviates hashes (12 chars); callers that pin a
            // commit (the Kody Runtime) need the full one.
            for (const side of [pr.head, pr.base]) {
                if (side?.sha && side.repo?.id) {
                    side.sha = await this.resolveFullCommitHash({
                        organizationAndTeamData,
                        repositoryId: String(repository.id),
                        hash: side.sha,
                    });
                }
            }
            return pr;
        } catch (error) {
            this.logger.error({
                message: 'Error to get pull request details',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService getPullRequestDetails',
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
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
                limit?: number;
            };
            interactive?: boolean;
        };
    }): Promise<Repositories[]> {
        try {
            const { organizationAndTeamData } = params;

            const authDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!authDetail) {
                return [];
            }

            const bitbucketAuthDetail = params.options?.interactive
                ? this.withInteractiveFetch(authDetail)
                : authDetail;

            const integration = await this.integrationService.findOne({
                organization: {
                    uuid: organizationAndTeamData.organizationId,
                },
                team: {
                    uuid: organizationAndTeamData.teamId,
                },
                ...connectionScope(organizationAndTeamData),
                platform: PlatformType.BITBUCKET,
            });

            const integrationConfig =
                await this.integrationConfigService.findOne({
                    integration: { uuid: integration?.uuid },
                    configKey: IntegrationConfigKey.REPOSITORIES,
                    team: { uuid: organizationAndTeamData.teamId },
                });

            const bitbucketAPI = this.instanceBitbucketApi(bitbucketAuthDetail);

            const workspaces = await this.listAccessibleWorkspaces({
                username:
                    bitbucketAuthDetail.email ?? bitbucketAuthDetail.username,
                token: decrypt(bitbucketAuthDetail.appPassword),
                logContext: (bitbucketAuthDetail as any)?.[LOG_CONTEXT],
            });

            const workspacesWithRepos = await Promise.all(
                workspaces.map((workspace) =>
                    bitbucketAPI.repositories
                        .list({
                            workspace: `${workspace.uuid}`,
                            pagelen: 50,
                        })
                        .then((res) =>
                            this.getPaginatedResults(bitbucketAPI, res),
                        )
                        .then((res) => ({ workspace, repos: res })),
                ),
            );

            const repositories: Repositories[] = workspacesWithRepos.flatMap(
                ({ workspace, repos }) =>
                    repos.map((repo) =>
                        this.transformRepo(repo, workspace, integrationConfig),
                    ),
            );

            return repositories;
        } catch (error) {
            this.logger.error({
                message: 'Error to get repositories',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService getRepositories',
                error: error,
                metadata: {
                    params,
                },
            });
            if (is429Error(error)) {
                throw new HttpException(
                    'Bitbucket is rate limiting this account. Try again in a few minutes.',
                    HttpStatus.TOO_MANY_REQUESTS,
                );
            }
            throw new BadRequestException(error);
        }
    }

    private withInteractiveFetch(
        authDetail: BitbucketAuthDetail,
    ): BitbucketAuthDetail {
        const copy = { ...authDetail };
        Object.defineProperty(copy, LOG_CONTEXT, {
            value: {
                ...(authDetail as any)?.[LOG_CONTEXT],
                interactive: true,
            } satisfies FetchLogContext,
            enumerable: false,
        });
        return copy;
    }

    private transformRepo(
        repo: Schema.Repository,
        workspace: Schema.Workspace,
        integrationConfig: IntegrationConfigEntity,
    ): Repositories {
        const { uuid, name, links, is_private, mainbranch, project } = repo;
        const { slug, uuid: workspaceUuid } = workspace;

        return {
            id: this.sanitizeUUID(uuid),
            name: name ?? '',
            http_url: links?.html?.href ?? '',
            avatar_url: links?.avatar?.href ?? '',
            organizationName: slug ?? '',
            visibility: is_private ? 'private' : 'public',
            selected:
                integrationConfig?.configValue?.some(
                    (repository) => repository?.name === name,
                ) ?? false,
            default_branch: mainbranch?.name ?? '',
            workspaceId: this.sanitizeUUID(workspaceUuid),
            project: {
                id: this.sanitizeUUID(project?.uuid),
                name: project?.name ?? '',
            },
            lastActivityAt: repo?.updated_on || repo?.created_on,
            archived: false,
            fork: Boolean(repo?.parent),
            mirror: false,
        };
    }

    async getListMembers(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        // Fail instead of answering a partial list. For callers that revoke
        // on absence (the seat prune): authors come from stored PRs and keep
        // working while Bitbucket is down, so a partial member list would
        // read as "left the workspace".
        requireComplete?: boolean;
    }): Promise<{ name: string; id: string | number }[]> {
        try {
            const { organizationAndTeamData } = params;

            const bitbucketAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!bitbucketAuthDetail) {
                if (params.requireComplete) {
                    throw new Error('Bitbucket credentials unavailable');
                }
                return [];
            }

            const repositories = <Repositories[]>(
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                )
            );

            if (!repositories?.length) {
                if (params.requireComplete) {
                    throw new Error('No Bitbucket repositories configured');
                }
                return [];
            }

            const bitbucketAPI = this.instanceBitbucketApi(bitbucketAuthDetail);

            const workspaceIdentifiers = Array.from(
                new Set(
                    repositories
                        .map((repo) => {
                            if (repo.organizationName) {
                                return repo.organizationName;
                            }

                            if (repo.workspaceId) {
                                return `{${repo.workspaceId}}`;
                            }

                            return null;
                        })
                        .filter(
                            (workspace): workspace is string => !!workspace,
                        ),
                ),
            );

            if (!workspaceIdentifiers.length) {
                if (params.requireComplete) {
                    throw new Error(
                        'No Bitbucket workspace to read members from',
                    );
                }
                return [];
            }

            // One unreachable workspace must not blank the whole list — an
            // empty result reads as "nobody belongs here" downstream and
            // leaves every seat unassignable.
            const settledMembers = await Promise.allSettled(
                workspaceIdentifiers.map((workspace) =>
                    bitbucketAPI.workspaces
                        .getMembersForWorkspace({
                            workspace,
                            pagelen: 50,
                        })
                        .then((res) =>
                            this.getPaginatedResults<Schema.WorkspaceMembership>(
                                bitbucketAPI,
                                res,
                            ),
                        ),
                ),
            );

            settledMembers.forEach((result, index) => {
                if (result.status === 'rejected') {
                    this.logger.warn({
                        message: 'Failed to fetch members for workspace',
                        context: BitbucketCloudService.name,
                        error: result.reason,
                        metadata: {
                            workspace: workspaceIdentifiers[index],
                            organizationAndTeamData,
                        },
                    });
                }
            });

            const allMembers = settledMembers
                .filter(
                    (
                        result,
                    ): result is PromiseFulfilledResult<
                        Schema.WorkspaceMembership[]
                    > => result.status === 'fulfilled',
                )
                .map((result) => result.value);

            if (
                params.requireComplete &&
                allMembers.length < settledMembers.length
            ) {
                throw new Error(
                    'Bitbucket workspace members could not all be read',
                );
            }

            const uniqueMembers = new Map<
                string,
                { name: string; id: string; type: string }
            >();

            allMembers.forEach((memberships) => {
                memberships.forEach((membership) => {
                    const memberId = this.sanitizeUUID(
                        membership?.user?.uuid ?? '',
                    );

                    if (!memberId || uniqueMembers.has(memberId)) {
                        return;
                    }

                    const user =
                        (membership?.user as
                            | (Schema.Account & {
                                  nickname?: string;
                                  username?: string;
                              })
                            | undefined) ?? undefined;

                    const displayName =
                        typeof user?.display_name === 'string'
                            ? user.display_name
                            : undefined;
                    const nickname =
                        typeof user?.nickname === 'string'
                            ? user.nickname
                            : undefined;
                    const username =
                        typeof user?.username === 'string'
                            ? user.username
                            : undefined;

                    uniqueMembers.set(memberId, {
                        name: displayName ?? nickname ?? username ?? memberId,
                        id: memberId,
                        type: 'user',
                    });
                });
            });

            return Array.from(uniqueMembers.values());
        } catch (error) {
            this.logger.error({
                message: 'Error to get list members',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService getListMembers',
                error: error,
                metadata: {
                    params,
                },
            });
            if (params.requireComplete) {
                throw error;
            }
            return [];
        }
    }

    async verifyConnection(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<CodeManagementConnectionStatus> {
        try {
            const { organizationAndTeamData } = params;

            if (!organizationAndTeamData.organizationId)
                return {
                    platformName: PlatformType.BITBUCKET,
                    isSetupComplete: false,
                    hasConnection: false,
                    config: {},
                };

            const [bitbucketRepositories, bitbucketOrg] = await Promise.all([
                this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                ),
                // Team-scoped: the router sends a team with no pair here,
                // and it must not read another team's Data Center pair.
                this.integrationService.findOne({
                    organization: {
                        uuid: organizationAndTeamData.organizationId,
                    },
                    team: { uuid: organizationAndTeamData.teamId },
                    ...connectionScope(organizationAndTeamData),
                    status: true,
                    platform: PlatformType.BITBUCKET,
                }),
            ]);

            const hasRepositories = bitbucketRepositories?.length > 0;

            const authMode = bitbucketOrg?.authIntegration?.authDetails
                ?.authMode
                ? bitbucketOrg?.authIntegration?.authDetails?.authMode
                : AuthMode.TOKEN;

            const isSetupComplete =
                hasRepositories &&
                authMode === AuthMode.TOKEN &&
                !!bitbucketOrg?.authIntegration?.authDetails?.appPassword;

            return {
                platformName: PlatformType.BITBUCKET,
                isSetupComplete,
                hasConnection: !!bitbucketOrg,
                config: {
                    hasRepositories: hasRepositories,
                    status: bitbucketRepositories?.installationStatus,
                },
                category: IntegrationCategory.CODE_MANAGEMENT,
            };
        } catch (err) {
            this.logger.error({
                message: 'Error to verify connection',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService verifyConnection',
                error: err,
                metadata: {
                    params,
                },
            });
            throw new BadRequestException(err);
        }
    }

    async getPullRequestsWithFiles(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        filters?: any;
    }): Promise<PullRequestWithFiles[] | null> {
        try {
            const { organizationAndTeamData } = params;

            const filters = params?.filters ?? {};
            const { prStatus = 'OPEN' } = filters;
            const perRepoLimit = Math.min(Math.max(filters?.limit || 5, 1), 10);
            const repoFilter = filters?.repositoryId
                ? new Set([String(filters.repositoryId)])
                : null;
            const useFastPath = Boolean(
                filters?.repositoryId || filters?.limit,
            );

            const stateMap = {
                open: PullRequestState.OPENED.toUpperCase(),
                closed: 'DECLINED',
                merged: PullRequestState.MERGED.toUpperCase(),
            };

            // Normalize the input to lowercase and look it up in the stateMap
            const normalizedStatus =
                stateMap[prStatus.toLowerCase()] || PullRequestState.OPENED; // Default to OPENED if not found

            const { startDate, endDate } = filters?.period || {};

            const bitbucketAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const repositories = <Repositories[]>(
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                )
            );

            if (!bitbucketAuthDetail || !repositories) {
                return null;
            }

            const bitbucketAPI = this.instanceBitbucketApi(bitbucketAuthDetail);

            const reposWithPrs = await Promise.all(
                repositories.map(async (repo) => {
                    if (
                        repoFilter &&
                        !repoFilter.has(String(repo.id)) &&
                        !repoFilter.has(String(repo.name))
                    ) {
                        return { repo, prs: [] };
                    }

                    let prs = await bitbucketAPI.pullrequests
                        .list({
                            repo_slug: `{${repo.id}}`,
                            workspace: `{${repo.workspaceId}}`,
                            state: normalizedStatus,
                            pagelen: 50,
                        })
                        .then((res) =>
                            this.getPaginatedResults(bitbucketAPI, res),
                        );

                    if (startDate && endDate) {
                        const start = new Date(startDate);
                        const end = new Date(endDate);

                        prs = prs.filter((pr) => {
                            const createdOn = new Date(pr.created_on);
                            return createdOn >= start && createdOn <= end;
                        });
                    }

                    if (useFastPath) {
                        prs = prs
                            .sort(
                                (a, b) =>
                                    new Date(b.created_on).getTime() -
                                    new Date(a.created_on).getTime(),
                            )
                            .slice(0, perRepoLimit);
                    }

                    return { repo, prs };
                }),
            );

            const pullRequestsWithFiles: PullRequestWithFiles[] = [];

            await Promise.all(
                reposWithPrs.map(async ({ repo, prs }) => {
                    const prsWithDiffs = await Promise.all(
                        prs.map((pr) => {
                            if (useFastPath && filters?.skipFiles) {
                                return Promise.resolve({ pr, diffs: [] });
                            }

                            return bitbucketAPI.pullrequests
                                .getDiffStat({
                                    pull_request_id: pr.id,
                                    repo_slug: `{${repo.id}}`,
                                    workspace: `{${repo.workspaceId}}`,
                                })
                                .then((res) =>
                                    this.getPaginatedResults<Schema.Diffstat>(
                                        bitbucketAPI,
                                        res,
                                    ),
                                )
                                .then((res) => ({ pr, diffs: res }));
                        }),
                    );

                    const prsWithFiles: PullRequestWithFiles[] =
                        prsWithDiffs.map(({ pr, diffs }) => {
                            const pullRequestFiles: PullRequestFile[] =
                                diffs.map((diff) => ({
                                    additions: diff.lines_added,
                                    changes:
                                        diff.lines_added + diff.lines_removed,
                                    deletions: diff.lines_removed,
                                    status: diff.status,
                                }));

                            return {
                                id: pr.id,
                                pull_number: pr.id,
                                state: pr.state,
                                title: pr.title,
                                repository: {
                                    id: repo.id,
                                    name: repo.name,
                                },
                                pullRequestFiles,
                            };
                        });

                    pullRequestsWithFiles.push(...prsWithFiles);
                }),
            );

            return pullRequestsWithFiles;
        } catch (error) {
            this.logger.error({
                message: 'Error to get pull requests with files',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService getPullRequestsWithFiles',
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
    }

    async getPullRequestsForRTTM(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        filters?: any;
    }): Promise<PullRequestCodeReviewTime[] | null> {
        try {
            const { organizationAndTeamData } = params;

            const filters = params?.filters ?? {};
            const { startDate, endDate } = filters?.period || {};

            const bitbucketAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const repositories = <Repositories[]>(
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                )
            );

            if (!bitbucketAuthDetail || !repositories) {
                return null;
            }

            const bitbucketAPI = this.instanceBitbucketApi(bitbucketAuthDetail);

            const query =
                startDate && endDate
                    ? ` AND updated_on >= ${startDate} AND updated_on <= ${endDate}`
                    : '';

            const mergedPullRequests = await Promise.all(
                repositories.map((repo) =>
                    bitbucketAPI.pullrequests
                        .list({
                            repo_slug: `{${repo.id}}`,
                            workspace: `{${repo.workspaceId}}`,
                            q: `(state = 'MERGED' OR state = 'DECLINED')${query}`,
                            pagelen: 50,
                        })
                        .then((res) =>
                            this.getPaginatedResults(bitbucketAPI, res),
                        ),
                ),
            );

            const formattedPullRequests: PullRequestCodeReviewTime[] =
                mergedPullRequests.flatMap((prs) =>
                    prs.map((pr) => ({
                        id: pr.id,
                        created_at: pr.created_on,
                        closed_at: pr.updated_on,
                    })),
                );

            return formattedPullRequests;
        } catch (error) {
            this.logger.error({
                message: 'Error to get pull requests for RTTM',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService getPullRequestsForRTTM',
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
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
            const bitbucketAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const configuredRepositories = <Repositories[]>(
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                )
            );

            if (
                !bitbucketAuthDetail ||
                !configuredRepositories ||
                configuredRepositories.length === 0
            ) {
                this.logger.warn({
                    message:
                        'Bitbucket auth details or repositories not found.',
                    context: BitbucketCloudService.name,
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
                        context: BitbucketCloudService.name,
                        metadata: params,
                    });
                    return [];
                }
                reposToProcess = [foundRepo];
            }

            const bitbucketAPI = this.instanceBitbucketApi(bitbucketAuthDetail);

            const promises = reposToProcess.map((repo) =>
                this.getCommitsByRepo({
                    bitbucketAPI,
                    workspaceId: repo.workspaceId,
                    repoId: repo.id,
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
                message: 'Error fetching commits from Bitbucket',
                context: BitbucketCloudService.name,
                error: error,
                metadata: params,
            });
            return [];
        }
    }

    /**
     * Fetches and filters commits for a single Bitbucket repository.
     * @param params Parameters including the API client, repo identifiers, and filters.
     * @returns A promise that resolves to an array of raw commit data.
     */
    private async getCommitsByRepo(params: {
        bitbucketAPI: InstanceType<typeof Bitbucket>;
        workspaceId: string;
        repoId: string;
        filters: {
            startDate?: Date;
            endDate?: Date;
            author?: string;
            branch?: string;
        };
    }): Promise<Schema.Commit[]> {
        const { bitbucketAPI, workspaceId, repoId, filters = {} } = params;
        const { startDate, endDate, author, branch } = filters;

        const initialResponse = await bitbucketAPI.commits.list({
            repo_slug: `{${repoId}}`,
            workspace: `{${workspaceId}}`,
            include: branch ? branch : undefined,
        });

        const commits = await this.getPaginatedResults(
            bitbucketAPI,
            initialResponse,
        );

        const filteredCommits = commits.filter((commit) => {
            let isValid = true;

            if (isValid && startDate) {
                isValid = new Date(commit.date) >= new Date(startDate);
            }
            if (isValid && endDate) {
                isValid = new Date(commit.date) <= new Date(endDate);
            }
            if (isValid && author) {
                const [name] = this.extractUsernameEmail(commit.author);
                isValid = name === author;
            }
            return isValid;
        });

        return filteredCommits;
    }

    async getFilesByPullRequestId(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
    }): Promise<FileChange[] | null> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!bitbucketAuthDetails) {
                return null;
            }

            const repo = await this.getRepoById(
                organizationAndTeamData,
                repository.id,
            );

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            const pr = await bitbucketAPI.pullrequests
                .get({
                    pull_request_id: prNumber,
                    repo_slug: `{${repo.id}}`,
                    workspace: `{${repo.workspaceId}}`,
                })
                .then((res) => res.data);

            const prFiles = await bitbucketAPI.pullrequests
                .getDiffStat({
                    pull_request_id: prNumber,
                    repo_slug: `{${repo.id}}`,
                    workspace: `{${repo.workspaceId}}`,
                })
                .then((res) =>
                    this.getPaginatedResults<Schema.Diffstat>(
                        bitbucketAPI,
                        res,
                    ),
                );

            const sourceHash = pr.source?.commit?.hash;
            const destinationHash = pr.destination?.commit?.hash;
            const changedPrFiles = prFiles.filter(
                (file) => file.new?.path || file.old?.path,
            );
            const pathForDiff = (file: Schema.Diffstat) =>
                file.status === 'removed'
                    ? file.old?.path
                    : (file.new?.path ?? file.old?.path);

            // One diff for the whole PR instead of one per file: the per-file
            // fan-out was N parallel requests and Bitbucket answered 429.
            const patches = await this.readPatchesByPath({
                bitbucketAPI,
                repo,
                spec: `${sourceHash}..${destinationHash}`,
                paths: changedPrFiles.map(pathForDiff).filter(Boolean),
                fillMissingPerFile: true,
                logContext: { organizationAndTeamData, prNumber },
            });

            // No file contents here: every caller reads them later through
            // getRepositoryContentFile (the review only for files it keeps),
            // and GitHub's adapter returns none either. Reading them here
            // cost one request per file on a call made several times per
            // review, and that is what kept Bitbucket credentials at 429.
            const prFilesWithDiff = changedPrFiles.map((file) => {
                const diffPath = pathForDiff(file);
                return {
                    ...file,
                    diff: diffPath ? (patches.get(diffPath) ?? null) : null,
                };
            });

            return prFilesWithDiff.map((file) => ({
                filename: file.new?.path ?? file.old?.path,
                previous_filename:
                    file.new?.path && file.old?.path !== file.new.path
                        ? file.old?.path
                        : undefined,
                sha: pr.source?.commit?.hash,
                status: file.status,
                additions: file.lines_added,
                deletions: file.lines_removed,
                changes: file.lines_added + file.lines_removed,
                patch: file.diff,
                blob_url: null,
                content: null,
                contents_url: null,
                raw_url: null,
            }));
        } catch (error) {
            // A rate limit is not a PR without files: let the job retry it
            // with backoff instead of reviewing nothing.
            if (is429Error(error)) throw error;
            this.logger.error({
                message: `Error to get files by pull request id: ${params?.prNumber}`,
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService getFilesByPullRequestId',
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
    }

    async getChangedFilesSinceLastCommit(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
        lastCommit: any;
    }): Promise<FileChange[] | null> {
        const { organizationAndTeamData, repository, prNumber, lastCommit } =
            params;

        try {
            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!bitbucketAuthDetails) return null;

            const repo = await this.getRepoById(
                organizationAndTeamData,
                repository.id,
            );
            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            // 🔍 Pega o estado atual do PR
            const pr = await bitbucketAPI.pullrequests
                .get({
                    pull_request_id: prNumber,
                    repo_slug: `{${repo.id}}`,
                    workspace: `{${repo.workspaceId}}`,
                })
                .then((res) => res.data);

            // 📄 Lista todos os arquivos tocados no PR até agora
            const diffstat = await bitbucketAPI.pullrequests
                .getDiffStat({
                    pull_request_id: prNumber,
                    repo_slug: `{${repo.id}}`,
                    workspace: `{${repo.workspaceId}}`,
                })
                .then((res) =>
                    this.readAllPages<Schema.Diffstat>(bitbucketAPI, res),
                );
            // A list cut short would leave PR files out as if unchanged (#2268).
            if (!diffstat.complete) {
                this.logger.warn({
                    message: `Diffstat of PR#${prNumber} was not read in full`,
                    context: BitbucketCloudService.name,
                    metadata: {
                        organizationId: organizationAndTeamData?.organizationId,
                        repositoryId: repository?.id,
                        prNumber,
                        filesRead: diffstat.values.length,
                        reason: 'diff_incomplete',
                    },
                });
                return null;
            }
            const allFilesInPR = diffstat.values;

            // One diff since the last reviewed commit instead of one per file.
            // A file missing from it did not change since that commit. Both
            // sides of each entry are listed: a deletion is keyed by its old
            // path, and must not look like a parse mismatch.
            const patches = await this.readPatchesByPath({
                bitbucketAPI,
                repo,
                spec: `${pr.source?.commit?.hash}..${lastCommit.sha}`,
                paths: [
                    ...new Set(
                        allFilesInPR
                            .flatMap((file) => [file.new?.path, file.old?.path])
                            .filter(Boolean),
                    ),
                ],
                fillMissingPerFile: false,
                logContext: { organizationAndTeamData, prNumber },
            });

            // No contents, same as getFilesByPullRequestId: the caller
            // (PullRequestHandlerService) reads them per kept file.
            const changedFiles = allFilesInPR.map((file) => {
                const path = file.new?.path;
                if (!path || !patches.has(path)) return null;
                // null: its diff could not be read. Kept, so a failed read
                // never passes for an unchanged file.
                const diff = patches.get(path);
                if (diff !== null && !diff.trim()) return null;

                return {
                    filename: path,
                    sha: pr.source?.commit?.hash,
                    status: file.status,
                    additions: file.lines_added,
                    deletions: file.lines_removed,
                    changes: file.lines_added + file.lines_removed,
                    patch: diff,
                    blob_url: null,
                    content: null,
                    contents_url: null,
                    raw_url: null,
                };
            });

            return changedFiles.filter(Boolean);
        } catch (error) {
            if (is429Error(error)) throw error;
            this.logger.error({
                message:
                    'Error to get incremental changed files since last commit',
                context: BitbucketCloudService.name,
                serviceName: 'getIncrementalChangedFilesSinceLastCommit',
                error,
                metadata: { params },
            });
            return null;
        }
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
            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!bitbucketAuthDetails) return null;

            const repo = await this.getRepoById(
                organizationAndTeamData,
                repository.id,
            );
            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            // The destination the review saw, when known: the PR's live one
            // moves when its target branch is rewritten, as a stacked PR's
            // lower branch is (#2872).
            const destination =
                baseSha ||
                (await bitbucketAPI.pullrequests
                    .get({
                        pull_request_id: prNumber,
                        repo_slug: `{${repo.id}}`,
                        workspace: `{${repo.workspaceId}}`,
                    })
                    .then((res) => res.data?.destination?.commit?.hash));
            if (!destination) {
                throw new Error('PR has no destination commit');
            }

            // `head..destination` is a topic diff: from their merge base to
            // `head`, the same spec the PR's own diff is read with.
            const diff = await bitbucketAPI.commits
                .getDiff({
                    repo_slug: `{${repo.id}}`,
                    workspace: `{${repo.workspaceId}}`,
                    spec: `${headSha}..${destination}`,
                })
                .then((res) => res.data as string);

            return splitUnifiedDiff(diff).map(
                (file) =>
                    ({
                        ...file,
                        changes: file.additions + file.deletions,
                    }) as FileChange,
            );
        } catch (error) {
            // A rate limit is not a missing diff: the caller must not answer it
            // with a full review.
            if (is429Error(error)) throw error;
            this.logger.warn({
                message: `Could not read the diff of PR#${prNumber} at ${headSha}`,
                context: BitbucketCloudService.name,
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

    private formatBodyForBitbucket(lineComment: any, language?: string) {
        const translations = getTranslationsForLanguageByCategory(
            language as LanguageValue,
            TranslationsCategory.ReviewComment,
        );
        return formatBitbucketSuggestionBody({
            label: lineComment?.suggestion?.label,
            severity: lineComment?.suggestion?.severity,
            title: lineComment?.suggestion?.oneSentenceSummary,
            body: lineComment?.body?.suggestionContent,
            actionStatement: lineComment?.body?.actionStatement,
            feedback: translations.feedbackReply || translations.feedback,
        });
    }

    async createReviewComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: any;
        prNumber: number;
        lineComment: any;
        commit: any;
        language: string;
    }): Promise<any | null> {
        try {
            const {
                organizationAndTeamData,
                repository,
                prNumber,
                lineComment,
                commit,
                language,
            } = params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!bitbucketAuthDetails) {
                return null;
            }
            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            const bodyFormatted = this.formatBodyForBitbucket(
                lineComment,
                language,
            );

            // added ts-ignore because _body expects a type property but Bitbucket rejects it
            const comment = await bitbucketAPI.pullrequests
                .createComment({
                    pull_request_id: prNumber,
                    repo_slug: `{${repository.id}}`,
                    workspace: `{${workspace}}`,
                    // @ts-expect-error: _body is required but not typed in the library
                    _body: {
                        content: {
                            raw: bodyFormatted,
                        },
                        inline: {
                            path: lineComment?.path,
                            to: this.sanitizeLine(
                                params.lineComment.start_line ??
                                    params.lineComment.line,
                            ),
                        },
                    },
                })
                .then((res) => res.data);

            this.logger.log({
                message: `Created line comment for PR#${prNumber}`,
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService createReviewComment',
                metadata: {
                    params,
                },
            });

            return comment;
        } catch (error) {
            this.logger.error({
                message: 'Error to create review comment',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService createReviewComment',
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
    }

    private sanitizeLine(line: string | number): number {
        return typeof line === 'string' ? parseInt(line, 10) : line;
    }

    async createCommentInPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<IRepository>;
        prNumber: number;
        overallComment: string;
    }): Promise<any | null> {
        try {
            const {
                organizationAndTeamData,
                repository,
                prNumber,
                overallComment,
            } = params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!bitbucketAuthDetails) {
                return null;
            }

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            // added ts-ignore because _body expects a type property but Bitbucket rejects it
            const comment = await bitbucketAPI.pullrequests
                .createComment({
                    pull_request_id: prNumber,
                    repo_slug: `{${repository.id}}`,
                    workspace: `{${workspace}}`,
                    // @ts-expect-error: _body is required but not typed in the library
                    _body: {
                        content: {
                            raw: overallComment,
                        },
                    },
                })
                .then((res) => res.data);

            this.logger.log({
                message: `Created line comment for PR#${prNumber}`,
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService createReviewComment',
                metadata: {
                    params,
                },
            });

            return comment;
        } catch (error) {
            this.logger.error({
                message: 'Error to create review comment',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService createReviewComment',
                error: error,
                metadata: {
                    params,
                },
            });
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
        try {
            const { organizationAndTeamData, repository, file, pullRequest } =
                params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!bitbucketAuthDetails) {
                return null;
            }

            const repo = await this.getRepoById(
                organizationAndTeamData,
                repository.id,
            );

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            const ref = pullRequest.head?.ref || pullRequest.base?.ref || '';
            const memoKey = `${repo.id}:${repo.workspaceId}:${ref}`;

            let commitHash = this.recallHeadCommit(memoKey);

            if (!commitHash) {
                const commits = await bitbucketAPI.repositories.listCommits({
                    repo_slug: `{${repo.id}}`,
                    workspace: `{${repo.workspaceId}}`,
                    pagelen: 1,
                    include: ref,
                });

                commitHash = commits?.data?.values?.[0]?.hash;

                if (!commitHash) {
                    return null;
                }

                this.rememberHeadCommit(memoKey, commitHash);
            }

            const fileContent = await bitbucketAPI.source
                .read({
                    commit: commitHash,
                    path: file.filename,
                    repo_slug: `{${repo.id}}`,
                    workspace: `{${repo.workspaceId}}`,
                })
                .then((res) => res.data as string);

            return {
                data: {
                    content: fileContent,
                    encoding: '',
                },
            };
        } catch (error) {
            // A missing file (no kodus-config.yml, a stale reference) is a
            // normal answer, not a failure.
            if (error?.status === 404) {
                this.logger.warn({
                    message: 'Repository content file not found',
                    context: BitbucketCloudService.name,
                    serviceName:
                        'BitbucketCloudService getRepositoryContentFile',
                    metadata: {
                        organizationAndTeamData:
                            params?.organizationAndTeamData,
                        repositoryId: params?.repository?.id,
                        repositoryName: params?.repository?.name,
                        filePath: params?.file?.filename,
                        ref:
                            params?.pullRequest?.head?.ref ||
                            params?.pullRequest?.base?.ref,
                    },
                });
                return null;
            }

            this.logger.error({
                message: 'Error to get repository content file',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService getRepositoryContentFile',
                error: error,
                metadata: {
                    params,
                },
            });
            if (params.throwOnReadError && isTransientProviderError(error)) {
                throw error;
            }
            return null;
        }
    }

    async getPullRequestByNumber(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
    }): Promise<PullRequest | null> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;

            return await this.getPullRequest({
                organizationAndTeamData,
                repository,
                prNumber,
            });
        } catch (error) {
            this.logger.error({
                message: 'Error to get pull request by number',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService getPullRequestByNumber',
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
    }

    async getCommitsForPullRequestForCodeReview(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
    }): Promise<any[] | null> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!bitbucketAuthDetails) {
                return null;
            }

            const repo = await this.getRepoById(
                organizationAndTeamData,
                repository.id,
            );

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            const commits = await bitbucketAPI.pullrequests
                .listCommits({
                    pull_request_id: prNumber,
                    repo_slug: `{${repo.id}}`,
                    workspace: `{${repo.workspaceId}}`,
                })
                .then((res) =>
                    this.getPaginatedResults<Schema.Commit>(bitbucketAPI, res),
                );

            return commits
                .map((commit) => {
                    const [name, email] = this.extractUsernameEmail(
                        commit?.author,
                    );

                    return {
                        sha: commit?.hash,
                        message: commit?.message,
                        created_at: commit?.date,
                        author: {
                            id: this.sanitizeUUID(
                                commit?.author?.user?.uuid ?? '',
                            ),
                            username: name ?? '',
                            name,
                            email,
                            date: commit?.date,
                        },
                        parents:
                            commit?.parents
                                ?.map((p) => ({
                                    sha: p?.hash ?? '',
                                }))
                                ?.filter((p) => p.sha) ?? [],
                    };
                })
                .sort(
                    (a, b) =>
                        new Date(a?.created_at).getTime() -
                        new Date(b?.created_at).getTime(),
                );
        } catch (error) {
            this.logger.error({
                message:
                    'Error to get commits for pull request for code review',
                context: BitbucketCloudService.name,
                serviceName:
                    'BitbucketCloudService getCommitsForPullRequestForCodeReview',
                error: error,
                metadata: {
                    params,
                },
            });
            // A 429 or a transport failure (undici `fetch failed`, resets,
            // timeouts) means "we couldn't fetch the commits", NOT "the PR
            // has no commits". Swallowing them as null lets it collapse to []
            // upstream, where createLineComments reads it as "nothing to
            // anchor" and posts ZERO inline comments while the stage reports
            // success — the review ships with sent=0 and the error never
            // surfaces (observed 2026-07-29, cloud bitbucket cell). A refused
            // credential is no different: read as no commits, it skipped every
            // PR of a workspace for a week (#2202). Re-throw so callers can
            // tell a genuine empty list apart from a failed fetch. Other
            // errors keep the historical null contract.
            if (
                is429Error(error) ||
                isTransientFetchError(error) ||
                codeHostCredentialRefusal(error)
            ) {
                throw error;
            }
            return null;
        }
    }

    async createIssueComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
        body: any;
    }): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository, prNumber, body } =
                params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            // added ts-ignore because _body expects a type property but Bitbucket rejects it
            const comment = await bitbucketAPI.pullrequests
                .createComment({
                    pull_request_id: prNumber,
                    repo_slug: `{${repository.id}}`,
                    workspace: `{${workspace}}`,
                    // @ts-expect-error: _body is required but not typed in the library
                    _body: {
                        content: {
                            raw: body,
                        },
                    },
                })
                .then((res) => res.data);

            this.logger.log({
                message: `Created issue comment for PR#${prNumber}`,
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService createIssueComment',
                metadata: {
                    params,
                },
            });

            return comment;
        } catch (error) {
            this.logger.error({
                message: 'Error to create issue comment',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService createIssueComment',
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
    }

    async createSingleIssueComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
        body: string;
    }): Promise<any | null> {
        const { organizationAndTeamData, repository, prNumber, body } = params;

        try {
            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!bitbucketAuthDetails) return null;

            const repo = await this.getRepoById(
                organizationAndTeamData,
                repository.id,
            );
            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            const response = await bitbucketAPI.pullrequests.createComment({
                pull_request_id: prNumber,
                repo_slug: `{${repo.id}}`,
                workspace: `{${repo.workspaceId}}`,
                // @ts-expect-error: _body is required but not typed in the library
                _body: {
                    content: {
                        raw: body,
                    },
                },
            });

            const commentData = response?.data;

            if (!commentData?.id) {
                throw new Error(`Failed to create comment in PR#${prNumber}`);
            }
            this.logger.log({
                message: `Created issue comment for PR#${prNumber}`,
                context: this.createSingleIssueComment.name,
                metadata: { params },
            });

            return {
                id: commentData.id,
                threadId: commentData.id,
                content: commentData.content?.raw,
                createdAt: commentData.created_on,
                author: {
                    id: commentData.user?.uuid,
                    username: commentData.user?.nickname,
                    name: commentData.user?.display_name,
                },
            };
        } catch (error) {
            this.logger.error({
                message: 'Error creating single issue comment on Bitbucket',
                context: this.createSingleIssueComment.name,
                error,
                metadata: { params },
            });

            return null;
        }
    }

    async updateIssueComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
        commentId: number;
        body: any;
        /** Throw the failure (with its HTTP status) instead of answering null. */
        failOnError?: boolean;
    }): Promise<any | null> {
        try {
            const {
                organizationAndTeamData,
                repository,
                prNumber,
                commentId,
                body,
            } = params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            // added ts-ignore because _body expects a type property but Bitbucket rejects it
            const comment = await bitbucketAPI.pullrequests
                .updateComment({
                    comment_id: commentId,
                    pull_request_id: prNumber,
                    repo_slug: `{${repository.id}}`,
                    workspace: `{${workspace}}`,
                    // @ts-expect-error: _body is required but not typed in the library
                    _body: {
                        content: {
                            raw: body,
                        },
                    },
                })
                .then((res) => res.data);

            this.logger.log({
                message: `Updated issue comment for PR#${prNumber}`,
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService updateIssueComment',
                metadata: {
                    params,
                },
            });

            return comment;
        } catch (error) {
            this.logger.error({
                message: 'Error to update issue comment',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService updateIssueComment',
                error: error,
                metadata: {
                    params,
                },
            });
            if (params.failOnError) throw error;
            return null;
        }
    }

    async markReviewCommentAsResolved(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
        commentId: number;
    }): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository, prNumber, commentId } =
                params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            const resolvedComment =
                await bitbucketAPI.pullrequests.resolveComment({
                    comment_id: commentId,
                    pull_request_id: prNumber,
                    repo_slug: `{${repository.id}}`,
                    workspace: `{${workspace}}`,
                });
            return resolvedComment.data;
        } catch (error) {
            this.logger.error({
                message: 'Error marking review comment as resolved',
                context: BitbucketCloudService.name,
                serviceName:
                    'BitbucketCloudService markReviewCommentAsResolved',
                error: error,
                metadata: {
                    params,
                },
            });
            throw new BadRequestException(
                'Failed to mark discussion as resolved for merge request',
            );
        }
    }

    async getDefaultBranch(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        /**
         * Only the branch the provider confirmed: a failed or empty lookup
         * throws instead of falling back to a usual name, which a caller
         * acting on the branch (the security scan) would read as the answer.
         */
        strict?: boolean;
    }): Promise<string> {
        try {
            const { organizationAndTeamData, repository } = params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            const repo = await bitbucketAPI.repositories
                .get({
                    repo_slug: `{${repository.id}}`,
                    workspace: `{${workspace}}`,
                })
                .then((res) => res.data);

            return repo?.mainbranch?.name;
        } catch (error) {
            if (params.strict) throw error;
            this.logger.error({
                message: 'Error to get default branch',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService getDefaultBranch',
                error: error,
                metadata: {
                    params,
                },
            });
            return '';
        }
    }

    async getPullRequestReviewComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        filters: any;
    }): Promise<any | null> {
        try {
            const { organizationAndTeamData, filters } = params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                filters.repository.id,
            );

            if (!workspace) {
                return null;
            }

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            if (!bitbucketAPI) {
                return null;
            }
            const comments = await bitbucketAPI.pullrequests
                .listComments({
                    pull_request_id: filters.pullRequestNumber,
                    repo_slug: `{${filters.repository.id}}`,
                    workspace: `{${workspace}}`,
                    pagelen: 50,
                })
                .then((res) => this.getPaginatedResults(bitbucketAPI, res));

            // A thread's root lists every reply under it, replies to replies
            // included, so feedback and conversation under Kody's prompt
            // reply belong to the finding's thread.
            const organizedComments: any = attachRepliesToComments(comments);

            return organizedComments
                .map((comment) => ({
                    id: comment?.id,
                    body: comment?.content?.raw,
                    createdAt: comment?.created_on,
                    originalCommit: comment?.pullrequest?.source?.commit?.hash,
                    parent: comment?.parent, // present if the comment is a replies to another comment.
                    replies: comment?.replies,
                    author: {
                        id: this.sanitizeUUID(comment?.user?.uuid),
                        username: comment?.user?.nickname,
                        name: comment?.user?.display_name,
                        // `app_user` for app and access-token users: lets the
                        // conversation gate tell another agent from a person.
                        type: comment?.user?.type,
                    },
                }))
                .sort(
                    (a, b) =>
                        new Date(b.createdAt).getTime() -
                        new Date(a.createdAt).getTime(),
                );
        } catch (error) {
            this.logger.error({
                message: 'Error to get pull request review comment',
                context: BitbucketCloudService.name,
                serviceName:
                    'BitbucketCloudService getPullRequestReviewComment',
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
    }

    async createResponseToComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        prNumber: number;
        body: any;
        inReplyToId: number;
    }): Promise<any | null> {
        try {
            const {
                organizationAndTeamData,
                repository,
                prNumber,
                body,
                inReplyToId,
            } = params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            // added ts-ignore because parent expects a type property but Bitbucket rejects it
            const res = await bitbucketAPI.pullrequests.createComment({
                pull_request_id: prNumber,
                repo_slug: `{${repository.id}}`,
                workspace: `{${workspace}}`,
                _body: {
                    content: {
                        raw: body,
                    },
                    // @ts-expect-error: parent property type mismatch in library definition
                    parent: {
                        id: inReplyToId,
                    },
                },
            });

            return res.data;
        } catch (error) {
            this.logger.error({
                message: 'Error to create response to comment',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService createResponseToComment',
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
    }

    async updateDescriptionInPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: any;
        prNumber: number;
        summary: any;
    }): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository, prNumber, summary } =
                params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            // Truncate at the adapter boundary so the per-platform limit
            // is enforced consistently — see fit-pr-description.ts.
            const fittedSummary = fitPRDescription(
                summary,
                PlatformType.BITBUCKET,
            );

            // added ts-ignore because _body expects a type property but Bitbucket rejects it
            await bitbucketAPI.pullrequests.update({
                pull_request_id: prNumber,
                repo_slug: `{${repository.id}}`,
                workspace: `{${workspace}}`,
                // @ts-expect-error: _body is required but not typed in the library
                _body: {
                    summary: {
                        raw: fittedSummary,
                    },
                },
            });
        } catch (error) {
            this.logger.error({
                message: `Error to update description in pull request #${params.prNumber}`,
                context: BitbucketCloudService.name,
                serviceName:
                    'BitbucketCloudService updateDescriptionInPullRequest',
                error: error,
                metadata: {
                    params,
                },
            });
            // The summary step reports a failed write only when it throws, as
            // on GitHub and GitLab; returning null read as a success (#2380).
            throw error;
        }
    }

    async getLanguageRepository(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
    }): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository } = params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            const repo = await bitbucketAPI.repositories
                .get({
                    repo_slug: `{${repository.id}}`,
                    workspace: `{${workspace}}`,
                })
                .then((res) => res.data);

            return repo.language ?? null;
        } catch (error) {
            this.logger.error({
                message: `Error to get language repository`,
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService getLanguageRepository',
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
    }

    async createAuthIntegration(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        authMode: AuthMode;
        code?: string;
        token?: string;
        username?: string;
        email?: string;
        host?: string;
        newConnection?: boolean;
    }): Promise<CreateAuthIntegrationResult> {
        try {
            let res: {
                success: boolean;
                status?: CreateAuthIntegrationStatus;
            } = { success: true, status: CreateAuthIntegrationStatus.SUCCESS };
            if (params && params?.authMode === AuthMode.OAUTH) {
                throw new BadRequestException(
                    'Authenticating on Bitbucket via OAuth not implemented',
                );
            } else if (
                params &&
                params?.authMode === AuthMode.TOKEN &&
                params.token
            ) {
                res = await this.authenticateWithToken({
                    organizationAndTeamData: params.organizationAndTeamData,
                    token: params.token,
                    username: params.username,
                    email: params.email,
                    host: params.host,
                    newConnection: params.newConnection,
                });
            } else if (params && params?.authMode === AuthMode.BASIC) {
                // Basic is how a Data Center host authenticates (#2570): there
                // is nothing here to check it against, and the initial success
                // above would report a connection that was never made.
                throw new BadRequestException(
                    'Bitbucket Cloud authenticates with a token, not a username and password',
                );
            } else {
                // Token auth with no token, or no auth mode at all: neither
                // branch above ran, so nothing was authenticated and the
                // initial success is not a connection (#2570).
                throw new BadRequestException(
                    'A token is required to connect Bitbucket Cloud',
                );
            }

            this.mcpManagerService?.createKodusMCPIntegration(
                params.organizationAndTeamData.organizationId,
            );

            return res;
        } catch (err) {
            // authenticateWithToken logged its own failure; the exception
            // filter logs this answer.
            throw toIntegrationLinkError(err, 'Bitbucket Cloud');
        }
    }

    async updateAuthIntegration(params: any): Promise<any> {
        try {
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
        } catch (err) {
            this.logger.error({
                message: 'Error to update auth integration',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService updateAuthIntegration',
                error: err,
                metadata: {
                    params,
                },
            });
            throw new BadRequestException(err);
        }
    }

    async createOrUpdateIntegrationConfig(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        configKey: IntegrationConfigKey;
        configValue: any;
        type?: 'replace' | 'append';
        /**
         * Set by the chunked repository save on every request but the last, so
         * webhooks are reconciled once against the complete selection instead
         * of against each partially-persisted chunk.
         */
        deferWebhooks?: boolean;
        expectedRepositories?: unknown[];
    }): Promise<void> {
        try {
            const integration = await this.integrationService.findOne({
                organization: {
                    uuid: params.organizationAndTeamData.organizationId,
                },
                team: { uuid: params.organizationAndTeamData.teamId },
                ...connectionScope(params.organizationAndTeamData),
                platform: PlatformType.BITBUCKET,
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
            // createWebhook rethrows on failure (e.g. Bitbucket's 50-hook
            // per-repo cap rejecting the create), and an orphaned rejection
            // here escalated to an unhandledRejection that crashed the whole
            // API process. The failure still gets a loud error log from
            // createWebhook's own catch; this catch only stops the crash.
            // Skipped for an intermediate chunk of a chunked save: the
            // selection persisted so far is partial, and reconciling webhooks
            // against a partial selection removes the hooks of everything not
            // in it. The last chunk arrives with the complete selection and
            // runs this once.
            if (!params.deferWebhooks) {
                void this.createWebhook(
                    params.organizationAndTeamData,
                    integration?.uuid,
                ).catch(() => undefined);
            }
        } catch (error) {
            if (error instanceof ConflictException) throw error;
            this.logger.error({
                message: 'Error to create or update integration config',
                context: BitbucketCloudService.name,
                serviceName:
                    'BitbucketCloudService createOrUpdateIntegrationConfig',
                error: error,
                metadata: {
                    params,
                },
            });
            throw new BadRequestException(error.message);
        }
    }

    /**
     * Makes sure every selected repository has the Kodus hook and records
     * the repositories that could not get one.
     */
    async createWebhook(
        organizationAndTeamData: OrganizationAndTeamData,
        integrationId?: string,
    ): Promise<void> {
        const startedAt = new Date().toISOString();

        const repositories = <Repositories[]>(
            await this.findOneByOrganizationAndTeamDataAndConfigKey(
                organizationAndTeamData,
                IntegrationConfigKey.REPOSITORIES,
            )
        );

        if (!repositories?.length) {
            return;
        }

        const result = await this.ensureRepositoryWebhooks({
            organizationAndTeamData,
            repositories,
        });

        const resolvedIntegrationId =
            integrationId ??
            (
                await this.integrationService.findOne({
                    organization: {
                        uuid: organizationAndTeamData.organizationId,
                    },
                    team: { uuid: organizationAndTeamData.teamId },
                    ...connectionScope(organizationAndTeamData),
                    platform: PlatformType.BITBUCKET,
                })
            )?.uuid;

        if (resolvedIntegrationId) {
            await recordWebhookSetupOutcome(this.integrationConfigService, {
                organizationAndTeamData,
                integrationId: resolvedIntegrationId,
                startedAt,
                result,
            });
        }

        // Every selected repository's hook now carries its secret, so
        // unsigned deliveries for this integration can be refused.
        if (
            resolvedIntegrationId &&
            webhookSetupReachedEveryRepository(result)
        ) {
            await this.authIntegrationService.markWebhooksSigned(
                resolvedIntegrationId,
            );
        }
    }

    async ensureRepositoryWebhooks(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositories: Repositories[];
    }): Promise<WebhookSetupResult> {
        const { organizationAndTeamData, repositories = [] } = params;
        const labels = {
            provider: 'Bitbucket',
            permissionHint:
                'Creating a repository webhook needs admin access to the repository and the "Webhooks: Read and write" permission on the credential.',
        };

        if (!repositories.length) {
            return { configured: [], failed: {}, notAttempted: [] };
        }

        const webhookUrl = process.env.GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK;
        let bitbucketAPI: ReturnType<
            BitbucketCloudService['instanceBitbucketApi']
        >;
        let host: string | undefined;
        let signExisting = false;

        try {
            if (!webhookUrl) {
                throw new Error(
                    'The Bitbucket webhook URL is not configured (GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK)',
                );
            }

            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            host = authDetails?.host;
            signExisting = signsExistingWebhooks(authDetails);
            bitbucketAPI = this.instanceBitbucketApi(authDetails);
        } catch (error) {
            this.logger.error({
                message: 'Could not start Bitbucket webhook setup',
                context: BitbucketCloudService.name,
                error,
                metadata: {
                    organizationAndTeamData,
                    repositoryCount: repositories.length,
                },
            });
            return failWebhookSetupForAll(repositories, error, labels);
        }

        const events = [
            'pullrequest:created',
            'pullrequest:updated',
            'pullrequest:rejected',
            'pullrequest:fulfilled',
            'pullrequest:comment_created',
            // A resolved comment re-checks the PR's approval.
            'pullrequest:comment_resolved',
            // Kody Runtime: default-branch pushes.
            'repo:push',
        ];

        let unsigned = 0;
        const setup = await runWebhookSetup(
            repositories,
            async (repo) => {
                const existingHooks = await bitbucketAPI.webhooks
                    .listForRepo({
                        repo_slug: `{${repo.id}}`,
                        workspace: `{${repo.workspaceId}}`,
                        pagelen: 50,
                    })
                    .then((res) => this.getPaginatedResults(bitbucketAPI, res));

                const existing = existingHooks.find(
                    (hook) => hook?.url === webhookUrl,
                );

                const body = {
                    description: 'Kodus Webhook',
                    url: webhookUrl,
                    active: true,
                    events,
                    secret: deriveWebhookSecret({
                        platformType: PlatformType.BITBUCKET,
                        host,
                        repositoryId: repo.id,
                    }),
                };

                if (existing) {
                    let missingEvents: string[] | undefined;
                    if (!signExisting) {
                        // Only the secret upgrade, or an integration already
                        // signed, puts the secret on a hook that exists; it
                        // still gets the events it lacks.
                        unsigned += 1;
                        // Left as it is, and reported: a hook Kodus cannot
                        // read is not known to be set up.
                        if (!Array.isArray(existing.events)) {
                            throw new Error('its events could not be read');
                        }
                        const subscribed: readonly string[] = existing.events;
                        missingEvents = events.filter(
                            (e) => !subscribed.includes(e),
                        );
                        if (!missingEvents.length) {
                            return;
                        }
                    }
                    if (!existing.uuid) {
                        throw new Error('it has no id to update');
                    }

                    // Bitbucket never returns a hook's secret, so a hook that
                    // may predate it is updated rather than compared first;
                    // one sent without a secret keeps what it has.
                    // A hook someone paused stays paused, and events added to
                    // it stay, as does its certificate setting.
                    const { secret, ...unsignedBody } = body;
                    await bitbucketAPI.webhooks.update({
                        repo_slug: `{${repo.id}}`,
                        workspace: `{${repo.workspaceId}}`,
                        uid: existing.uuid,
                        _body: {
                            ...unsignedBody,
                            ...(signExisting ? { secret } : {}),
                            active: existing.active ?? true,
                            ...(existing.skip_cert_verification !== undefined
                                ? {
                                      skip_cert_verification:
                                          existing.skip_cert_verification,
                                  }
                                : {}),
                            events: [
                                ...new Set([
                                    ...events,
                                    ...(existing.events ?? []),
                                ]),
                            ],
                        },
                    } as any);
                    if (missingEvents) {
                        this.logger.log({
                            message: 'Bitbucket webhook updated',
                            context: BitbucketCloudService.name,
                            metadata: {
                                organizationAndTeamData,
                                repositoryId: repo.id,
                                missingEvents,
                            },
                        });
                    }
                    return;
                }

                await bitbucketAPI.webhooks.create({
                    repo_slug: `{${repo.id}}`,
                    workspace: `{${repo.workspaceId}}`,
                    _body: body as any,
                });

                this.logger.log({
                    message: 'Bitbucket webhook created',
                    context: BitbucketCloudService.name,
                    metadata: {
                        organizationAndTeamData,
                        repositoryId: repo.id,
                    },
                });
            },
            labels,
        );

        const result = unsigned ? { ...setup, unsigned } : setup;

        this.logger.log({
            message: 'Bitbucket webhook setup finished',
            context: BitbucketCloudService.name,
            metadata: {
                organizationAndTeamData,
                configured: result.configured.length,
                failed: Object.keys(result.failed).length,
                notAttempted: result.notAttempted.length,
            },
        });

        return result;
    }
    async getCheckEvidence(
        params: GetCheckEvidenceParams,
    ): Promise<CheckEvidence[]> {
        const { organizationAndTeamData, repository, commitSha } = params;

        const authDetail = await this.getAuthDetails(organizationAndTeamData);
        if (!authDetail) {
            return [];
        }

        try {
            const bitbucketAPI = this.instanceBitbucketApi(authDetail);

            const { data } = await bitbucketAPI.repositories.listCommitStatuses(
                {
                    workspace: repository.owner,
                    repo_slug: repository.name,
                    commit: commitSha,
                    pagelen: 100,
                },
            );

            return (data?.values ?? []).map((status) =>
                this.mapBitbucketBuildStatus(status),
            );
        } catch (error) {
            this.logger.warn({
                message: 'Failed to read Bitbucket commit statuses',
                context: BitbucketCloudService.name,
                error,
                metadata: { repository: repository.name, commitSha },
            });
            return [];
        }
    }

    private mapBitbucketBuildStatus(status: {
        key?: string;
        name?: string;
        state?: string;
        url?: string;
        updated_on?: string;
    }): CheckEvidence {
        const inProgress = status.state === 'INPROGRESS';

        return {
            id: status.key ?? '',
            // `name` is optional; the key is the only field always present.
            name: status.name ?? status.key ?? '',
            status: inProgress ? 'in_progress' : 'completed',
            conclusion: inProgress
                ? null
                : this.mapBitbucketConclusion(status.state),
            url: status.url ?? null,
            completedAt: inProgress ? null : (status.updated_on ?? null),
            platform: PlatformType.BITBUCKET,
        };
    }

    private mapBitbucketConclusion(
        state: string | undefined,
    ): CheckEvidenceConclusion | null {
        switch (state) {
            case 'SUCCESSFUL':
                return 'success';
            case 'FAILED':
                return 'failure';
            case 'STOPPED':
                return 'cancelled';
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

        const bitbucketAPI = this.instanceBitbucketApi(authDetail);

        const { data } = await bitbucketAPI.repositories.listIssues({
            workspace: repository.owner,
            repo_slug: repository.name,
            pagelen: Math.min(Math.max(1, filters.perPage ?? 30), 100),
            ...(filters.page ? { page: String(filters.page) } : {}),
        });

        let issues = (data?.values ?? []).map((issue) =>
            this.mapBitbucketIssue(issue),
        );

        // Bitbucket filters via BBQL; keep state filtering client-side for a
        // simple, robust mapping.
        if (filters.state && filters.state !== 'all') {
            issues = issues.filter((issue) => issue.state === filters.state);
        }

        return issues;
    }

    async getIssue(
        params: GetIssueParams,
    ): Promise<CodeManagementIssue | null> {
        const { organizationAndTeamData, repository, issueNumber } = params;

        const authDetail = await this.getAuthDetails(organizationAndTeamData);
        if (!authDetail) {
            return null;
        }

        const bitbucketAPI = this.instanceBitbucketApi(authDetail);

        try {
            const { data } = await bitbucketAPI.repositories.getIssue({
                workspace: repository.owner,
                repo_slug: repository.name,
                issue_id: String(issueNumber),
            });
            return data ? this.mapBitbucketIssue(data) : null;
        } catch (error) {
            if ((error as { status?: number })?.status === 404) {
                return null;
            }
            throw error;
        }
    }

    private mapBitbucketIssue(issue: any): CodeManagementIssue {
        const closedStates = new Set([
            'resolved',
            'closed',
            'invalid',
            'duplicate',
            'wontfix',
        ]);

        const reporter = issue.reporter;
        const assignee = issue.assignee;

        return {
            id: String(issue.id),
            number: issue.id,
            title: issue.title,
            body: issue.content?.raw ?? null,
            state: closedStates.has(issue.state) ? 'closed' : 'open',
            url: issue.links?.html?.href ?? '',
            labels: [],
            assignees: assignee
                ? [assignee.nickname ?? assignee.display_name].filter(
                      (name): name is string => Boolean(name),
                  )
                : [],
            author: reporter
                ? {
                      username: reporter.nickname ?? reporter.display_name,
                      id: reporter.account_id,
                  }
                : null,
            createdAt: issue.created_on,
            updatedAt: issue.updated_on,
            closedAt: null,
            platform: PlatformType.BITBUCKET,
        };
    }

    async getAuthDetails(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<BitbucketAuthDetail> {
        try {
            const bitbucketAuthDetail =
                await this.integrationService.getPlatformAuthDetails<BitbucketAuthDetail>(
                    organizationAndTeamData,
                    PlatformType.BITBUCKET,
                );

            const authDetail = {
                ...bitbucketAuthDetail,
                authMode: bitbucketAuthDetail?.authMode || AuthMode.TOKEN,
            };
            Object.defineProperty(authDetail, LOG_CONTEXT, {
                value: {
                    organizationId: organizationAndTeamData?.organizationId,
                    teamId: organizationAndTeamData?.teamId,
                } satisfies FetchLogContext,
                enumerable: false,
            });
            return authDetail;
        } catch (err) {
            this.logger.error({
                message: 'Error to get auth details',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService getAuthDetails',
                error: err,
                metadata: {
                    organizationAndTeamData,
                },
            });
        }
    }

    /**
     * Wraps the default fetch to ensure every Response has a Content-Type
     * header. The bitbucket npm package (v2.12.0) calls
     * `contentType.includes(...)` without a null-check, which crashes when
     * the Bitbucket edge proxy returns a response with no Content-Type.
     */
    // Spacing between Bitbucket API calls that share one app-password.
    // Bitbucket's per-endpoint burst window is 16-60 req/min; 400ms caps
    // any single token at ~150 req/min spread across endpoints which —
    // combined with the gate's single-slot serialization — keeps the
    // onboarding backfill + live review + dashboard polling clear of the
    // burst ceiling. Tunable via env for operators on tighter plans.
    private static readonly RATE_GATE_MIN_INTERVAL_MS = Number(
        process.env.BITBUCKET_RATE_GATE_MIN_INTERVAL_MS ?? 400,
    );

    // How many Retry-After-honoured waits rawFetch performs on a 429 before
    // giving up and surfacing it. 4 covers transient per-endpoint bursts
    // without hanging a request indefinitely on a genuinely throttled account.
    // Per-file Bitbucket reads (contents, per-file diff fallback) run at most
    // this many at a time instead of all at once.
    private static readonly PER_FILE_REQUEST_CONCURRENCY = 5;

    private static readonly RATE_GATE_429_MAX_RETRIES = Number(
        process.env.BITBUCKET_RATE_GATE_429_MAX_RETRIES ?? 4,
    );

    // Longest a call may queue behind a parked credential before it gets a
    // 429 back. Unbounded, a credential that kept answering 429 held one
    // review stage for 99 minutes; bounded, the job fails into its own
    // delayed retry instead.
    private static readonly RATE_GATE_MAX_WAIT_MS = 5 * 60_000;

    // A screen call (the repository picker) retries a 429 once after this
    // wait and then gives the 429 back, instead of the ~2.5 min backoff a
    // background job can afford. Also caps its wait on a parked credential.
    private static readonly INTERACTIVE_429_WAIT_MS = 20_000;

    // Backoff for a 429 without Retry-After: starts at 10s and doubles per
    // 429 in a row on the same credential, up to a minute (Bitbucket's
    // burst windows are per minute).
    private static readonly RATE_LIMIT_BACKOFF = {
        baseMs: BitbucketCloudService.RATE_GATE_MIN_INTERVAL_MS * 25,
        maxMs: 60_000,
    };

    private safeFetch(
        url: string,
        options: any,
        logContext?: FetchLogContext,
    ): Promise<any> {
        // Gate every Bitbucket HTTP call through a single-slot, spaced
        // queue keyed by the app-password (carried in the Authorization
        // header). safeFetch is the one chokepoint the SDK routes through
        // (see instanceBitbucketApi), so serializing here throttles
        // backfill, review and polling alike without touching every call
        // site. See per-key-rate-gate.ts for why this is proactive rather
        // than relying on with429Retry alone.
        const authHeader =
            options?.headers?.authorization ??
            options?.headers?.Authorization ??
            '';
        const gateKey = rateGateKey('bitbucket', String(authHeader));

        return runWithRateGate(
            gateKey,
            {
                minIntervalMs: BitbucketCloudService.RATE_GATE_MIN_INTERVAL_MS,
                maxWaitMs: logContext?.interactive
                    ? BitbucketCloudService.INTERACTIVE_429_WAIT_MS
                    : BitbucketCloudService.RATE_GATE_MAX_WAIT_MS,
            },
            () => this.rawFetch(url, options, gateKey, logContext),
        ).catch((error) => {
            if (!(error instanceof RateGateWaitExceededError)) throw error;
            // The SDK turns anything fetch throws into a 500, so answer with
            // a 429 instead: callers then see the rate limit it really is.
            this.logger.warn({
                message: `Bitbucket rate gate: gave up after ${error.waitedMs}ms waiting for a parked credential`,
                context: BitbucketCloudService.name,
                metadata: {
                    organizationId: logContext?.organizationId,
                    teamId: logContext?.teamId,
                    url,
                    gateKey,
                    waitedMs: error.waitedMs,
                    retryAfterMs: error.retryAfterMs,
                },
            });
            return new Response(
                JSON.stringify({
                    type: 'error',
                    error: { message: error.message },
                }),
                {
                    status: 429,
                    statusText: 'Too Many Requests',
                    headers: {
                        'content-type': 'application/json',
                        'retry-after': String(
                            Math.ceil(error.retryAfterMs / 1000),
                        ),
                    },
                },
            );
        });
    }

    private async rawFetch(
        url: string,
        options: any,
        gateKey: string,
        logContext?: FetchLogContext,
    ): Promise<any> {
        // Retry 429 in-place. EVERY Bitbucket SDK call funnels through here
        // (instanceBitbucketApi sets request.fetch = safeFetch → rawFetch),
        // and almost none of the ~46 call sites wrap themselves in
        // with429Retry. Bitbucket Cloud rate-limits hard (per-endpoint burst
        // ceilings well below its 1000/hr budget), so on a busy account a
        // single 429 on getDefaultBranch / getLanguageRepository /
        // getRepositoryContentFile used to propagate straight up and break
        // the code review (and onboarding). Retrying here — honouring
        // Retry-After, after the gate park — fixes every call site at once:
        // a transient 429 becomes a short wait instead of a failed review.
        // Only a sustained 429 (still limited after RATE_GATE_429_MAX_RETRIES
        // honoured waits) surfaces the 429 to the caller.
        const maxRetries = logContext?.interactive
            ? 1
            : BitbucketCloudService.RATE_GATE_429_MAX_RETRIES;
        for (let attempt = 0; ; attempt++) {
            // Per-attempt timeout: the Bitbucket SDK exposes no timeout, so
            // without this one unresponsive call hangs the worker for the
            // whole drain window. 30s covers the 99p of real calls.
            const controller = new AbortController();
            const timer = setTimeout(
                () => controller.abort(),
                INTEGRATION_REQUEST_TIMEOUT_MS,
            );

            let response: Response;
            try {
                response = await fetch(url, {
                    ...options,
                    signal: controller.signal,
                });
            } finally {
                clearTimeout(timer);
            }

            if (response.status === 429) {
                // Park the whole key so sibling calls wait out the cooldown
                // instead of re-colliding, then wait it out ourselves and
                // retry. parseRetryAfterMs falls back to a conservative
                // cooldown when Bitbucket omits the header (it often does on
                // per-endpoint burst 429s).
                const backoffMs = recordRateLimited(
                    gateKey,
                    BitbucketCloudService.RATE_LIMIT_BACKOFF,
                );
                const waitMs =
                    this.parseRetryAfterMs(
                        response.headers.get('retry-after'),
                    ) ?? backoffMs;
                parkRateGate(gateKey, Date.now() + waitMs);
                // A screen call retries only when the credential reopens
                // within its 20s; a longer park would make the retry fail
                // and spend one more request of the quota.
                const retryInMs = logContext?.interactive
                    ? BitbucketCloudService.INTERACTIVE_429_WAIT_MS
                    : waitMs;
                if (attempt < maxRetries && waitMs <= retryInMs) {
                    this.logger.warn({
                        message: `Bitbucket 429 — waiting ${retryInMs}ms then retrying (attempt ${attempt + 1}/${maxRetries})`,
                        context: BitbucketCloudService.name,
                        metadata: {
                            organizationId: logContext?.organizationId,
                            teamId: logContext?.teamId,
                            url,
                            gateKey,
                        },
                    });
                    await new Promise((r) => setTimeout(r, retryInMs));
                    continue;
                }
                this.logger.warn({
                    message: `Bitbucket 429 — still rate limited after ${attempt} retries, returning it to the caller`,
                    context: BitbucketCloudService.name,
                    metadata: {
                        organizationId: logContext?.organizationId,
                        teamId: logContext?.teamId,
                        url,
                        gateKey,
                    },
                });
            } else {
                recordRateGateSuccess(gateKey);
            }

            if (!response.headers.get('content-type')) {
                const patchedHeaders = new Headers(response.headers);
                patchedHeaders.set('content-type', 'text/plain');
                return new Response(response.body, {
                    status: response.status,
                    statusText: response.statusText,
                    headers: patchedHeaders,
                });
            }
            return response;
        }
    }

    // Parses a Retry-After header (delta-seconds or HTTP-date) into a
    // forward-looking delay in ms, or null when the header is absent or
    // unusable. Bitbucket often omits it on per-endpoint burst 429s; the
    // caller then backs off exponentially (RATE_LIMIT_BACKOFF).
    private parseRetryAfterMs(raw: string | null): number | null {
        if (!raw) return null;
        const asSeconds = Number(raw);
        // A zero (or blank, which Number reads as 0) would retry at once
        // into the same closed window; let the backoff decide instead.
        if (Number.isFinite(asSeconds) && asSeconds > 0) {
            return Math.round(asSeconds * 1000);
        }
        const asDate = Date.parse(raw);
        if (Number.isFinite(asDate)) {
            const delta = asDate - Date.now();
            return delta > 0 ? delta : null;
        }
        return null;
    }

    /**
     * Lists workspaces the authenticated user can access via the new
     * GET /2.0/user/workspaces endpoint. Required because Atlassian sunsetted
     * the cross-workspace GET /2.0/workspaces and GET /2.0/user/permissions/workspaces
     * endpoints on 2026-04-14 (CHANGE-2770 / CHANGE-3022) and the bitbucket
     * npm SDK (v2.12.0) does not expose this new endpoint.
     */
    private async listAccessibleWorkspaces(auth: {
        username: string;
        token: string;
        logContext?: FetchLogContext;
    }): Promise<Schema.Workspace[]> {
        const basic = Buffer.from(`${auth.username}:${auth.token}`).toString(
            'base64',
        );
        const workspaces: Schema.Workspace[] = [];
        let nextUrl: string | undefined =
            'https://api.bitbucket.org/2.0/user/workspaces?pagelen=50';

        while (nextUrl) {
            const response = await this.safeFetch(
                nextUrl,
                {
                    method: 'GET',
                    headers: {
                        accept: 'application/json',
                        authorization: `Basic ${basic}`,
                    },
                },
                auth.logContext,
            );

            if (!response.ok) {
                const body = await response.text().catch(() => '');
                throw Object.assign(
                    new Error(
                        `GET /2.0/user/workspaces failed with ${response.status}: ${body}`,
                    ),
                    { status: response.status },
                );
            }

            const body = (await response.json()) as {
                values?: Array<{ workspace?: Schema.Workspace }>;
                next?: string;
            };

            for (const entry of body.values ?? []) {
                if (entry?.workspace?.uuid) {
                    workspaces.push(entry.workspace);
                }
            }

            nextUrl = body.next;
        }

        return workspaces;
    }

    private instanceBitbucketApi(bitbucketAuthDetail: BitbucketAuthDetail) {
        try {
            const bitbucketAPI = new Bitbucket({
                auth: {
                    username:
                        bitbucketAuthDetail.email ??
                        bitbucketAuthDetail.username,
                    password: decrypt(bitbucketAuthDetail.appPassword),
                },
                request: {
                    fetch: (url: string, options: any) =>
                        this.safeFetch(
                            url,
                            options,
                            (bitbucketAuthDetail as any)?.[LOG_CONTEXT],
                        ),
                },
            });

            return bitbucketAPI;
        } catch (err) {
            this.logger.error({
                message: 'Error to instance Bitbucket API',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService instanceBitbucketApi',
                error: err,
                metadata: {
                    bitbucketAuthDetail,
                },
            });
        }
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
                platform: PlatformType.BITBUCKET,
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
            this.logger.error({
                message: 'Error to find one by organization and team data',
                context: BitbucketCloudService.name,
                serviceName:
                    'BitbucketCloudService findOneByOrganizationAndTeamDataAndConfigKey',
                error: err,
                metadata: {
                    organizationAndTeamData,
                    configKey,
                },
            });
            throw new BadRequestException(err);
        }
    }

    async authenticateWithToken(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        username: string;
        token: string;
        email?: string;
        host?: string;
        newConnection?: boolean;
    }): Promise<CreateAuthIntegrationResult> {
        try {
            const { organizationAndTeamData, token, username } = params;
            // An API token signs in with the account's email; an app
            // password, or a blank email, with the username.
            const email = params.email?.trim() || undefined;
            const signInUser = email ?? username;

            const bitbucketAPI = new Bitbucket({
                auth: {
                    username: signInUser,
                    password: token,
                },
            });

            const testResponse = await bitbucketAPI.user.get({});

            if (
                !testResponse ||
                testResponse.status === 401 ||
                !testResponse.data
            ) {
                throw new BadRequestException(
                    'Bitbucket failed to validate the PAT.',
                );
            }

            const checkRepos = await this.checkRepositoryPermissions({
                bitbucketAPI,
                auth: {
                    username: signInUser,
                    token,
                },
            });
            if (!checkRepos.success) {
                return checkRepos;
            }

            const authDetails: BitbucketAuthDetail = {
                username: username,
                appPassword: encrypt(token),
                authMode: AuthMode.TOKEN,
                email: email,
                host: params.host,
            };

            const integrationId = await this.handleIntegration(
                authDetails,
                organizationAndTeamData,
                { newConnection: params?.newConnection },
            );

            return {
                success: true,
                status: CreateAuthIntegrationStatus.SUCCESS,
                integrationId,
            };
        } catch (err) {
            const linkError = toIntegrationLinkError(err, 'Bitbucket Cloud');
            logIntegrationLinkFailure(this.logger, {
                provider: 'Bitbucket Cloud',
                context: BitbucketCloudService.name,
                err,
                linkError,
                // Named fields only: params carries the PAT.
                metadata: {
                    organizationAndTeamData: params?.organizationAndTeamData,
                    host: params?.host,
                },
            });
            throw linkError;
        }
    }

    private async checkRepositoryPermissions(params: {
        bitbucketAPI: APIClient;
        auth: { username: string; token: string };
    }) {
        try {
            const { bitbucketAPI, auth } = params;

            const workspaces = await this.listAccessibleWorkspaces(auth);

            for (const workspace of workspaces) {
                const repositories = await bitbucketAPI.repositories
                    .list({
                        workspace: workspace.uuid,
                    })
                    .then((res) => res.data.values);

                if (repositories.length > 0) {
                    return {
                        success: true,
                        status: CreateAuthIntegrationStatus.SUCCESS,
                    };
                }
            }

            return {
                success: false,
                status: CreateAuthIntegrationStatus.NO_REPOSITORIES,
            };
        } catch (error) {
            this.logger.error({
                message:
                    'Failed to list repositories when creating integration',
                context: BitbucketCloudService.name,
                error: error,
                metadata: params,
            });
            return {
                success: false,
                status: CreateAuthIntegrationStatus.NO_REPOSITORIES,
            };
        }
    }

    /** Saves the credentials on their connection; answers its id. */
    async handleIntegration(
        authDetails: BitbucketAuthDetail,
        organizationAndTeamData: OrganizationAndTeamData,
        options: { newConnection?: boolean } = {},
    ): Promise<string | undefined> {
        const integration =
            await this.integrationService.saveCodeManagementAuth(
                organizationAndTeamData,
                PlatformType.BITBUCKET,
                authDetails,
                {
                    // A Data Center credential before this one on the same
                    // connection: its repository ids are that server's, and it
                    // must pick Cloud's.
                    resetsSelection: (previous) => isDataCenterAuth(previous),
                    newConnection: options.newConnection,
                },
            );
        return integration?.uuid;
    }

    async addAccessToken(
        organizationAndTeamData: OrganizationAndTeamData,
        authDetails: BitbucketAuthDetail,
    ): Promise<IntegrationEntity> {
        const authUuid = v4();

        const authIntegration = await this.authIntegrationService.create({
            uuid: authUuid,
            status: true,
            authDetails,
            organization: { uuid: organizationAndTeamData.organizationId },
            team: { uuid: organizationAndTeamData.teamId },
        });

        return await this.addIntegration(
            organizationAndTeamData,
            authIntegration?.uuid,
        );
    }

    async addIntegration(
        organizationAndTeamData: OrganizationAndTeamData,
        authIntegrationId: string,
    ): Promise<IntegrationEntity> {
        const integrationUuid = v4();

        return await this.integrationService.create({
            uuid: integrationUuid,
            platform: PlatformType.BITBUCKET,
            integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
            status: true,
            organization: { uuid: organizationAndTeamData.organizationId },
            team: { uuid: organizationAndTeamData.teamId },
            authIntegration: { uuid: authIntegrationId },
        });
    }

    private async getWorkspaceFromRepository(
        organizationAndTeamData: OrganizationAndTeamData,
        repositoryId: string,
    ): Promise<string | null> {
        const repositories = <Repositories[]>(
            await this.findOneByOrganizationAndTeamDataAndConfigKey(
                organizationAndTeamData,
                IntegrationConfigKey.REPOSITORIES,
            )
        );

        if (!repositories) {
            return null;
        }

        const repo = repositories.find((repo) => repo.id === repositoryId);

        return repo?.workspaceId || null;
    }

    private async getRepoById(
        organizationAndTeamData: OrganizationAndTeamData,
        repositoryId: string,
    ): Promise<Repositories | null> {
        const repositories = <Repositories[]>(
            await this.findOneByOrganizationAndTeamDataAndConfigKey(
                organizationAndTeamData,
                IntegrationConfigKey.REPOSITORIES,
            )
        );

        if (!repositories) {
            return null;
        }

        return repositories.find((repo) => repo.id === repositoryId);
    }

    async mergePullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        prNumber: number;
        repository: { id: string; name: string };
    }) {
        try {
            const { organizationAndTeamData, prNumber, repository } = params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            if (!workspace) {
                return null;
            }

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            await bitbucketAPI.pullrequests.merge({
                pull_request_id: prNumber,
                repo_slug: `{${repository.id}}`,
                workspace: `{${workspace}}`,
            });

            this.logger.log({
                message: `Merged pull request #${prNumber}`,
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService mergePullRequest',
                metadata: {
                    params,
                },
            });
        } catch (error) {
            this.logger.error({
                message: `Error to merge pull request #${params.prNumber}`,
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService mergePullRequest',
                error: error,
                metadata: {
                    params,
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
                        'Missing parameters to get review status by pull request',
                    context: BitbucketCloudService.name,
                    serviceName:
                        'BitbucketCloudService getReviewStatusByPullRequest',
                    metadata: { params },
                });
                return null;
            }

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!bitbucketAuthDetails) {
                this.logger.warn({
                    message: 'Bitbucket auth details not found',
                    context: this.getReviewStatusByPullRequest.name,
                    metadata: { organizationAndTeamData },
                });
                return null;
            }

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            if (!workspace) {
                return null;
            }

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            // The participants say where each review stands now. The activity
            // keeps an approval that "Reset approvals when the source branch is
            // modified" took away, so it would read as approved (#3101).
            const [currentUserRes, pullRequestRes] = await Promise.all([
                bitbucketAPI.users.getAuthedUser({}),
                bitbucketAPI.pullrequests.get({
                    repo_slug: `{${repository.id}}`,
                    workspace: `{${workspace}}`,
                    pull_request_id: prNumber,
                }),
            ]);

            const userUuid = currentUserRes?.data?.uuid;
            const participants = pullRequestRes?.data?.participants;
            if (!userUuid || !Array.isArray(participants)) return null;
            const me = participants.find(
                (participant) => participant.user?.uuid === userUuid,
            );
            if (me?.approved) return PullRequestReviewState.APPROVED;
            if (me?.state === 'changes_requested')
                return PullRequestReviewState.CHANGES_REQUESTED;
            return PullRequestReviewState.NONE;
        } catch (error) {
            this.logger.error({
                message: `Error fetching review status for PR #${prNumber}`,
                context: BitbucketCloudService.name,
                serviceName:
                    'BitbucketCloudService getReviewStatusByPullRequest',
                error: error,
                metadata: { params },
            });
            return null;
        }
    }

    /** Whether a reset on push took Kody's approval away (#3101). */
    async getOwnApprovalState(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        lastApprovedHeadSha?: string;
    }): Promise<OwnApprovalState | null> {
        const { organizationAndTeamData, repository, prNumber } = params;
        if (!repository?.id || !prNumber) return null;
        try {
            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );
            if (!workspace) return null;
            const bitbucketAPI = this.instanceBitbucketApi(
                await this.getAuthDetails(organizationAndTeamData),
            );
            const target = {
                pull_request_id: prNumber,
                repo_slug: `{${repository.id}}`,
                workspace: `{${workspace}}`,
            };
            const [me, pullRequest, activitiesRes] = await Promise.all([
                bitbucketAPI.users.getAuthedUser({}),
                bitbucketAPI.pullrequests.get(target),
                bitbucketAPI.pullrequests.listActivities(target),
            ]);
            const kodyUuid = me?.data?.uuid;
            if (!kodyUuid) return null;
            const activities = await this.getPaginatedResults<{
                approval?: { date?: string; user?: { uuid?: string } };
                update?: {
                    date?: string;
                    source?: { commit?: { hash?: string } };
                };
            }>(bitbucketAPI, activitiesRes);
            return bitbucketCloudOwnApprovalState({
                kodyUuid,
                participants: pullRequest?.data?.participants ?? [],
                activities,
                lastApprovedHeadSha: params.lastApprovedHeadSha,
            });
        } catch (error) {
            this.logger.warn({
                message: `Could not read Kody's approval history on PR #${prNumber}`,
                context: BitbucketCloudService.name,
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
    }) {
        try {
            const { organizationAndTeamData, prNumber, repository } = params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            if (!workspace) {
                return null;
            }

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            if (!bitbucketAuthDetails) {
                this.logger.warn({
                    message: 'Bitbucket auth details not found',
                    context: this.checkIfPullRequestShouldBeApproved.name,
                    metadata: { organizationAndTeamData },
                });
                return null;
            }

            const currentUser = (await bitbucketAPI.users.getAuthedUser({}))
                .data;

            const activities = await bitbucketAPI.pullrequests
                .listActivities({
                    repo_slug: `{${repository.id}}`,
                    workspace: `{${workspace}}`,
                    pull_request_id: prNumber,
                    pagelen: 50,
                })
                .then((res) => this.getPaginatedResults(bitbucketAPI, res));

            const isApprovedByCurrentUser = activities.find(
                (activity: any) =>
                    activity.approval?.user?.uuid === currentUser?.uuid,
            );

            if (isApprovedByCurrentUser) {
                return null;
            }

            await this.approvePullRequest({
                organizationAndTeamData,
                prNumber,
                repository,
            });
        } catch (error) {
            this.logger.error({
                message: `Error to approve pull request #${params.prNumber}`,
                context: BitbucketCloudService.name,
                serviceName:
                    'BitbucketCloudService checkIfPullRequestShouldBeApproved',
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
    }

    /**
     * Removes the token user's approval when a later review holds it.
     * Returns how many approvals were removed (0 or 1).
     */
    async dismissOwnPullRequestApprovals(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        reason: string;
    }): Promise<number> {
        const { organizationAndTeamData, repository, prNumber } = params;
        const state = await this.getReviewStatusByPullRequest({
            organizationAndTeamData,
            repository,
            prNumber,
        });
        if (state === null) {
            throw new Error(
                `Could not read Kody's approval on PR #${prNumber}`,
            );
        }
        if (state !== PullRequestReviewState.APPROVED) return 0;
        const workspace = await this.getWorkspaceFromRepository(
            organizationAndTeamData,
            repository.id,
        );
        if (!workspace) throw new Error('Bitbucket workspace not found');
        const bitbucketAPI = this.instanceBitbucketApi(
            await this.getAuthDetails(organizationAndTeamData),
        );
        await bitbucketAPI.pullrequests.deleteApproval({
            pull_request_id: prNumber,
            repo_slug: `{${repository.id}}`,
            workspace: `{${workspace}}`,
        });
        return 1;
    }

    /**
     * Reads the participant's current state from the PR rather than the
     * activity log `getReviewStatusByPullRequest` walks: the log is a history,
     * and a withdrawn request must not be withdrawn again on every pass.
     */
    async dismissOwnPullRequestChangeRequests(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        reason: string;
    }): Promise<number> {
        const { organizationAndTeamData, repository, prNumber } = params;
        const workspace = await this.getWorkspaceFromRepository(
            organizationAndTeamData,
            repository.id,
        );
        if (!workspace) throw new Error('Bitbucket workspace not found');
        const bitbucketAPI = this.instanceBitbucketApi(
            await this.getAuthDetails(organizationAndTeamData),
        );
        const target = {
            pull_request_id: prNumber,
            repo_slug: `{${repository.id}}`,
            workspace: `{${workspace}}`,
        };
        const [me, pullRequest] = await Promise.all([
            bitbucketAPI.users.getAuthedUser({}),
            bitbucketAPI.pullrequests.get(target),
        ]);
        const uuid = me?.data?.uuid;
        if (!uuid) {
            throw new Error(
                `Could not read Kody's change request on PR #${prNumber}`,
            );
        }
        const requesting = (pullRequest?.data?.participants ?? []).some(
            (participant) =>
                participant.user?.uuid === uuid &&
                participant.state === 'changes_requested',
        );
        if (!requesting) return 0;
        await bitbucketAPI.pullrequests.deleteChangeRequest(target);
        return 1;
    }

    async approvePullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        prNumber: number;
        repository: { id: string; name: string };
    }) {
        try {
            const { organizationAndTeamData, prNumber, repository } = params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            if (!workspace) {
                return null;
            }

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            await bitbucketAPI.pullrequests.createApproval({
                pull_request_id: prNumber,
                repo_slug: `{${repository.id}}`,
                workspace: `{${workspace}}`,
            });

            this.logger.log({
                message: `Approved pull request #${prNumber}`,
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService approvePullRequest',
                metadata: {
                    params,
                },
            });
        } catch (error) {
            this.logger.error({
                message: `Error to approve pull request #${params.prNumber}`,
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService approvePullRequest',
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
    }

    private getCriticalIssuesSummaryArray(
        criticalComments: CommentResult[],
    ): OneSentenceSummaryItem[] {
        return criticalComments.map((comment) => ({
            id: comment.codeReviewFeedbackData.commentId,
            oneSentenceSummary:
                comment.comment.suggestion.oneSentenceSummary ?? '',
        }));
    }

    private getListOfCriticalIssues(criticalComments: CommentResult[]): string {
        const criticalIssuesSummaryArray =
            this.getCriticalIssuesSummaryArray(criticalComments);

        const listOfCriticalIssues = criticalIssuesSummaryArray
            .map((criticalIssue) => {
                const summary = criticalIssue.oneSentenceSummary;
                return `- ${summary}`.trim();
            })
            .join('\n');

        return listOfCriticalIssues;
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

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            if (!workspace) {
                return null;
            }

            const listOfCriticalIssues =
                this.getListOfCriticalIssues(criticalComments);

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            await bitbucketAPI.pullrequests.addChangeRequest({
                pull_request_id: prNumber,
                repo_slug: `{${repository.id}}`,
                workspace: `{${workspace}}`,
            });

            const title =
                '# Found critical issues please review the requested changes';

            const bodyFormatted = withChangeRequestExitNote(
                `${title}\n\n${listOfCriticalIssues}`,
            );

            await this.createCommentInPullRequest({
                overallComment: bodyFormatted,
                organizationAndTeamData,
                prNumber,
                repository,
            });

            this.logger.log({
                message: `Changed status to requested changes on pull request #${prNumber}`,
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService requestChangesPullRequest',
                metadata: {
                    params,
                },
            });
        } catch (error) {
            this.logger.error({
                message: `Error to change status to requested changes on pull request #${params.prNumber}`,
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService requestChangesPullRequest',
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
    }

    async getAllCommentsInPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
        failOnError?: boolean;
    }) {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            const comments = await bitbucketAPI.pullrequests
                .listComments({
                    pull_request_id: prNumber,
                    repo_slug: `{${repository.id}}`,
                    workspace: `{${workspace}}`,
                    pagelen: 50,
                })
                .then((res) => this.getPaginatedResults(bitbucketAPI, res));

            return comments.map((comment) => ({
                id: comment?.id,
                body: comment?.content?.raw,
                createdAt: comment?.created_on,
                originalCommit: comment?.pullrequest?.source?.commit?.hash,
                author: {
                    id: this.sanitizeUUID(comment?.user?.uuid),
                    username: comment?.user?.nickname,
                    name: comment?.user?.display_name,
                },
            }));
        } catch (error) {
            this.logger.error({
                message: 'Error to get all comments in pull request',
                context: BitbucketCloudService.name,
                serviceName:
                    'BitbucketCloudService getAllCommentsInPullRequest',
                error: error.message,
                metadata: params,
            });
            if (params.failOnError) throw error;
            return [];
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
        };
    }) {
        try {
            const { organizationAndTeamData, repository, filters } = params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            let queryString = '';
            if (filters?.startDate) {
                queryString += `created_on >= "${filters.startDate}"`;
            }
            if (filters?.endDate) {
                queryString += `${
                    queryString ? ' AND ' : ''
                }created_on <= "${filters.endDate}"`;
            }

            const listParams: any = {
                repo_slug: `{${repository.id}}`,
                workspace: `{${workspace}}`,
                fields: '+values.participants,+values.reviewers,+values.draft',
                pagelen: 50,
            };

            if (queryString) {
                listParams.q = queryString;
            }

            const pullRequests = await bitbucketAPI.pullrequests
                .list(listParams)
                .then((res) => {
                    return this.getPaginatedResults(bitbucketAPI, res, {
                        limit: 100,
                    });
                });

            return pullRequests.map((pr) =>
                this.transformPullRequest(pr, organizationAndTeamData),
            );
        } catch (error) {
            this.logger.error({
                message: 'Error to get pull requests by repository',
                context: BitbucketCloudService.name,
                serviceName:
                    'BitbucketCloudService getPullRequestsByRepository',
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
    }

    /**
     * Bitbucket's /2.0/users/{selected_user} endpoint only accepts
     * account_id or {uuid}, neither of which is reliably available
     * from the PR webhook payload. The endpoint also does not return
     * email due to GDPR restrictions. User email for Bitbucket is
     * already sourced from commit author raw fields instead.
     */
    async getUserByUsername(_params: {
        organizationAndTeamData: OrganizationAndTeamData;
        username: string;
    }): Promise<any | null> {
        return null;
    }

    async getCurrentUser(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<any | null> {
        try {
            const bitbucketAuthDetail = await this.getAuthDetails(
                params.organizationAndTeamData,
            );

            if (!bitbucketAuthDetail) {
                return null;
            }

            const bitbucketAPI = this.instanceBitbucketApi(bitbucketAuthDetail);
            const user = await bitbucketAPI.user
                .get({})
                .then((res) => res.data);

            if (!user) {
                return null;
            }

            const sanitizedUuid =
                user?.uuid && this.sanitizeUUID(String(user.uuid));
            const sanitizedId = user?.id && this.sanitizeUUID(String(user.id));
            const sanitizedAccountId =
                user?.account_id && this.sanitizeUUID(String(user.account_id));

            return {
                ...user,
                ...(sanitizedUuid && { uuid: sanitizedUuid }),
                ...(sanitizedId && { id: sanitizedId }),
                ...(sanitizedAccountId && { account_id: sanitizedAccountId }),
            };
        } catch (error) {
            this.logger.error({
                message: 'Error retrieving current Bitbucket user',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService getCurrentUser',
                error,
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

            const bitbucketAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!bitbucketAuthDetail) {
                return null;
            }

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            if (!workspace) {
                return null;
            }

            const bitbucketAPI = this.instanceBitbucketApi(bitbucketAuthDetail);

            const comments = await bitbucketAPI.pullrequests
                .listComments({
                    repo_slug: `{${repository.id}}`,
                    workspace: `{${workspace}}`,
                    pull_request_id: prNumber,
                    fields: '+values.resolution.type,+values.resolution.+values.id,+values.pullrequest',
                    pagelen: 50,
                })
                .then((res) => this.getPaginatedResults(bitbucketAPI, res));

            return comments
                .filter(
                    (comment) =>
                        comment?.deleted !== true &&
                        !hasKodyMarker(comment?.content?.raw),
                )
                .map((comment) => {
                    const mappedComment: PullRequestReviewComment = {
                        id: comment?.id,
                        threadId: null, // Bitbucket comments are resolved by id,so no threadId necessary
                        body: comment?.content?.raw ?? '',
                        createdAt: comment?.created_on,
                        updatedAt: comment?.updated_on,
                        isResolved: comment.resolution ? true : false,
                        author: {
                            id: this.sanitizeUUID(comment?.user?.uuid) ?? '',
                            username: (comment?.user?.nickname as string) ?? '',
                            name: comment?.user?.display_name ?? '',
                        },
                    };
                    return mappedComment;
                })
                .sort(
                    (a, b) =>
                        new Date(b.createdAt).getTime() -
                        new Date(a.createdAt).getTime(),
                );
        } catch (error) {
            this.logger.error({
                message: 'Error to get pull requests with files',
                context: BitbucketCloudService.name,
                serviceName:
                    'BitbucketCloudService getPullRequestReviewComments',
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
    }

    async getAnsweredReviewThreadRootIds(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<Set<string> | null> {
        const { organizationAndTeamData, repository, prNumber } = params;
        try {
            const bitbucketAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!bitbucketAuthDetail) return null;

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );
            if (!workspace) return null;

            const bitbucketAPI = this.instanceBitbucketApi(bitbucketAuthDetail);

            const comments = await bitbucketAPI.pullrequests
                .listComments({
                    repo_slug: `{${repository.id}}`,
                    workspace: `{${workspace}}`,
                    pull_request_id: prNumber,
                    // Bitbucket's largest page: half the requests on a long PR.
                    pagelen: 100,
                })
                .then((res) => this.getPaginatedResults(bitbucketAPI, res));

            // Inline and PR-level findings alike are saved under the root
            // comment's id; a reply under Kody's prompt reply still counts.
            return answeredThreadRootIds(
                attachRepliesToComments(comments as any[])
                    .filter((comment) => !comment?.parent)
                    .map((comment) => ({
                        rootIds: [comment.id],
                        replies: comment.replies
                            .filter((reply: any) => reply?.deleted !== true)
                            .map((reply: any) => ({
                                body: reply?.content?.raw,
                            })),
                    })),
            );
        } catch (error) {
            this.logger.warn({
                message: `Could not read answered review threads for PR#${prNumber}`,
                context: BitbucketCloudService.name,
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

    /**
    this function is used to get all the results from a paginated response
    it will keep making requests to the next page until there are no more pages

    the type `T` is the type of the values that are paginated, most of the time
    this can be inferred from the response type and there's no need to specify it
    manually, but in some cases it might be necessary to specify it manually
    (e.g `getPaginatedResults<Schema.Diffstat>(bitbucketAPI, res)`)

    pass `options` to stop paging early instead of walking the whole history:
    - `limit`: cap the total number of items (also slices the result).
    - `stopAfterPage`: stop once a page satisfies the predicate. Useful for
      results sorted by date — e.g. stop when a page's oldest item predates a
      startDate, since every later page is older still. The predicate receives
      the just-fetched page and the accumulated results so far.
    */
    private async getPaginatedResults<T>(
        bitbucketAPI: APIClient,
        response: BitbucketResponse<{ values?: T[] }>,
        options?: {
            limit?: number;
            stopAfterPage?: (page: T[], all: T[]) => boolean;
        },
    ): Promise<T[]> {
        if (!response.data.values || !Array.isArray(response.data.values)) {
            return [];
        }

        const { limit, stopAfterPage } = options ?? {};

        let allResults = [...response.data.values];
        let currentResults = response.data;

        const shouldStop = (page: T[]): boolean =>
            (limit !== undefined && allResults.length >= limit) ||
            !!stopAfterPage?.(page, allResults);

        if (!shouldStop(response.data.values)) {
            while (bitbucketAPI.hasNextPage(currentResults)) {
                currentResults = (
                    await bitbucketAPI.getNextPage(currentResults)
                ).data;

                if (
                    currentResults.values &&
                    Array.isArray(currentResults.values)
                ) {
                    allResults = allResults.concat(currentResults.values);
                    if (shouldStop(currentResults.values)) {
                        break;
                    }
                }
            }
        }

        return limit !== undefined ? allResults.slice(0, limit) : allResults;
    }

    /** Like `getPaginatedResults`, but a page without its `values` list
     *  makes the read incomplete instead of ending it as if it were whole. */
    private async readAllPages<T>(
        bitbucketAPI: APIClient,
        response: BitbucketResponse<{ values?: T[] }>,
    ): Promise<{ values: T[]; complete: boolean }> {
        let page = response.data;
        const values: T[] = [];
        for (let read = 1; read <= MAX_PAGES; read++) {
            if (!Array.isArray(page?.values)) break;
            values.push(...page.values);
            if (!bitbucketAPI.hasNextPage(page))
                return { values, complete: true };
            if (read < MAX_PAGES)
                page = (await bitbucketAPI.getNextPage(page)).data;
        }
        return { values, complete: false };
    }

    /** Bitbucket's API returns IDs with curly braces around them (e.g. "{123}").
    This function removes the curly braces. */
    private sanitizeUUID(id: string): string {
        return id?.replace(/[{}]/g, '');
    }

    /** Extracts the username and email from a string with the following format: "Name <Email>" */
    private extractUsernameEmail(author: Schema.Author) {
        const raw = author?.raw || '';

        // (.+) = capture group #1, anything before the '<'
        // ([^<]+) = capture group #2, anything inside the '<' and '>'
        // #1<#2> = capture group #0, the entire string
        const regex = /(.+)<([^>]+)/;

        const match = raw.match(regex);

        const username = match[1] || author?.user?.display_name || raw;
        const email = match ? match[2] : raw;

        return [username.trim(), email.trim()];
    }

    private convertDiff(diff: string) {
        return diff.split('\n').slice(4).join('\n');
    }

    /**
     * Patches of `paths` under `spec`, read with ONE `commits.getDiff` for
     * the whole spec and split per file. Bitbucket Cloud rate-limits hard,
     * and a diff request per file on a large PR was enough to get 429s.
     *
     * Falls back to per-file requests, at most PER_FILE_REQUEST_CONCURRENCY
     * at a time, when the whole-spec diff fails for a reason other than a
     * rate limit, and (with `fillMissingPerFile`) for paths the whole diff
     * did not include. A 429 is rethrown: rawFetch already waited out
     * Retry-After a few times, and an empty patch would be reviewed as "no
     * change" instead of being retried.
     */
    private async readPatchesByPath(params: {
        bitbucketAPI: APIClient;
        repo: Pick<Repositories, 'id' | 'workspaceId'>;
        spec: string;
        paths: string[];
        fillMissingPerFile: boolean;
        /** Who the read is for, carried into every log line. */
        logContext: {
            organizationAndTeamData: OrganizationAndTeamData;
            prNumber: number;
        };
    }): Promise<Map<string, string | null>> {
        const { bitbucketAPI, repo, spec, paths, fillMissingPerFile } = params;
        const logMetadata = {
            organizationId:
                params.logContext.organizationAndTeamData.organizationId,
            teamId: params.logContext.organizationAndTeamData.teamId,
            prNumber: params.logContext.prNumber,
            repoId: repo.id,
            spec,
        };
        const patches = new Map<string, string | null>();
        let wholeDiffRead = false;
        // Whole-diff sections the parser could not key, or keyed to a path
        // the listing does not have: a missing path may then be a parse
        // mismatch rather than a file this diff leaves untouched.
        let parseMismatch = false;

        try {
            const diff = await bitbucketAPI.commits
                .getDiff({
                    repo_slug: `{${repo.id}}`,
                    workspace: `{${repo.workspaceId}}`,
                    spec,
                })
                .then((res) => res.data as string);
            const files = splitUnifiedDiff(diff);
            for (const file of files) {
                patches.set(file.filename, file.patch);
            }
            const sections = (diff?.match(/^diff --git /gm) ?? []).length;
            const listed = new Set(paths);
            parseMismatch =
                files.length < sections ||
                files.some((file) => !listed.has(file.filename));
            wholeDiffRead = true;
        } catch (error) {
            if (is429Error(error)) throw error;
            this.logger.warn({
                message: `Whole-PR diff failed for spec ${spec}; falling back to per-file diffs`,
                context: BitbucketCloudService.name,
                error,
                metadata: { ...logMetadata, files: paths.length },
            });
        }

        const missing = paths.filter((path) => !patches.has(path));
        if (
            !missing.length ||
            (wholeDiffRead && !fillMissingPerFile && !parseMismatch)
        ) {
            return patches;
        }
        if (wholeDiffRead && parseMismatch) {
            this.logger.warn({
                message: `Whole-PR diff for spec ${spec} did not key every file; reading ${missing.length} missing file(s) one by one`,
                context: BitbucketCloudService.name,
                metadata: { ...logMetadata, missing: missing.length },
            });
        }

        const limit = pLimit(
            BitbucketCloudService.PER_FILE_REQUEST_CONCURRENCY,
        );
        await Promise.all(
            missing.map((path) =>
                limit(async () => {
                    try {
                        const diff = await bitbucketAPI.commits
                            .getDiff({
                                repo_slug: `{${repo.id}}`,
                                workspace: `{${repo.workspaceId}}`,
                                spec,
                                path,
                            })
                            .then((res) => res.data as string);
                        patches.set(
                            path,
                            splitUnifiedDiff(diff)[0]?.patch ??
                                this.convertDiff(diff ?? ''),
                        );
                    } catch (error) {
                        if (is429Error(error)) throw error;
                        // null = the read failed, as opposed to a path absent
                        // from the map (not in the diff): callers keep it
                        this.logger.warn({
                            message: `Could not read the diff of ${path} for spec ${spec}`,
                            context: BitbucketCloudService.name,
                            error,
                            metadata: { ...logMetadata, path },
                        });
                        patches.set(path, null);
                    }
                }),
            ),
        );

        return patches;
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

            const bitbucketAPI = this.instanceBitbucketApi(authDetails);

            const repositories = <Repositories[]>(
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                )
            );

            if (!repositories?.length) {
                return false;
            }

            const targetRepo = repositories.find(
                (repo) =>
                    this.sanitizeUUID(repo.id) ===
                    this.sanitizeUUID(repositoryId),
            );

            if (!targetRepo?.workspaceId) {
                return false;
            }

            const webhookUrl =
                this.configService.get<string>(
                    'GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK',
                ) ?? process.env.GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK;

            if (!webhookUrl) {
                return false;
            }

            return await this.hasActiveWebhook(
                bitbucketAPI,
                targetRepo,
                webhookUrl,
            );
        } catch (error) {
            this.logger.error({
                message: 'Error verifying Bitbucket webhook status',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService isWebhookActive',
                error: error,
                metadata: {
                    organizationAndTeamData,
                    repositoryId,
                },
            });

            return false;
        }
    }

    private async hasActiveWebhook(
        bitbucketAPI: InstanceType<typeof Bitbucket>,
        targetRepo: Repositories,
        webhookUrl: string,
    ): Promise<boolean> {
        const existingHooks = await bitbucketAPI.webhooks
            .listForRepo({
                repo_slug: `{${this.sanitizeUUID(targetRepo.id)}}`,
                workspace: `{${this.sanitizeUUID(targetRepo.workspaceId)}}`,
                pagelen: 50,
            })
            .then((res) => this.getPaginatedResults(bitbucketAPI, res));

        return existingHooks.some(
            (hook: any) => hook?.url === webhookUrl && hook?.active !== false,
        );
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
                result.error = 'Bitbucket credential not found';
                return result;
            }

            const repositories = <Repositories[]>(
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    params.organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                )
            );

            const targetRepo = repositories?.find(
                (repo) =>
                    this.sanitizeUUID(repo.id) ===
                    this.sanitizeUUID(params.repository.id),
            );

            if (!targetRepo?.workspaceId) {
                result.error = 'Repository not found in the configured list';
                return result;
            }

            const bitbucketAPI = this.instanceBitbucketApi(authDetails);
            const repoSlug = `{${this.sanitizeUUID(targetRepo.id)}}`;
            const workspace = `{${this.sanitizeUUID(targetRepo.workspaceId)}}`;

            try {
                await bitbucketAPI.commits.list({
                    repo_slug: repoSlug,
                    workspace,
                    pagelen: 1,
                });
                result.read = 'ok';
            } catch (error) {
                result.read = isDeniedStatus(error) ? 'denied' : 'unknown';
                result.error = summarizeProviderError(error);
            }

            try {
                // Permission the provider reports for the authenticated user.
                // A credential that is not a user (or lacks the account
                // scope) cannot call this, so failure leaves `write` unknown.
                const fullName =
                    params.repository.fullName ?? targetRepo.full_name;
                const q = fullName
                    ? `repository.full_name="${fullName}"`
                    : `repository.uuid="{${this.sanitizeUUID(targetRepo.id)}}"`;
                const { data } =
                    await bitbucketAPI.user.listPermissionsForRepos({
                        q,
                        pagelen: 1,
                    });
                const permission = data?.values?.[0]?.permission;
                // `read` can still comment on pull requests, so only `none`
                // is a definite no.
                if (permission === 'write' || permission === 'admin') {
                    result.write = 'ok';
                } else if (permission === 'none') {
                    result.write = 'denied';
                }
            } catch (error) {
                result.error ??= summarizeProviderError(error);
            }

            const webhookUrl =
                this.configService.get<string>(
                    'GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK',
                ) ?? process.env.GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK;

            if (webhookUrl) {
                try {
                    result.hook = (await this.hasActiveWebhook(
                        bitbucketAPI,
                        targetRepo,
                        webhookUrl,
                    ))
                        ? 'present'
                        : 'missing';
                } catch (error) {
                    // Listing hooks needs admin on the repo; without it we
                    // cannot tell whether the hook exists.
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
            const bitbucketAPI = this.instanceBitbucketApi(authDetails);

            if (authDetails.authMode === AuthMode.TOKEN) {
                const repositories = <Repositories[]>(
                    await this.findOneByOrganizationAndTeamDataAndConfigKey(
                        params.organizationAndTeamData,
                        IntegrationConfigKey.REPOSITORIES,
                    )
                );

                const webhookUrl = this.configService.get<string>(
                    'GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK',
                );

                if (!webhookUrl) {
                    this.logger.error({
                        message: 'Bitbucket webhook URL not found',
                        context: BitbucketCloudService.name,
                    });
                    return;
                }

                // The hook URL is shared: a repository another connection
                // still lists keeps it.
                const integrationId = (
                    authDetails as { integrationId?: string }
                ).integrationId;
                const listedElsewhere = integrationId
                    ? await this.integrationConfigService.repositoryIdsListedByOtherConnections(
                          params.organizationAndTeamData.organizationId,
                          integrationId,
                      )
                    : new Set<string>();

                for (const repo of (repositories ?? []).filter(
                    (r) => !listedElsewhere.has(String(r?.id)),
                )) {
                    try {
                        const existingHooks = await bitbucketAPI.webhooks
                            .listForRepo({
                                repo_slug: `{${repo.id}}`,
                                workspace: `{${repo.workspaceId}}`,
                                pagelen: 50,
                            })
                            .then((res) =>
                                this.getPaginatedResults(bitbucketAPI, res),
                            );

                        const webhook = existingHooks.find(
                            (hook) => hook?.url === webhookUrl,
                        );

                        if (webhook) {
                            await bitbucketAPI.repositories.deleteWebhook({
                                repo_slug: `{${repo.id}}`,
                                workspace: `{${repo.workspaceId}}`,
                                uid: webhook.uuid,
                            });

                            this.logger.log({
                                message: `Webhook deleted successfully for repository ${repo.name}`,
                                context: this.deleteWebhook.name,
                                metadata: {
                                    repository: repo.name,
                                    workspace: repo.workspaceId,
                                    organizationAndTeamData:
                                        params.organizationAndTeamData,
                                },
                            });
                        }
                    } catch (error) {
                        this.logger.error({
                            message: `Error deleting Bitbucket webhook for repository ${repo.name}`,
                            context: this.deleteWebhook.name,
                            error: error,
                            metadata: {
                                repository: repo.name,
                                workspace: repo.workspaceId,
                                organizationAndTeamData:
                                    params.organizationAndTeamData,
                            },
                        });
                    }
                }
            }
        } catch (error) {
            this.logger.error({
                message: 'Error authenticating for webhook deletion',
                context: BitbucketCloudService.name,
                error: error,
                metadata: {
                    organizationAndTeamData: params.organizationAndTeamData,
                },
            });
        }
    }

    private async fetchDirectoryItems(
        bitbucketAuthDetails: any,
        workspace: string,
        repositoryId: string,
        directoryPath?: string,
    ): Promise<any[]> {
        try {
            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);
            const allItems: any[] = [];
            let hasNext = true;
            let nextPageUrl: string | null = null;
            let pageCount = 0;

            while (hasNext) {
                pageCount++;

                let response: any;

                if (directoryPath) {
                    // Para um path específico - usar source.read
                    response = await bitbucketAPI.source.read({
                        workspace: `{${workspace}}`,
                        repo_slug: `{${repositoryId}}`,
                        path: directoryPath,
                        pagelen: 50,
                        commit: 'HEAD',
                    });
                } else {
                    // Para raiz - usar source.readRoot
                    response = await bitbucketAPI.source.readRoot({
                        workspace: `{${workspace}}`,
                        repo_slug: `{${repositoryId}}`,
                        pagelen: 50,
                    });
                }

                const items = response.data?.values || [];

                allItems.push(...items);

                nextPageUrl = response.data?.next || null;
                hasNext = !!nextPageUrl;
            }

            return allItems;
        } catch (error) {
            this.logger.error({
                message: 'Error fetching directory items from Bitbucket',
                context: 'fetchDirectoryItems',
                error: error,
                metadata: { workspace, repositoryId, directoryPath },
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
            const { organizationAndTeamData, repositoryId, directoryPath } =
                params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!bitbucketAuthDetails) {
                return [];
            }

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repositoryId,
            );

            if (!workspace) {
                return [];
            }

            const items = await this.fetchDirectoryItems(
                bitbucketAuthDetails,
                workspace,
                repositoryId,
                directoryPath,
            );

            if (!items || !Array.isArray(items)) {
                return [];
            }

            const directories = items
                .filter((item: any) => {
                    const isDir = item.type === 'commit_directory';
                    return isDir;
                })
                .map((item: any) => {
                    const mapped = {
                        path: item.path,
                        type: 'directory' as const,
                        sha: item.commit?.hash || '',
                        size: undefined,
                        url: item.links?.self?.href || '',
                        hasChildren: true,
                    };
                    return mapped;
                });

            return directories;
        } catch (error) {
            this.logger.error({
                message:
                    'Error getting repository tree by directory from Bitbucket',
                context: this.getRepositoryTreeByDirectory.name,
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

    async getRepositoryTree(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
        treeType?: 'all' | 'directories' | 'files';
    }): Promise<TreeItem[]> {
        try {
            const {
                organizationAndTeamData,
                repositoryId,
                treeType = 'all',
            } = params;

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!bitbucketAuthDetails) {
                this.logger.error({
                    message: 'Bitbucket auth details not found',
                    context: this.getRepositoryTree.name,
                    metadata: { organizationAndTeamData, repositoryId },
                });
                return [];
            }

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repositoryId,
            );

            if (!workspace) {
                this.logger.error({
                    message:
                        'Workspace not found for Bitbucket repository tree',
                    context: this.getRepositoryTree.name,
                    metadata: { organizationAndTeamData, repositoryId },
                });
                return [];
            }

            // Buscar recursivamente com max_depth - mais eficiente que navegação manual
            const allItems = await this.getRepositoryTreeWithMaxDepth(
                bitbucketAuthDetails,
                workspace,
                repositoryId,
            );

            // Filtrar baseado no treeType
            if (treeType === 'directories') {
                return allItems.filter(
                    (item: any) => item.type === 'directory',
                );
            } else if (treeType === 'files') {
                return allItems.filter((item: any) => item.type === 'file');
            }

            return allItems;
        } catch (error) {
            this.logger.error({
                message: 'Error getting repository tree from Bitbucket',
                context: this.getRepositoryTree.name,
                error: error,
                metadata: {
                    organizationAndTeamData: params.organizationAndTeamData,
                    repositoryId: params.repositoryId,
                    treeType: params.treeType,
                },
            });
            return [];
        }
    }

    /**
     * Método principal que usa max_depth através do SDK do Bitbucket (que já cuida da auth)
     * Muito mais eficiente que navegação manual - usa o recurso nativo do Bitbucket API
     */
    private async getRepositoryTreeWithMaxDepth(
        bitbucketAuthDetails: any,
        workspace: string,
        repositoryId: string,
        maxDepth: number = 10, // Evitar timeout, pode ajustar conforme necessário
    ): Promise<TreeItem[]> {
        try {
            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);
            const allItems: TreeItem[] = [];
            let hasNext = true;
            let nextPageUrl: string | null = null;
            let pageNum = 1;

            while (hasNext) {
                let response: any;

                if (nextPageUrl) {
                    // Usar a URL da próxima página diretamente
                    response = await bitbucketAPI.request({
                        url: nextPageUrl,
                        method: 'GET',
                    });
                } else {
                    // Primeira requisição - usar request direto com query params
                    const queryParams = new URLSearchParams({
                        max_depth: maxDepth.toString(),
                        pagelen: '50',
                        page: pageNum.toString(),
                    });

                    const url = `/repositories/${workspace}/${repositoryId}/src/HEAD/?${queryParams.toString()}`;

                    this.logger.debug({
                        message: `Calling Bitbucket API: ${url}`,
                        context: 'getRepositoryTreeWithMaxDepth',
                        metadata: {
                            workspace,
                            repositoryId,
                            maxDepth,
                            pageNum,
                        },
                    });

                    response = await bitbucketAPI.request({
                        url: url,
                        method: 'GET',
                    });
                }

                const items = response.data?.values || [];

                this.logger.debug({
                    message: `Fetching Bitbucket tree page ${pageNum} - found ${items.length} items`,
                    context: 'getRepositoryTreeWithMaxDepth',
                    metadata: {
                        workspace,
                        repositoryId,
                        maxDepth,
                        pageNum,
                        itemsCount: items.length,
                    },
                });

                for (const item of items) {
                    // Normalizar o formato para ser compatível com GitHub
                    const normalizedItem = {
                        path: item.path,
                        type:
                            item.type === 'commit_directory'
                                ? ('directory' as const)
                                : ('file' as const),
                        sha: item.commit?.hash || '',
                        size: item.size || undefined,
                        url: item.links?.self?.href || '',
                        commit: item.commit, // Manter dados do commit se necessário
                        hasChildren: item.type === 'commit_directory', // Marcar diretórios para possível navegação futura
                    };

                    allItems.push(normalizedItem);
                }

                // Verificar se há próxima página
                nextPageUrl = response.data?.next || null;
                hasNext = !!nextPageUrl;
                pageNum++;

                // Proteção contra loops infinitos
                if (pageNum > 1000) {
                    this.logger.warn({
                        message:
                            'Too many pages in Bitbucket tree, stopping pagination',
                        context: 'getRepositoryTreeWithMaxDepth',
                        metadata: { workspace, repositoryId, pageNum },
                    });
                    break;
                }
            }

            this.logger.debug({
                message: `Successfully fetched Bitbucket tree with ${allItems.length} items`,
                context: 'getRepositoryTreeWithMaxDepth',
                metadata: {
                    workspace,
                    repositoryId,
                    totalItems: allItems.length,
                    pages: pageNum - 1,
                },
            });

            return allItems;
        } catch (error) {
            this.logger.error({
                message: 'Error getting repository tree with max_depth',
                context: 'getRepositoryTreeWithMaxDepth',
                error: error,
                metadata: { workspace, repositoryId, maxDepth },
            });

            // Se max_depth falhar (timeout 555), tentar com profundidade menor
            if (
                error instanceof Error &&
                error.message?.includes('555') &&
                maxDepth > 3
            ) {
                this.logger.warn({
                    message: 'Retrying with smaller max_depth due to timeout',
                    context: 'getRepositoryTreeWithMaxDepth',
                    metadata: {
                        workspace,
                        repositoryId,
                        previousMaxDepth: maxDepth,
                        newMaxDepth: 3,
                    },
                });

                return await this.getRepositoryTreeWithMaxDepth(
                    bitbucketAuthDetails,
                    workspace,
                    repositoryId,
                    3, // Tentar com profundidade menor
                );
            }

            // Se der erro, tentar o método recursivo fallback
            this.logger.warn({
                message:
                    'Falling back to recursive method due to max_depth failure',
                context: 'getRepositoryTreeWithMaxDepth',
                metadata: { workspace, repositoryId },
            });

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);
            return await this.getRepositoryTreeRecursiveFallback(
                bitbucketAPI,
                workspace,
                repositoryId,
                '', // currentPath vazio para começar da raiz
                [], // allItems vazio
                undefined, // commitHash será pego da resposta inicial
            );
        }
    }

    private async getRepositoryTreeRecursiveFallback(
        bitbucketAPI: any,
        workspace: string,
        repositoryId: string,
        currentPath: string = '',
        allItems: any[] = [],
        commitHash?: string, // ADICIONADO: commit hash para resolver o erro
    ): Promise<any[]> {
        try {
            let response: any;
            let hasNext = true;
            let currentApiCall: any;

            if (currentPath && commitHash) {
                // Para subdiretórios - usar source.read com commit hash
                currentApiCall = () =>
                    bitbucketAPI.source.read({
                        repo_slug: `{${repositoryId}}`,
                        workspace: `{${workspace}}`,
                        commit: commitHash, // ADICIONADO: resolver o erro "parameter required: 'commit'"
                        path: currentPath,
                        pagelen: 50,
                    });
            } else {
                // Para raiz - usar source.readRoot
                currentApiCall = () =>
                    bitbucketAPI.source.readRoot({
                        repo_slug: `{${repositoryId}}`,
                        workspace: `{${workspace}}`,
                        pagelen: 50,
                    });
            }

            while (hasNext) {
                response = await currentApiCall();
                const items = response.data?.values || [];

                for (const item of items) {
                    // Normalizar o formato do item para ser compatível com o GitHub
                    const normalizedItem = {
                        path: item.path,
                        type:
                            item.type === 'commit_directory'
                                ? 'directory'
                                : 'file',
                        sha: item.commit?.hash || '',
                        size: item.size || undefined,
                        url: item.links?.self?.href || '',
                        commit: item.commit,
                    };

                    allItems.push(normalizedItem);

                    // Se for um diretório, buscar recursivamente
                    if (item.type === 'commit_directory') {
                        const currentCommitHash =
                            commitHash || item.commit?.hash; // Usar o commit do item se não tiver

                        await this.getRepositoryTreeRecursiveFallback(
                            bitbucketAPI,
                            workspace,
                            repositoryId,
                            item.path,
                            allItems,
                            currentCommitHash, // PASSAR o commit hash para subdiretórios
                        );
                    }
                }

                // Verificar se há próxima página no mesmo nível
                const nextUrl = response.data?.next;
                if (nextUrl) {
                    // Usar a URL da próxima página
                    currentApiCall = () =>
                        bitbucketAPI.request({
                            url: nextUrl,
                            method: 'GET',
                        });
                } else {
                    hasNext = false;
                }
            }

            return allItems;
        } catch (error) {
            this.logger.error({
                message: `Error getting repository tree recursively for path: ${currentPath}`,
                context: 'getRepositoryTreeRecursiveFallback',
                error: error,
                metadata: { workspace, repositoryId, currentPath, commitHash },
            });
            return allItems; // Retorna o que já foi coletado até agora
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
                    message: 'Repository ID is required to get files',
                    context: BitbucketCloudService.name,
                    metadata: { organizationAndTeamData, repository },
                });

                return listingFailed(
                    params.throwOnError,
                    'Repository ID is required',
                );
            }

            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!bitbucketAuthDetails) {
                this.logger.warn({
                    message: 'Bitbucket auth details not found',
                    context: BitbucketCloudService.name,
                    metadata: { organizationAndTeamData, repository },
                });

                return listingFailed(
                    params.throwOnError,
                    'Bitbucket authentication details not found',
                );
            }

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            if (!workspace) {
                this.logger.warn({
                    message: 'Workspace not found for repository',
                    context: BitbucketCloudService.name,
                    metadata: { organizationAndTeamData, repository },
                });

                return listingFailed(
                    params.throwOnError,
                    'Workspace not found for repository',
                );
            }

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            let branch = filters?.branch;

            if (!branch || branch.length === 0) {
                branch = await this.getDefaultBranch({
                    organizationAndTeamData,
                    repository,
                });

                if (!branch) {
                    this.logger.warn({
                        message: 'Default branch not found for repository',
                        context: BitbucketCloudService.name,
                        metadata: { organizationAndTeamData, repository },
                    });

                    return listingFailed(
                        params.throwOnError,
                        'Default branch not found',
                    );
                }
            }

            const commitsResponse = await bitbucketAPI.commits.list({
                repo_slug: `{${repository.id}}`,
                workspace: `{${workspace}}`,
                include: branch,
                pagelen: 1,
            });

            const commit = commitsResponse.data.values?.[0];

            if (!commit || !commit.hash) {
                this.logger.warn({
                    message: `No commit found on branch ${branch} for repository ${repository.name}`,
                    context: BitbucketCloudService.name,
                    metadata: { organizationAndTeamData, repository, branch },
                });

                return listingFailed(
                    params.throwOnError,
                    'No commit found on the branch',
                );
            }

            const fileResponse = await bitbucketAPI.source.read({
                repo_slug: `{${repository.id}}`,
                workspace: `{${workspace}}`,
                commit: commit?.hash,
                path: '/',
                max_depth: 999,
            });

            const fileTrees = await this.getPaginatedResults(
                bitbucketAPI,
                fileResponse,
            );

            const files = fileTrees
                .filter((file) => file.type === 'commit_file')
                .map((file) => this.transformRepositoryFile(file));

            const { filePatterns, excludePatterns, maxFiles = 1000 } = filters;

            const filteredFiles: RepositoryFile[] = [];
            for (const file of files) {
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
                message: `Retrieved ${filteredFiles.length} files from repository ${repository.name}`,
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService getRepositoryAllFiles',
                metadata: {
                    params,
                    totalFilesFound: fileTrees.length,
                },
            });

            return filteredFiles;
        } catch (error) {
            this.logger.error({
                message: 'Error to get repository files',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService getRepositoryAllFiles',
                error: error,
                metadata: {
                    params,
                },
            });

            return listingFailed(
                params.throwOnError,
                'Failed to get repository files',
                error,
            );
        }
    }

    async updateResponseToComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        commentId: string;
        body: string;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<any | null> {
        const {
            organizationAndTeamData,
            commentId,
            body,
            repository,
            prNumber,
        } = params;

        try {
            const bitbucketAuthDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!bitbucketAuthDetails) {
                this.logger.error({
                    message: 'Bitbucket auth details not found',
                    context: BitbucketCloudService.name,
                    serviceName:
                        'BitbucketCloudService updateResponseToComment',
                    metadata: { organizationAndTeamData, repository, prNumber },
                });
                return null;
            }

            const bitbucketAPI =
                this.instanceBitbucketApi(bitbucketAuthDetails);

            const workspace = await this.getWorkspaceFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            if (!workspace) {
                this.logger.error({
                    message: 'Workspace not found for repository',
                    context: BitbucketCloudService.name,
                    serviceName:
                        'BitbucketCloudService updateResponseToComment',
                    metadata: { organizationAndTeamData, repository, prNumber },
                });
                return null;
            }

            const response = await bitbucketAPI.pullrequests.updateComment({
                repo_slug: `{${repository.id}}`,
                workspace: `{${workspace}}`,
                pull_request_id: prNumber,
                comment_id: Number(commentId),
                // @ts-expect-error: _body is required but not typed in the library
                _body: {
                    content: {
                        raw: body,
                    },
                },
            });

            return response.data;
        } catch (error) {
            this.logger.error({
                message: 'Error updating response to comment',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService updateResponseToComment',
                error: error,
                metadata: {
                    params,
                },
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
                message: 'Error checking if PR is draft',
                context: BitbucketCloudService.name,
                serviceName: 'BitbucketCloudService isDraftPullRequest',
                error: error,
                metadata: {
                    params,
                },
            });
            return false;
        }
    }

    //#region Transformers

    /**
     * Transforms a raw commit from the Bitbucket API into the standard Commit interface.
     * @param rawCommit The raw commit data from Bitbucket.
     * @returns A Commit object.
     */
    private transformCommit(rawCommit: Schema.Commit): Commit {
        const [name, email] = this.extractUsernameEmail(rawCommit?.author);

        return {
            sha: rawCommit.hash ?? '',
            commit: {
                author: {
                    id: this.sanitizeUUID(rawCommit.author?.user?.uuid) ?? '',
                    name: name ?? '',
                    email: email ?? '',
                    date: rawCommit.date ?? '',
                },
                message: rawCommit.message ?? '',
            },
            parents:
                rawCommit.parents
                    ?.map((parent) => ({
                        sha: parent.hash ?? '',
                    }))
                    .filter((parent) => parent.sha) ?? [],
        };
    }

    private readonly _prStateMap = new Map<
        Schema.Pullrequest['state'],
        PullRequestState
    >([
        ['OPEN', PullRequestState.OPENED],
        ['MERGED', PullRequestState.MERGED],
        ['DECLINED', PullRequestState.CLOSED],
        ['SUPERSEDED', PullRequestState.CLOSED],
    ]);

    private readonly _prStateMapReversed = new Map<
        PullRequestState,
        Schema.Pullrequest['state'][]
    >([
        [PullRequestState.OPENED, ['OPEN']],
        [PullRequestState.MERGED, ['MERGED']],
        [PullRequestState.CLOSED, ['DECLINED']],
        [PullRequestState.ALL, ['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED']],
    ]);

    private readonly _prClosedStates: Array<Schema.Pullrequest['state']> = [
        'DECLINED',
        'SUPERSEDED',
        'MERGED',
    ];

    /**
     * Transforms a raw pull request object from the Bitbucket API into the standard PullRequest interface.
     * @param pullRequest - The raw pull request data from the Bitbucket API.
     * @param organizationAndTeamData - The organization and team context.
     * @returns A PullRequest object.
     */
    private transformPullRequest(
        pullRequest: Schema.Pullrequest,
        organizationAndTeamData: OrganizationAndTeamData,
    ): PullRequest {
        return {
            id: pullRequest?.id?.toString() ?? '',
            number: pullRequest?.id ?? -1,
            pull_number: pullRequest?.id ?? -1, // TODO: remove, legacy, use number
            organizationId: organizationAndTeamData?.organizationId ?? '',
            title: pullRequest?.title ?? '',
            body: pullRequest?.summary?.raw ?? '',
            state:
                this._prStateMap.get(pullRequest?.state) ??
                PullRequestState.ALL,
            prURL: pullRequest?.links?.html?.href ?? '',
            repository:
                pullRequest?.source?.repository?.full_name ??
                pullRequest?.source?.repository?.name ??
                '', // TODO: remove, legacy, use repositoryData
            repositoryId:
                this.sanitizeUUID(
                    pullRequest?.source?.repository?.uuid ?? '',
                ) ?? '', // TODO: remove, legacy, use repositoryData
            repositoryData: {
                id:
                    this.sanitizeUUID(
                        pullRequest?.source?.repository?.uuid ?? '',
                    ) ?? '',
                name:
                    pullRequest?.source?.repository?.full_name ??
                    pullRequest?.source?.repository?.name ??
                    '',
            },
            message: pullRequest?.title ?? '',
            created_at: pullRequest?.created_on ?? '',
            closed_at: this._prClosedStates?.includes(pullRequest?.state)
                ? (pullRequest?.updated_on ?? '')
                : '',
            updated_at: pullRequest?.updated_on ?? '',
            merged_at:
                pullRequest?.state === 'MERGED'
                    ? (pullRequest?.updated_on ?? '')
                    : '',
            participants:
                pullRequest?.participants?.map((p) => ({
                    id: this.sanitizeUUID(p?.user?.uuid ?? '') ?? '',
                })) ?? [],
            reviewers:
                pullRequest?.reviewers?.map((r) => ({
                    id: this.sanitizeUUID(r?.uuid ?? '') ?? '',
                })) ?? [],
            sourceRefName: pullRequest?.source?.branch?.name ?? '', // TODO: remove, legacy, use head.ref
            head: {
                ref: pullRequest?.source?.branch?.name ?? '',
                sha: pullRequest?.source?.commit?.hash ?? '',
                repo: {
                    id:
                        this.sanitizeUUID(
                            pullRequest?.source?.repository?.uuid ?? '',
                        ) ?? '',
                    name: pullRequest?.source?.repository?.name ?? '',
                    defaultBranch:
                        pullRequest?.source?.repository?.mainbranch?.name ?? '',
                    fullName: pullRequest?.source?.repository?.full_name ?? '',
                },
            },
            targetRefName: pullRequest?.destination?.branch?.name ?? '', // TODO: remove, legacy, use base.ref
            base: {
                ref: pullRequest?.destination?.branch?.name ?? '',
                sha: pullRequest?.destination?.commit?.hash ?? '',
                repo: {
                    id:
                        this.sanitizeUUID(
                            pullRequest?.destination?.repository?.uuid ?? '',
                        ) ?? '',
                    name: pullRequest?.destination?.repository?.name ?? '',
                    defaultBranch:
                        pullRequest?.destination?.repository?.mainbranch
                            ?.name ?? '',
                    fullName:
                        pullRequest?.destination?.repository?.full_name ?? '',
                },
            },
            user: {
                login:
                    (pullRequest?.author as any)?.account_id ??
                    pullRequest?.author?.uuid ??
                    '',
                name: pullRequest?.author?.display_name ?? '',
                id: this.sanitizeUUID(pullRequest?.author?.uuid ?? '') ?? '',
            },
            isDraft: (pullRequest?.draft as boolean | undefined) ?? false,
        };
    }

    private transformRepositoryFile(file: Schema.Treeentry): RepositoryFile {
        return {
            filename: file?.path?.split('/').pop() ?? '',
            sha: '', // Bitbucket does not provide file SHA in the tree entry
            size: -1, // Bitbucket does not provide file size in the tree entry
            path: file?.path ?? '',
            type: file?.type ?? 'blob',
        };
    }

    async getRepositoryContentBatch(
        _params: any,
    ): Promise<Map<string, any> | null> {
        // Not implemented for Bitbucket Cloud — callers fall back to
        // per-file `getRepositoryContentFile`.
        return null;
    }

    async getUsersByUsername(_params: any): Promise<Map<string, any> | null> {
        // Not implemented for Bitbucket Cloud — callers fall back to
        // per-user `getUserByUsername`.
        return null;
    }
    // ---- Kody Runtime (code-management.interface.ts optional methods) ----

    /** Full hashes of abbreviated ones: a commit never changes, so a resolution is kept (bounded). */
    private readonly fullHashes = new Map<string, string>();

    /** Basic auth of the stored API token / app password; null when there is none to send. */
    private runtimeAuthHeader(
        detail: BitbucketAuthDetail | undefined,
    ): string | null {
        const user = detail?.email ?? detail?.username;
        if (!user || !detail?.appPassword) return null;
        if (detail.authMode && detail.authMode !== AuthMode.TOKEN) return null;
        const secret = decrypt(detail.appPassword);
        if (!secret) return null;
        return `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}`;
    }

    /** One API GET through the per-credential rate gate (safeFetch); the credential is never logged. */
    private async runtimeApiGet(
        detail: BitbucketAuthDetail,
        auth: string,
        path: string,
    ): Promise<Response> {
        return this.safeFetch(
            `https://api.bitbucket.org/2.0${path}`,
            { headers: { Authorization: auth, Accept: 'application/json' } },
            (detail as any)?.[LOG_CONTEXT],
        );
    }

    /** The workspace and repository path segments (`{uuid}` each), or null when the repository is not the team's. */
    private async runtimeRepoPath(
        organizationAndTeamData: OrganizationAndTeamData,
        repositoryId: string,
    ): Promise<string | null> {
        const id = String(repositoryId ?? '').replace(/[{}]/g, '');
        const workspace = await this.getWorkspaceFromRepository(
            organizationAndTeamData,
            id,
        );
        if (!workspace || !id) return null;
        const ws = String(workspace).replace(/[{}]/g, '');
        return `/repositories/${encodeURIComponent(`{${ws}}`)}/${encodeURIComponent(`{${id}}`)}`;
    }

    private async runtimeCredential(
        organizationAndTeamData: OrganizationAndTeamData,
    ) {
        const detail = await this.getAuthDetails(organizationAndTeamData);
        const auth = this.runtimeAuthHeader(detail);
        if (!auth) {
            throw new RepositoryDownloadTokenError(
                'unsupported_auth',
                'A Bitbucket Cloud source download needs a stored API token or app password',
            );
        }
        return { detail, auth };
    }

    /** The full 40-hex hash of a commit named by an abbreviated one (PR payloads give 12 chars); the input when it cannot be read. */
    async resolveFullCommitHash(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
        hash: string;
    }): Promise<string> {
        const { hash } = params;
        if (
            !hash ||
            COMMIT_SHA_PATTERN.test(hash) ||
            !/^[0-9a-f]{7,39}$/.test(hash)
        )
            return hash;
        const key = `${params.repositoryId}\0${hash}`;
        const kept = this.fullHashes.get(key);
        if (kept) return kept;
        try {
            const { detail, auth } = await this.runtimeCredential(
                params.organizationAndTeamData,
            );
            const repo = await this.runtimeRepoPath(
                params.organizationAndTeamData,
                params.repositoryId,
            );
            if (!repo) return hash;
            const res = await this.runtimeApiGet(
                detail,
                auth,
                `${repo}/commit/${hash}?fields=hash`,
            );
            if (res.status !== 200) {
                await res.body?.cancel().catch(() => undefined);
                return hash;
            }
            const full = (await res.json())?.hash;
            if (
                typeof full !== 'string' ||
                !COMMIT_SHA_PATTERN.test(full) ||
                !full.startsWith(hash)
            )
                return hash;
            if (this.fullHashes.size >= 2_000)
                this.fullHashes.delete(this.fullHashes.keys().next().value);
            this.fullHashes.set(key, full);
            return full;
        } catch {
            return hash;
        }
    }

    /** Hosts an archive download may be redirected to; the credential never goes past bitbucket.org. */
    private static readonly ARCHIVE_REDIRECT_HOST =
        /^(?:bitbucket\.org|bbuseruploads\.s3\.amazonaws\.com|[a-z0-9-]+\.bitbucket\.org)$/;

    /**
     * The commit's tarball (`bitbucket.org/{workspace}/{repo}/get/{sha}.tar.gz`,
     * one top-level directory), downloaded with the stored credential in the
     * Authorization header, never the URL. Redirects are followed by hand: only
     * to https hosts of Bitbucket's own, and the credential is dropped as soon
     * as a hop leaves bitbucket.org.
     */
    async streamRepositoryArchive(
        params: RepositoryArchiveRequest,
    ): Promise<RepositoryArchiveAnswer> {
        if (!COMMIT_SHA_PATTERN.test(params.sha ?? '')) {
            throw new RepositoryDownloadTokenError(
                'invalid_repository_id',
                'A source archive needs a full commit SHA',
            );
        }
        const { detail, auth } = await this.runtimeCredential(
            params.organizationAndTeamData,
        );
        const repo = await this.runtimeRepoPath(
            params.organizationAndTeamData,
            params.repository.id,
        );
        if (!repo) return { status: 404 };
        // The web archive route takes the slugs, not the uuids: read them from the API.
        const info = await this.runtimeApiGet(
            detail,
            auth,
            `${repo}?fields=full_name`,
        );
        if (info.status !== 200) {
            await info.body?.cancel().catch(() => undefined);
            return { status: info.status };
        }
        const fullName = (await info.json())?.full_name;
        if (
            typeof fullName !== 'string' ||
            !/^[\w.-]+\/[\w.-]+$/.test(fullName)
        )
            return { status: 502 };

        let url = new URL(
            `https://bitbucket.org/${fullName}/get/${params.sha}.tar.gz`,
        );
        let withAuth = true;
        for (let hop = 0; hop <= 5; hop++) {
            const response = await fetch(url, {
                headers: withAuth ? { Authorization: auth } : {},
                redirect: 'manual',
                signal: params.signal,
            });
            const location = response.headers.get('location');
            if (response.status >= 300 && response.status < 400 && location) {
                await response.body?.cancel().catch(() => undefined);
                const next = new URL(location, url);
                if (
                    next.protocol !== 'https:' ||
                    !BitbucketCloudService.ARCHIVE_REDIRECT_HOST.test(
                        next.hostname.toLowerCase(),
                    )
                ) {
                    return { status: 502 };
                }
                if (next.hostname.toLowerCase() !== 'bitbucket.org')
                    withAuth = false;
                url = next;
                continue;
            }
            if (response.status !== 200 || !response.body) {
                await response.body?.cancel().catch(() => undefined);
                return {
                    status: response.status === 200 ? 502 : response.status,
                };
            }
            const length = Number(response.headers.get('content-length'));
            return {
                status: 200,
                body: response.body,
                ...(Number.isSafeInteger(length) && length > 0
                    ? { contentLength: length }
                    : {}),
                format: 'tar.gz',
                apiHost: 'api.bitbucket.org',
            };
        }
        return { status: 508 };
    }

    /** Bitbucket Cloud has one API host; a connection without a usable credential throws unsupported_auth. */
    async repositorySourceApiHost(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<string> {
        await this.runtimeCredential(organizationAndTeamData);
        return 'api.bitbucket.org';
    }

    /** The main branch and its head hash, from the API (no cache). Null when the repository or branch is not there. */
    async getDefaultBranchHead(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
    }): Promise<{ branch: string; sha: string } | null> {
        const { detail, auth } = await this.runtimeCredential(
            params.organizationAndTeamData,
        );
        const repo = await this.runtimeRepoPath(
            params.organizationAndTeamData,
            params.repository.id,
        );
        if (!repo) return null;
        const info = await this.runtimeApiGet(
            detail,
            auth,
            `${repo}?fields=mainbranch.name`,
        );
        if (info.status === 404) return null;
        if (info.status !== 200)
            throw new Error(
                `Bitbucket answered ${info.status} for the repository`,
            );
        const branch = (await info.json())?.mainbranch?.name;
        if (typeof branch !== 'string' || !branch) return null;
        const ref = await this.runtimeApiGet(
            detail,
            auth,
            `${repo}/refs/branches/${encodeURIComponent(branch)}?fields=target.hash`,
        );
        if (ref.status === 404) return null;
        if (ref.status !== 200)
            throw new Error(
                `Bitbucket answered ${ref.status} for the default branch`,
            );
        const sha = (await ref.json())?.target?.hash;
        return typeof sha === 'string' && COMMIT_SHA_PATTERN.test(sha)
            ? { branch, sha }
            : null;
    }

    /** One file at an exact commit; null when it is not there or is a directory. Larger than maxBytes throws. */
    async getFileContentAtRef(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        path: string;
        ref: string;
        maxBytes: number;
    }): Promise<string | null> {
        const { detail, auth } = await this.runtimeCredential(
            params.organizationAndTeamData,
        );
        const repo = await this.runtimeRepoPath(
            params.organizationAndTeamData,
            params.repository.id,
        );
        if (!repo) return null;
        const filePath = params.path
            .replace(/^\/+/, '')
            .split('/')
            .map(encodeURIComponent)
            .join('/');
        const at = `${repo}/src/${encodeURIComponent(params.ref)}/${filePath}`;
        // The raw route answers a directory with a listing: ask its type and size first.
        const meta = await this.runtimeApiGet(
            detail,
            auth,
            `${at}?format=meta`,
        );
        if (meta.status === 404) return null;
        if (meta.status !== 200)
            throw new Error(
                `Bitbucket answered ${meta.status} for ${params.path}`,
            );
        const info = await meta.json();
        if (info?.type !== 'commit_file') return null;
        if (typeof info.size === 'number' && info.size > params.maxBytes) {
            throw new Error(
                `${params.path} is ${info.size} bytes, more than ${params.maxBytes}`,
            );
        }
        const raw = await this.runtimeApiGet(detail, auth, at);
        if (raw.status === 404) return null;
        if (raw.status !== 200)
            throw new Error(
                `Bitbucket answered ${raw.status} for ${params.path}`,
            );
        const text = await raw.text();
        if (Buffer.byteLength(text) > params.maxBytes) {
            throw new Error(
                `${params.path} is larger than ${params.maxBytes} bytes`,
            );
        }
        return text;
    }

    /** A pull request comment as Bitbucket Cloud stores it, read within its PR. */
    async readComment(
        params: ReadCommentParams,
    ): Promise<StoredComment | null | undefined> {
        const commentId = Number(params.commentId);
        const pullRequestId = Number(params.pullRequestNumber);
        const repositoryId = String(params.repository.id ?? '').replace(
            /[{}]/g,
            '',
        );
        if (
            !Number.isSafeInteger(commentId) ||
            !Number.isSafeInteger(pullRequestId) ||
            !repositoryId
        ) {
            return undefined;
        }
        try {
            const authDetails = await this.getAuthDetails(
                params.organizationAndTeamData,
            );
            const workspace = await this.getWorkspaceFromRepository(
                params.organizationAndTeamData,
                repositoryId,
            );
            const bitbucketAPI = authDetails
                ? this.instanceBitbucketApi(authDetails)
                : undefined;
            if (!workspace || !bitbucketAPI) {
                return undefined;
            }
            const { data } = await bitbucketAPI.pullrequests.getComment({
                comment_id: commentId,
                pull_request_id: pullRequestId,
                repo_slug: `{${repositoryId}}`,
                workspace: `{${String(workspace).replace(/[{}]/g, '')}}`,
            });
            if (!data || data.deleted) {
                return null;
            }
            const comment = data as any;
            return {
                login: comment.user?.nickname ?? '',
                authorId: comment.user?.uuid
                    ? this.sanitizeUUID(comment.user.uuid)
                    : undefined,
                body: comment.content?.raw ?? '',
                pullRequestNumber: Number(
                    comment.pullrequest?.id ?? pullRequestId,
                ),
            };
        } catch (error) {
            if (providerErrorStatus(error) === 404) {
                return null;
            }
            this.logger.warn({
                message: 'Could not read a pull request comment',
                context: BitbucketCloudService.name,
                error,
                metadata: {
                    organizationId:
                        params.organizationAndTeamData.organizationId,
                    repositoryId,
                    reason: summarizeProviderError(error),
                },
            });
            return undefined;
        }
    }

    /**
     * Write or admin on the repository, from the workspace's repository
     * permissions (effective, groups included). That API needs a workspace
     * admin credential: anything it does not answer is undefined, never a no.
     */
    async userCanWrite(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name?: string };
        userId?: string | number;
        login?: string;
    }): Promise<boolean | undefined> {
        const raw = String(params.userId ?? '').replace(/[{}]/g, '');
        const uuid = /^[0-9a-f-]{36}$/i.test(raw) ? raw : undefined;
        const accountId =
            !uuid && params.login && /^[\w:-]{1,128}$/.test(params.login)
                ? params.login
                : undefined;
        if (!uuid && !accountId) return undefined;
        try {
            const { detail, auth } = await this.runtimeCredential(
                params.organizationAndTeamData,
            );
            const id = String(params.repository.id ?? '').replace(/[{}]/g, '');
            const workspace = await this.getWorkspaceFromRepository(
                params.organizationAndTeamData,
                id,
            );
            if (!workspace) return undefined;
            const ws = encodeURIComponent(
                `{${String(workspace).replace(/[{}]/g, '')}}`,
            );
            const q = encodeURIComponent(
                uuid
                    ? `user.uuid="{${uuid}}"`
                    : `user.account_id="${accountId}"`,
            );
            const res = await this.runtimeApiGet(
                detail,
                auth,
                `/workspaces/${ws}/permissions/repositories/${encodeURIComponent(`{${id}}`)}?q=${q}`,
            );
            if (res.status !== 200) {
                await res.body?.cancel().catch(() => undefined);
                return undefined;
            }
            // An answer without the list says nothing: undefined, never a no.
            const values: unknown = (await res.json())?.values;
            if (!Array.isArray(values)) return undefined;
            if (values.length === 0) return false;
            return values.some(
                (v) => v?.permission === 'admin' || v?.permission === 'write',
            );
        } catch (error) {
            this.logger.warn({
                message: "Could not read a user's permission on the repository",
                context: BitbucketCloudService.name,
                error,
                metadata: {
                    organizationId:
                        params.organizationAndTeamData.organizationId,
                    repositoryId: params.repository.id,
                },
            });
            return undefined;
        }
    }
}
