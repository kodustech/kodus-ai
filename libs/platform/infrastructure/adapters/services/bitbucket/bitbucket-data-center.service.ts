import {
    COMMIT_SHA_PATTERN,
    RepositoryDownloadTokenError,
} from '../github/repository-download-token';
import type {
    RepositoryArchiveAnswer,
    RepositoryArchiveRequest,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/repository-archive.type';
import { codeHostCredentialRefusal } from '../code-host-credential-refusal';
import { isTransientProviderError } from '../transient-provider-error';
import { withChangeRequestExitNote } from '@libs/common/utils/codeManagement/changeRequestNote';
import { connectionScope } from '@libs/integrations/domain/integrations/utils/connection-scope';
import { assertGitServerUrlAllowed } from '../git-server-url.guard';
import {
    integrationGuardedFetch,
    integrationRequestGuard,
} from '@libs/llm/gateway-address-guard';
import {
    isFileMatchingGlob,
    isFileMatchingGlobCaseInsensitive,
} from '@libs/common/utils/glob-utils';
import { createLogger } from '@libs/core/log/logger';
import {
    deriveWebhookSecret,
    signsExistingWebhooks,
} from '@libs/common/utils/webhooks/webhookSignature';
import {
    is429Error,
    isTransientFetchError,
} from '@libs/core/infrastructure/http/rate-limit-retry';
import {
    BadRequestException,
    ConflictException,
    Inject,
    Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import pLimit from 'p-limit';
import { v4 } from 'uuid';

import { decrypt, encrypt } from '@libs/common/utils/crypto';
import {
    CreateAuthIntegrationResult,
    CreateAuthIntegrationStatus,
    IntegrationCategory,
    IntegrationConfigKey,
    PlatformType,
    PullRequestState,
} from '@libs/core/domain/enums';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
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
import {
    IIntegrationService,
    INTEGRATION_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrations/contracts/integration.service.contracts';
import { IntegrationEntity } from '@libs/integrations/domain/integrations/entities/integration.entity';
import { MCPManagerService } from '@libs/mcp-server/services/mcp-manager.service';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';
import {
    CodeManagementConnectionStatus,
    ICodeManagementService,
} from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';
import type {
    ReadCommentParams,
    StoredComment,
} from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';
import { Repositories } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositories.type';
import {
    PullRequest,
    PullRequestAuthor,
    PullRequestCodeReviewTime,
    PullRequestReviewState,
    PullRequestWithFiles,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import {
    FileChange,
    Repository,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { RepositoryFile } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositoryFile.type';
import {
    isDeniedStatus,
    RepositoryAccessDiagnosis,
    providerErrorStatus,
    summarizeProviderError,
    UNKNOWN_REPOSITORY_ACCESS,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositoryAccessDiagnosis.type';
import {
    EMPTY_REPO_SEED_COMMIT_MESSAGE,
    EMPTY_REPO_SEED_CONTENT,
    EMPTY_REPO_SEED_PATH,
} from '../code-management-defaults.constants';
import { formatBitbucketSuggestionBody } from '@libs/common/utils/codeManagement/bitbucket-suggestion-comment';
import { answeredThreadRootIds } from '@libs/common/utils/codeManagement/answered-review-threads';
import {
    getTranslationsForLanguageByCategory,
    TranslationsCategory,
} from '@libs/common/utils/translations/translations';
import { LanguageValue } from '@libs/core/domain/enums/language-parameter.enum';
import {
    CodeManagementIssue,
    GetIssueParams,
    ListIssuesParams,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/issues.type';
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

const FILES_PAGE_SIZE = 1000;
const MAX_FILE_PAGES = 200;

/**
 * The configured repository a call is about. Matched by id: a slug repeats
 * across projects (`PAY/api`, `SHIP/api`), so the name is used only when no id
 * was given, and only when exactly one configured repository has it.
 */
export function findConfiguredRepository(
    repositories: Repositories[],
    repository: { id?: string | number | null; name?: string | null },
): Repositories | null {
    const hasId = repository?.id != null && repository.id !== '';
    if (hasId) {
        const byId = repositories.find(
            (r) => String(r.id) === String(repository.id),
        );
        // Some callers (the MCP PR tools) send the name as the id when they
        // have no id: only then is the name tried, under the same rule.
        if (byId || String(repository.id) !== repository?.name) {
            return byId ?? null;
        }
    }
    if (!repository?.name) {
        return null;
    }
    const byName = repositories.filter((r) => r.name === repository.name);
    return byName.length === 1 ? byName[0] : null;
}

@Injectable()
export class BitbucketDataCenterService implements Omit<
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
    private readonly logger = createLogger(BitbucketDataCenterService.name);

    /** Per-file PR diff reads run at most this many at a time. */
    private static readonly PER_FILE_DIFF_CONCURRENCY = 5;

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

    // Bitbucket Data Center / Server has no built-in issue tracker (issues are a
    // Bitbucket Cloud-only feature; Server users track work in Jira). These
    // satisfy the contract for the routing wrapper and return empty so the
    // generic issues MCP degrades gracefully on Server.
    async listIssues(
        _params: ListIssuesParams,
    ): Promise<CodeManagementIssue[]> {
        this.logger.warn({
            message:
                'listIssues called on Bitbucket Data Center, which has no issue tracker',
            context: BitbucketDataCenterService.name,
        });
        return [];
    }

    async getIssue(
        _params: GetIssueParams,
    ): Promise<CodeManagementIssue | null> {
        this.logger.warn({
            message:
                'getIssue called on Bitbucket Data Center, which has no issue tracker',
            context: BitbucketDataCenterService.name,
        });
        return null;
    }

    /**
     * Helper to create a pre-configured Axios instance for Bitbucket Data Center
     */
    private getAxiosInstance(authDetails: BitbucketAuthDetail): AxiosInstance {
        if (!authDetails.host) {
            throw new BadRequestException(
                'Host URL is required for Bitbucket Data Center integration.',
            );
        }

        // Clean up host URL to prevent double slashes
        const baseURL = authDetails.host.replace(/\/+$/, '');
        const token = decrypt(authDetails.appPassword);

        const headers: Record<string, string> = {
            'Accept': 'application/json',
            'Content-Type': 'application/json',
        };

        // Data Center supports Personal Access Tokens (Bearer) or Basic Auth
        if (authDetails.authMode === AuthMode.TOKEN) {
            headers['Authorization'] = `Bearer ${token}`;
        } else {
            const basic = Buffer.from(
                `${authDetails.username}:${token}`,
            ).toString('base64');
            headers['Authorization'] = `Basic ${basic}`;
        }

        return axios.create({
            baseURL: `${baseURL}/rest/api/1.0`,
            headers,
            timeout: 30000,
            // The host is the org's: the socket judges what it resolves to, and
            // every redirect hop is judged again (gateway-address-guard.ts).
            ...integrationRequestGuard(`${baseURL}/rest/api/1.0`, 'Git server'),
        });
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

            return {
                ...bitbucketAuthDetail,
                authMode: bitbucketAuthDetail?.authMode || AuthMode.TOKEN,
            };
        } catch (err) {
            this.logger.error({
                message: 'Error getting auth details for Bitbucket Data Center',
                context: BitbucketDataCenterService.name,
                error: err,
                metadata: { organizationAndTeamData },
            });
            throw err;
        }
    }

    async authenticateWithToken(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        token: string;
        username?: string;
        email?: string;
        host?: string;
        authMode?: AuthMode;
        newConnection?: boolean;
    }): Promise<CreateAuthIntegrationResult> {
        const {
            organizationAndTeamData,
            token,
            username,
            email,
            authMode = AuthMode.TOKEN,
        } = params;
        // Typed or pasted from the browser bar: spaces around it, and often
        // no scheme, which no request can be built from.
        const host = params.host?.trim();
        const authDetails: BitbucketAuthDetail = {
            username: username || '',
            appPassword: encrypt(token),
            authMode,
            email,
            host,
        };
        let integrationId: string | undefined;

        try {
            if (!host) {
                throw new BadRequestException(
                    'Host is required for Bitbucket Data Center.',
                );
            }

            if (!/^https?:\/\//i.test(host)) {
                throw new BadRequestException(
                    'Include https:// in the Bitbucket Data Center URL, for example https://bitbucket.example.com.',
                );
            }

            await assertGitServerUrlAllowed(host);

            const axiosClient = this.getAxiosInstance(authDetails);

            // Test the connection with the endpoint the setup reads next: a
            // token that may list repositories is what Kodus needs, and asking
            // /projects first refused tokens that can read repos but not
            // administer projects.
            const repos = await axiosClient.get('/repos?limit=1');

            // A 200 is not proof that Bitbucket answered: an SSO login page
            // also answers 200, with HTML in the body. Only the paginated
            // shape the repository picker reads proves the token works, and an
            // empty page is a valid answer.
            if (repos.status !== 200 || !Array.isArray(repos.data?.values)) {
                throw new BadRequestException(
                    'Bitbucket Data Center failed to validate the provided token.',
                );
            }

            // Bitbucket identifies the authenticated principal in X-AUSERID.
            // Proxies may strip it. The labels endpoint requires authentication
            // without requiring a personal profile for project or repo tokens.
            if (!/^[1-9]\d*$/.test(repos.headers?.['x-auserid'] ?? '')) {
                const identity = await axiosClient
                    .get('/labels?limit=1')
                    .catch((error: unknown) => {
                        const status = axios.isAxiosError(error)
                            ? error.response?.status
                            : undefined;
                        // A restricted or missing labels route can still allow user profiles.
                        if (
                            status === 403 ||
                            status === 404 ||
                            status === 405
                        ) {
                            return axiosClient.get(
                                '/profile/recent/repos?limit=1',
                            );
                        }
                        throw error;
                    });
                if (
                    ![200, 201].includes(identity.status) ||
                    !Array.isArray(identity.data?.values)
                ) {
                    throw new BadRequestException(
                        'Bitbucket Data Center failed to validate the provided token.',
                    );
                }
            }

            integrationId = (
                await this.addAccessToken(
                    organizationAndTeamData,
                    authDetails,
                    {
                        newConnection: params.newConnection,
                    },
                )
            )?.uuid;
        } catch (err) {
            const linkError = toIntegrationLinkError(
                err,
                'Bitbucket Data Center',
            );
            logIntegrationLinkFailure(this.logger, {
                provider: 'Bitbucket Data Center',
                context: BitbucketDataCenterService.name,
                err,
                linkError,
                // Named fields only: params carries the PAT.
                metadata: {
                    organizationAndTeamData,
                    host,
                },
            });
            throw linkError;
        }

        return {
            success: true,
            status: CreateAuthIntegrationStatus.SUCCESS,
            integrationId,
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
                context: BitbucketDataCenterService.name,
                serviceName:
                    'BitbucketDataCenterService findOneByOrganizationAndTeamDataAndConfigKey',
                error: err,
                metadata: {
                    organizationAndTeamData,
                    configKey,
                },
            });
            throw new BadRequestException(err);
        }
    }

    async verifyConnection(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<CodeManagementConnectionStatus> {
        try {
            const { organizationAndTeamData } = params;

            if (!organizationAndTeamData.organizationId) {
                return {
                    platformName: PlatformType.BITBUCKET,
                    isSetupComplete: false,
                    hasConnection: false,
                    config: {},
                };
            }

            // A pair belongs to one team: another team in the org has not
            // connected until it sets up its own.
            const bitbucketOrg = await this.integrationService.findOne({
                organization: { uuid: organizationAndTeamData.organizationId },
                team: { uuid: organizationAndTeamData.teamId },
                ...connectionScope(organizationAndTeamData),
                status: true,
                platform: PlatformType.BITBUCKET,
            });

            const bitbucketRepositories =
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                );

            const hasRepositories =
                Array.isArray(bitbucketRepositories) &&
                bitbucketRepositories.length > 0;
            const hasAuthDetails =
                !!bitbucketOrg?.authIntegration?.authDetails?.appPassword;

            return {
                platformName: PlatformType.BITBUCKET,
                isSetupComplete: hasRepositories && hasAuthDetails,
                hasConnection: !!bitbucketOrg,
                config: {
                    hasRepositories: hasRepositories,
                    status: bitbucketRepositories?.installationStatus,
                    host:
                        bitbucketOrg?.authIntegration?.authDetails?.host ?? '',
                    // A credential update keeps the sign-in mode: a password
                    // sent as a token would not authenticate.
                    authMode:
                        bitbucketOrg?.authIntegration?.authDetails?.authMode ===
                        AuthMode.BASIC
                            ? AuthMode.BASIC
                            : AuthMode.TOKEN,
                },
                category: IntegrationCategory.CODE_MANAGEMENT,
            };
        } catch (err) {
            this.logger.error({
                message: 'Error verifying Data Center connection',
                context: BitbucketDataCenterService.name,
                error: err,
                metadata: { params },
            });
            throw new BadRequestException(err);
        }
    }

    async getRepositories(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<Repositories[]> {
        try {
            const { organizationAndTeamData } = params;
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!authDetails) return [];

            const axiosClient = this.getAxiosInstance(authDetails);

            // `/repos` lists every repository the user can see, one page at
            // a time; stopping at the first page silently drops the rest.
            const dataCenterRepos: any[] = [];
            let start = 0;
            for (;;) {
                const response = await axiosClient.get(
                    `/repos?limit=1000&start=${start}`,
                );
                const page = response?.data;
                dataCenterRepos.push(...(page?.values || []));

                if (
                    page?.isLastPage !== false ||
                    typeof page?.nextPageStart !== 'number' ||
                    page.nextPageStart <= start
                ) {
                    break;
                }
                start = page.nextPageStart;
            }

            const integration = await this.integrationService.findOne({
                organization: { uuid: organizationAndTeamData.organizationId },
                team: { uuid: organizationAndTeamData.teamId },
                ...connectionScope(organizationAndTeamData),
                platform: PlatformType.BITBUCKET,
            });

            const integrationConfig =
                await this.integrationConfigService.findOne({
                    integration: { uuid: integration?.uuid },
                    configKey: IntegrationConfigKey.REPOSITORIES,
                    team: { uuid: organizationAndTeamData.teamId },
                });

            return dataCenterRepos.map((repo: any): Repositories => {
                const cloneUrl =
                    repo.links?.clone?.find((link: any) => link.name === 'http')
                        ?.href || '';

                return {
                    id: repo.id.toString(), // DC uses numeric IDs
                    name: repo.slug ?? repo.name,
                    http_url: cloneUrl,
                    avatar_url: '', // Bitbucket DC typically handles avatars differently
                    organizationName: repo.project.key,
                    visibility: repo.public ? 'public' : 'private',
                    selected:
                        integrationConfig?.configValue?.some(
                            (r: any) =>
                                r?.name === repo.slug || r?.name === repo.name,
                        ) ?? false,
                    default_branch: 'master', // Requires separate call to /branches/default to get reliably in DC
                    workspaceId: repo.project.key, // We map Project Key -> Workspace ID for continuity
                    project: {
                        id: repo.project.id.toString(),
                        name: repo.project.name ?? '',
                    },
                    lastActivityAt: undefined, // Requires separate calls in DC
                    archived: Boolean(repo.archived),
                    fork: Boolean(repo.origin),
                    mirror: false,
                };
            });
        } catch (error) {
            this.logger.error({
                message:
                    'Error getting repositories from Bitbucket Data Center',
                context: BitbucketDataCenterService.name,
                error,
                metadata: { params },
            });
            throw new BadRequestException(error);
        }
    }

    async updateAuthIntegration(params: any): Promise<any> {
        await this.integrationService.update(
            { uuid: params.integrationId },
            { status: true },
        );

        return await this.authIntegrationService.update(
            { uuid: params.authIntegrationId },
            {
                status: true,
                authDetails: params?.authDetails,
            },
        );
    }

    async addAccessToken(
        organizationAndTeamData: OrganizationAndTeamData,
        authDetails: BitbucketAuthDetail,
        options: { newConnection?: boolean } = {},
    ): Promise<IntegrationEntity> {
        return this.integrationService.saveCodeManagementAuth(
            organizationAndTeamData,
            PlatformType.BITBUCKET,
            authDetails,
            {
                // A Cloud credential before this one on the same connection:
                // its repository ids are Cloud's, and it must pick this
                // server's.
                resetsSelection: (previous) => !isDataCenterAuth(previous),
                newConnection: options.newConnection,
            },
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

    async getPullRequests(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository?: { id: string; name: string };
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
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) return [];

            const axiosClient = this.getAxiosInstance(authDetails);

            const allRepositories = <Repositories[]>(
                    await this.integrationConfigService.findOne({
                        team: { uuid: organizationAndTeamData.teamId },
                        configKey: IntegrationConfigKey.REPOSITORIES,
                    })
                )?.configValue || [];

            let reposToProcess = allRepositories;
            if (repository?.name || repository?.id) {
                const match = findConfiguredRepository(
                    allRepositories,
                    repository,
                );
                reposToProcess = match ? [match] : [];
            }

            const pullRequests: PullRequest[] = [];

            // Map standard states to Data Center states
            let stateFilter = 'ALL';
            if (filters.state === PullRequestState.OPENED) stateFilter = 'OPEN';
            if (filters.state === PullRequestState.MERGED)
                stateFilter = 'MERGED';
            if (filters.state === PullRequestState.CLOSED)
                stateFilter = 'DECLINED';

            for (const repo of reposToProcess) {
                const projectKey = repo.workspaceId; // Mapped in getRepositories
                const repoSlug = repo.name;

                let isLastPage = false;
                let start = 0;

                while (!isLastPage) {
                    const response = await axiosClient.get(
                        `/projects/${projectKey}/repos/${repoSlug}/pull-requests`,
                        {
                            params: {
                                state: stateFilter,
                                limit: 100,
                                start: start,
                                order: 'NEWEST',
                            },
                        },
                    );

                    const data = response.data;
                    const prs = data.values || [];

                    for (const pr of prs) {
                        // Apply in-memory filters (dates, author)
                        const createdDate = new Date(pr.createdDate);
                        let isValid = true;

                        if (
                            filters.startDate &&
                            createdDate < filters.startDate
                        )
                            isValid = false;
                        if (filters.endDate && createdDate > filters.endDate)
                            isValid = false;
                        if (
                            filters.author &&
                            pr.author?.user?.displayName !== filters.author
                        )
                            isValid = false;
                        if (
                            filters.branch &&
                            pr.toRef?.displayId !== filters.branch
                        )
                            isValid = false;

                        if (isValid) {
                            pullRequests.push(
                                this.transformDataCenterPR(
                                    pr,
                                    organizationAndTeamData,
                                    repo,
                                ),
                            );
                        }
                    }

                    isLastPage = data.isLastPage;
                    start = data.nextPageStart;
                }
            }

            return pullRequests;
        } catch (error) {
            this.logger.error({
                message:
                    'Error fetching pull requests from Bitbucket Data Center',
                context: BitbucketDataCenterService.name,
                error,
                metadata: { params },
            });
            return [];
        }
    }

    async getPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<PullRequest | null> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!authDetails || !repository.id) return null;

            const allRepositories = <Repositories[]>(
                    await this.integrationConfigService.findOne({
                        team: { uuid: organizationAndTeamData.teamId },
                        configKey: IntegrationConfigKey.REPOSITORIES,
                    })
                )?.configValue || [];

            const repoConfig = findConfiguredRepository(
                allRepositories,
                repository,
            );
            if (!repoConfig) return null;

            const axiosClient = this.getAxiosInstance(authDetails);
            const projectKey = repoConfig.workspaceId;
            const repoSlug = repoConfig.name;

            const response = await axiosClient.get(
                `/projects/${projectKey}/repos/${repoSlug}/pull-requests/${prNumber}`,
            );

            return this.transformDataCenterPR(
                response.data,
                organizationAndTeamData,
                repoConfig,
            );
        } catch (error) {
            this.logger.error({
                message: `Error getting pull request #${params.prNumber} from Data Center`,
                context: BitbucketDataCenterService.name,
                error,
            });
            return null;
        }
    }

    async getCommits(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository?: Partial<Repository>;
        filters?: {
            startDate?: Date;
            endDate?: Date;
            author?: string;
            branch?: string;
        };
    }) {
        const { organizationAndTeamData, repository, filters = {} } = params;

        try {
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) return [];

            const axiosClient = this.getAxiosInstance(authDetails);

            const allRepositories = <Repositories[]>(
                    await this.integrationConfigService.findOne({
                        team: { uuid: organizationAndTeamData.teamId },
                        configKey: IntegrationConfigKey.REPOSITORIES,
                    })
                )?.configValue || [];

            let reposToProcess = allRepositories;
            if (repository?.name || repository?.id) {
                const match = findConfiguredRepository(
                    allRepositories,
                    repository,
                );
                reposToProcess = match ? [match] : [];
            }

            const commits = [];

            for (const repo of reposToProcess) {
                const projectKey = repo.workspaceId;
                const repoSlug = repo.name;

                const response = await axiosClient.get(
                    `/projects/${projectKey}/repos/${repoSlug}/commits`,
                    {
                        params: {
                            until: filters.branch, // 'until' is the branch/ref in DC
                            limit: 100,
                        },
                    },
                );

                const rawCommits = response.data?.values || [];

                for (const rawCommit of rawCommits) {
                    let isValid = true;
                    const commitDate = new Date(rawCommit.authorTimestamp);

                    if (filters.startDate && commitDate < filters.startDate)
                        isValid = false;
                    if (filters.endDate && commitDate > filters.endDate)
                        isValid = false;
                    if (
                        filters.author &&
                        rawCommit.author?.name !== filters.author
                    )
                        isValid = false;

                    if (isValid) {
                        commits.push({
                            sha: rawCommit.id,
                            commit: {
                                author: {
                                    id:
                                        rawCommit.author?.emailAddress ||
                                        rawCommit.author?.name, // DC doesn't guarantee UUIDs for authors
                                    name:
                                        rawCommit.author?.displayName ||
                                        rawCommit.author?.name,
                                    email: rawCommit.author?.emailAddress || '',
                                    date: commitDate.toISOString(),
                                },
                                message: rawCommit.message,
                            },
                            parents:
                                rawCommit.parents?.map((p: any) => ({
                                    sha: p.id,
                                })) || [],
                        });
                    }
                }
            }

            return commits;
        } catch (error) {
            this.logger.error({
                message: 'Error fetching commits from Bitbucket Data Center',
                context: BitbucketDataCenterService.name,
                error,
            });
            return [];
        }
    }

    async getCloneParams(params: {
        repository: Pick<
            Repository,
            'id' | 'defaultBranch' | 'fullName' | 'name'
        >;
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<any> {
        try {
            const authDetails = await this.getAuthDetails(
                params.organizationAndTeamData,
            );
            if (!authDetails)
                throw new BadRequestException('Installation not found');

            const allRepositories = <Repositories[]>(
                    await this.integrationConfigService.findOne({
                        team: { uuid: params.organizationAndTeamData.teamId },
                        configKey: IntegrationConfigKey.REPOSITORIES,
                    })
                )?.configValue || [];

            const repoConfig = findConfiguredRepository(
                allRepositories,
                params.repository,
            );
            const projectKey =
                repoConfig?.workspaceId ||
                params.repository.fullName?.split('/')[0];

            // Clean host URL and construct clone URL for Data Center
            const baseURL = authDetails.host?.replace(/\/+$/, '') || '';
            const cloneUrl = `${baseURL}/scm/${projectKey?.toLowerCase()}/${params.repository.name?.toLowerCase()}.git`;

            return {
                organizationId: params?.organizationAndTeamData?.organizationId,
                repositoryId: params?.repository?.id,
                repositoryName: params?.repository?.name,
                url: cloneUrl,
                branch: params?.repository?.defaultBranch || 'master',
                provider: PlatformType.BITBUCKET,
                auth: {
                    username: authDetails.username,
                    type: authDetails.authMode,
                    token: decrypt(authDetails.appPassword),
                },
            };
        } catch (error) {
            this.logger.error({
                message: 'Failed to generate clone params for Data Center',
                context: BitbucketDataCenterService.name,
                error: error.message,
                metadata: params,
            });
            return null;
        }
    }

    private transformDataCenterPR(
        pr: any,
        organizationAndTeamData: OrganizationAndTeamData,
        repoConfig: Repositories,
    ): PullRequest {
        let state = PullRequestState.ALL;
        if (pr.state === 'OPEN') state = PullRequestState.OPENED;
        if (pr.state === 'MERGED') state = PullRequestState.MERGED;
        if (pr.state === 'DECLINED') state = PullRequestState.CLOSED;

        return {
            id: pr.id.toString(),
            number: pr.id,
            pull_number: pr.id,
            organizationId: organizationAndTeamData.organizationId,
            title: pr.title || '',
            body: pr.description || '',
            state: state,
            prURL: pr.links?.self?.[0]?.href || '',
            repository: repoConfig.name,
            repositoryId: repoConfig.id,
            repositoryData: {
                id: repoConfig.id,
                name: repoConfig.name,
            },
            message: pr.title || '',
            created_at: new Date(pr.createdDate).toISOString(),
            updated_at: new Date(pr.updatedDate).toISOString(),
            closed_at: pr.closedDate
                ? new Date(pr.closedDate).toISOString()
                : '',
            merged_at:
                pr.state === 'MERGED'
                    ? new Date(pr.updatedDate).toISOString()
                    : '',
            participants:
                pr.participants?.map((p: any) => ({
                    id: p.user?.name || '',
                })) || [],
            reviewers:
                pr.reviewers?.map((r: any) => ({ id: r.user?.name || '' })) ||
                [],
            sourceRefName: pr.fromRef?.displayId || '',
            head: {
                ref: pr.fromRef?.displayId || '',
                sha: pr.fromRef?.latestCommit || '',
                repo: {
                    id: pr.fromRef?.repository?.id?.toString() || '',
                    name: pr.fromRef?.repository?.slug || '',
                    defaultBranch: 'master',
                    fullName: `${pr.fromRef?.repository?.project?.key}/${pr.fromRef?.repository?.slug}`,
                },
            },
            targetRefName: pr.toRef?.displayId || '',
            base: {
                ref: pr.toRef?.displayId || '',
                sha: pr.toRef?.latestCommit || '',
                repo: {
                    id: pr.toRef?.repository?.id?.toString() || '',
                    name: pr.toRef?.repository?.slug || '',
                    defaultBranch: 'master',
                    fullName: `${pr.toRef?.repository?.project?.key}/${pr.toRef?.repository?.slug}`,
                },
            },
            user: {
                login: pr.author?.user?.name || '',
                name: pr.author?.user?.displayName || '',
                id: pr.author?.user?.name || '', // Using username as ID since DC doesn't guarantee UUIDs
            },
            isDraft:
                pr.title?.toLowerCase().startsWith('wip:') ||
                pr.title?.toLowerCase().startsWith('[draft]'),
        };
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

        const repositories = <Repositories[]>((
            await this.integrationConfigService.findOne({
                team: { uuid: organizationAndTeamData.teamId },
                configKey: IntegrationConfigKey.REPOSITORIES,
            })
        )?.configValue || []);

        if (!repositories.length) {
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
            provider: 'Bitbucket Data Center',
            permissionHint:
                'Creating a repository webhook needs the Repository admin permission.',
        };

        if (!repositories.length) {
            return { configured: [], failed: {}, notAttempted: [] };
        }

        const webhookUrl =
            this.configService.get<string>(
                'GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK',
            ) ?? process.env.GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK;
        let axiosClient: ReturnType<
            BitbucketDataCenterService['getAxiosInstance']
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

            if (!authDetails) {
                throw new Error(
                    'No Bitbucket Data Center credential is stored for this team',
                );
            }

            host = authDetails.host;
            signExisting = signsExistingWebhooks(authDetails);
            axiosClient = this.getAxiosInstance(authDetails);
        } catch (error) {
            this.logger.error({
                message: 'Could not start Bitbucket Data Center webhook setup',
                context: BitbucketDataCenterService.name,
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
                const path = `/projects/${repo.workspaceId}/repos/${repo.name}/webhooks`;
                const existingHooksRes = await axiosClient.get(path);
                const existingHooks = existingHooksRes?.data?.values || [];

                const existing = existingHooks.find(
                    (hook: any) => hook?.url === webhookUrl,
                );

                const body = {
                    name: 'Kodus Webhook',
                    url: webhookUrl,
                    active: true,
                    events: [
                        'pr:opened',
                        'pr:modified',
                        'pr:reviewer:updated',
                        'pr:comment:added',
                        'pr:merged',
                        'pr:declined',
                        // Kody Runtime: new commits on a PR and default-branch pushes.
                        'pr:from_ref_updated',
                        'repo:refs_changed',
                    ],
                    configuration: {
                        secret: deriveWebhookSecret({
                            platformType: PlatformType.BITBUCKET,
                            host,
                            repositoryId: repo.id,
                        }),
                    },
                };

                if (existing && !signExisting) {
                    // Only the secret upgrade, or an integration already
                    // signed, rewrites a hook that exists.
                    unsigned += 1;
                    return;
                }

                if (existing) {
                    // Data Center never returns a hook's secret, so a hook
                    // that may predate it is updated rather than compared
                    // first. A hook someone paused stays paused, and events
                    // added to it stay. The update replaces the hook, so what
                    // an admin set on it (its name, SSL verification, other
                    // configuration) is sent back as it was.
                    await axiosClient.put(`${path}/${existing.id}`, {
                        ...body,
                        name: existing.name ?? body.name,
                        ...(typeof existing.sslVerificationRequired ===
                        'boolean'
                            ? {
                                  sslVerificationRequired:
                                      existing.sslVerificationRequired,
                              }
                            : {}),
                        configuration: {
                            ...(existing.configuration ?? {}),
                            ...body.configuration,
                        },
                        active: existing.active ?? true,
                        events: [
                            ...new Set([
                                ...body.events,
                                ...(existing.events ?? []),
                            ]),
                        ],
                    });
                    return;
                }

                await axiosClient.post(path, body);

                this.logger.log({
                    message: 'Bitbucket Data Center webhook created',
                    context: BitbucketDataCenterService.name,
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
            message: 'Bitbucket Data Center webhook setup finished',
            context: BitbucketDataCenterService.name,
            metadata: {
                organizationAndTeamData,
                configured: result.configured.length,
                failed: Object.keys(result.failed).length,
                notAttempted: result.notAttempted.length,
            },
        });

        return result;
    }

    async isWebhookActive(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
    }): Promise<boolean> {
        try {
            const { organizationAndTeamData, repositoryId } = params;
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) return false;

            const repositories = <Repositories[]>(
                    await this.integrationConfigService.findOne({
                        team: { uuid: organizationAndTeamData.teamId },
                        configKey: IntegrationConfigKey.REPOSITORIES,
                    })
                )?.configValue || [];

            const targetRepo = repositories.find((r) => r.id === repositoryId);
            if (!targetRepo) return false;

            const webhookUrl =
                this.configService.get<string>(
                    'GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK',
                ) ?? process.env.GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK;

            const axiosClient = this.getAxiosInstance(authDetails);
            const response = await axiosClient.get(
                `/projects/${targetRepo.workspaceId}/repos/${targetRepo.name}/webhooks`,
            );

            return (
                response.data.values?.some(
                    (hook: any) => hook?.url === webhookUrl && hook?.active,
                ) ?? false
            );
        } catch (error) {
            this.logger.error({
                message: 'Error checking webhook status in Data Center',
                context: BitbucketDataCenterService.name,
                error,
            });
            return false;
        }
    }

    async diagnoseRepositoryAccess(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; fullName?: string };
    }): Promise<RepositoryAccessDiagnosis> {
        // `write` stays unknown: Data Center reports repository permissions
        // only through admin listings, not for the authenticated user.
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
                    await this.integrationConfigService.findOne({
                        team: { uuid: params.organizationAndTeamData.teamId },
                        configKey: IntegrationConfigKey.REPOSITORIES,
                    })
                )?.configValue || [];

            const targetRepo = repositories.find(
                (r) => r.id === params.repository.id,
            );
            if (!targetRepo) {
                result.error = 'Repository not found in the configured list';
                return result;
            }

            const axiosClient = this.getAxiosInstance(authDetails);
            const repoPath = `/projects/${targetRepo.workspaceId}/repos/${targetRepo.name}`;

            try {
                await axiosClient.get(`${repoPath}/commits`, {
                    params: { limit: 1 },
                });
                result.read = 'ok';
            } catch (error) {
                result.read = isDeniedStatus(error) ? 'denied' : 'unknown';
                result.error = summarizeProviderError(error);
            }

            const webhookUrl =
                this.configService.get<string>(
                    'GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK',
                ) ?? process.env.GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK;

            if (webhookUrl) {
                try {
                    const response = await axiosClient.get(
                        `${repoPath}/webhooks`,
                    );
                    result.hook = response.data?.values?.some(
                        (hook: any) => hook?.url === webhookUrl && hook?.active,
                    )
                        ? 'present'
                        : 'missing';
                } catch (error) {
                    // Listing hooks needs repository admin; without it we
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

    async createCommentInPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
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
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) return null;

            const allRepositories = <Repositories[]>(
                    await this.integrationConfigService.findOne({
                        team: { uuid: organizationAndTeamData.teamId },
                        configKey: IntegrationConfigKey.REPOSITORIES,
                    })
                )?.configValue || [];

            const repoConfig = findConfiguredRepository(
                allRepositories,
                repository,
            );
            if (!repoConfig) return null;

            const axiosClient = this.getAxiosInstance(authDetails);

            const response = await axiosClient.post(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}/comments`,
                { text: overallComment },
            );

            return response.data;
        } catch (error) {
            this.logger.error({
                message: `Error creating global comment on DC PR #${params.prNumber}`,
                context: BitbucketDataCenterService.name,
                error,
            });
            return null;
        }
    }

    async mergePullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        prNumber: number;
        repository: { id: string; name: string };
    }) {
        try {
            const { organizationAndTeamData, prNumber, repository } = params;
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) return null;

            const allRepositories = <Repositories[]>(
                    await this.integrationConfigService.findOne({
                        team: { uuid: organizationAndTeamData.teamId },
                        configKey: IntegrationConfigKey.REPOSITORIES,
                    })
                )?.configValue || [];

            const repoConfig = allRepositories.find(
                (r) => r.id === repository.id,
            );
            if (!repoConfig) return null;

            const axiosClient = this.getAxiosInstance(authDetails);
            const prPath = `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}`;

            // Bitbucket DC requires the current PR version to merge
            const prRes = await axiosClient.get(prPath);
            const prVersion = prRes.data.version;

            await axiosClient.post(`${prPath}/merge`, null, {
                params: { version: prVersion },
            });

            this.logger.log({
                message: `Merged DC pull request #${prNumber}`,
                context: BitbucketDataCenterService.name,
            });
        } catch (error) {
            this.logger.error({
                message: `Error merging DC PR #${params.prNumber}`,
                context: BitbucketDataCenterService.name,
                error,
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
        const authDetails = await this.getAuthDetails(organizationAndTeamData);
        const repoConfig = await this.getRepoConfig(
            organizationAndTeamData,
            repository.id || repository.name,
        );
        if (!authDetails || !repoConfig) {
            throw new Error('Bitbucket Data Center repository not found');
        }
        await this.getAxiosInstance(authDetails).put(
            `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}/participants/${authDetails.username}`,
            { status: 'UNAPPROVED' },
        );
        return 1;
    }

    /**
     * Clears the NEEDS_WORK status `requestChangesPullRequest` sets, on the
     * same participant path it used.
     */
    async dismissOwnPullRequestChangeRequests(params: {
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
                `Could not read Kody's change request on PR #${prNumber}`,
            );
        }
        if (state !== PullRequestReviewState.CHANGES_REQUESTED) return 0;
        const [authDetails, repoConfig, currentUser] = await Promise.all([
            this.getAuthDetails(organizationAndTeamData),
            this.getRepoConfig(
                organizationAndTeamData,
                repository.id || repository.name,
            ),
            this.getCurrentUser({ organizationAndTeamData }),
        ]);
        if (!authDetails || !repoConfig || !currentUser) {
            throw new Error('Bitbucket Data Center repository not found');
        }
        await this.getAxiosInstance(authDetails).put(
            `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}/participants/${currentUser.id}`,
            { user: { name: currentUser.id }, status: 'UNAPPROVED' },
        );
        return 1;
    }

    async approvePullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        prNumber: number;
        repository: { id: string; name: string };
    }) {
        try {
            const { organizationAndTeamData, prNumber, repository } = params;
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) return null;

            const allRepositories = <Repositories[]>(
                    await this.integrationConfigService.findOne({
                        team: { uuid: organizationAndTeamData.teamId },
                        configKey: IntegrationConfigKey.REPOSITORIES,
                    })
                )?.configValue || [];

            const repoConfig = allRepositories.find(
                (r) => r.id === repository.id,
            );
            if (!repoConfig) return null;

            const axiosClient = this.getAxiosInstance(authDetails);

            await axiosClient.put(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}/participants/${authDetails.username}`,
                {
                    status: 'APPROVED',
                },
            );
        } catch (error) {
            this.logger.error({
                message: `Error approving DC pull request #${params.prNumber}`,
                context: BitbucketDataCenterService.name,
                error,
            });
            return null;
        }
    }

    async getFilesByPullRequestId(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
    }): Promise<any[] | null> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) return null;

            const allRepositories = <Repositories[]>(
                    await this.integrationConfigService.findOne({
                        team: { uuid: organizationAndTeamData.teamId },
                        configKey: IntegrationConfigKey.REPOSITORIES,
                    })
                )?.configValue || [];

            const repoConfig = allRepositories.find(
                (r) => r.id === repository.id,
            );
            if (!repoConfig) return null;

            const axiosClient = this.getAxiosInstance(authDetails);

            // 1. Fetch the PR to get the latest source commit hash (fromRef)
            const prResponse = await axiosClient.get(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}`,
            );
            const sourceCommit =
                prResponse.data?.fromRef?.latestCommit ||
                prResponse.data?.fromRef?.id;

            // 2. Fetch the list of changed files
            const changesResponse = await axiosClient.get(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}/changes`,
                { params: { limit: 1000 } },
            );

            const files = changesResponse.data.values || [];

            // 3. One diff for the whole PR, split per file. Only a file it
            // does not cover (or the whole read, when the host cut it short)
            // is read on its own, a few at a time. Contents are not read
            // here: callers fetch them per kept file (getRepositoryContentFile).
            const repoPath = `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}`;
            const patches = await this.readPullRequestPatches({
                axiosClient,
                repoPath,
                prNumber,
                paths: files.map((file: any) => file.path.toString),
                organizationAndTeamData,
            });

            return files.map((file: any) => {
                const filePath = file.path.toString;
                const unified = patches.get(filePath);
                return {
                    filename: filePath,
                    previous_filename: file.srcPath?.toString,
                    sha: sourceCommit,
                    status:
                        file.type === 'MODIFY'
                            ? 'modified'
                            : file.type === 'ADD'
                              ? 'added'
                              : 'removed',
                    additions: unified?.additions ?? 0,
                    deletions: unified?.deletions ?? 0,
                    changes:
                        (unified?.additions ?? 0) + (unified?.deletions ?? 0),
                    patch: unified?.patch || null,
                    content: null,
                    blob_url: null,
                    contents_url: null,
                    raw_url: null,
                };
            });
        } catch (error) {
            // A rate-limited listing is not a PR with no files
            if (is429Error(error)) throw error;
            this.logger.error({
                message: `Error getting fully populated files for DC PR #${params.prNumber}`,
                context: BitbucketDataCenterService.name,
                error,
            });
            return null;
        }
    }

    /**
     * Patches for a PR's files keyed by path: the PR's whole diff in one
     * request, then a per-file read (at most PER_FILE_DIFF_CONCURRENCY at a
     * time) for any path it does not cover, or for all of them when the host
     * truncated it or the read failed. A 429 is rethrown, never turned into
     * an empty patch.
     */
    private async readPullRequestPatches(params: {
        axiosClient: { get: (url: string, config?: any) => Promise<any> };
        repoPath: string;
        prNumber: number;
        paths: string[];
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<
        Map<string, { patch: string; additions: number; deletions: number }>
    > {
        const { axiosClient, repoPath, prNumber, paths } = params;
        const logMetadata = {
            organizationId: params.organizationAndTeamData.organizationId,
            teamId: params.organizationAndTeamData.teamId,
            repoPath,
            prNumber,
        };
        const patches = new Map<
            string,
            { patch: string; additions: number; deletions: number }
        >();
        const add = (path: string, diff: any) => {
            const unified = this.toUnifiedPatch(diff);
            const previous = patches.get(path);
            patches.set(path, {
                patch: (previous?.patch ?? '') + unified.patch,
                additions: (previous?.additions ?? 0) + unified.additions,
                deletions: (previous?.deletions ?? 0) + unified.deletions,
            });
        };

        try {
            const { data } = await axiosClient.get(
                `${repoPath}/pull-requests/${prNumber}/diff`,
            );
            const diffs = data?.diffs || [];
            if (data?.truncated || diffs.some((diff) => diff?.truncated)) {
                this.logger.warn({
                    message: `Whole diff of PR#${prNumber} was truncated; reading files one by one`,
                    context: BitbucketDataCenterService.name,
                    metadata: { ...logMetadata, files: paths.length },
                });
            } else {
                for (const diff of diffs) {
                    const path =
                        diff.destination?.toString ?? diff.source?.toString;
                    if (path) add(path, diff);
                }
            }
        } catch (error) {
            if (is429Error(error)) throw error;
            this.logger.warn({
                message: `Whole diff of PR#${prNumber} failed; reading files one by one`,
                context: BitbucketDataCenterService.name,
                error,
                metadata: { ...logMetadata, files: paths.length },
            });
        }

        const missing = paths.filter((path) => !patches.has(path));
        const limit = pLimit(
            BitbucketDataCenterService.PER_FILE_DIFF_CONCURRENCY,
        );
        await Promise.all(
            missing.map((path) =>
                limit(async () => {
                    try {
                        const { data } = await axiosClient.get(
                            `${repoPath}/pull-requests/${prNumber}/diff`,
                            { params: { path, limit: 1000 } },
                        );
                        for (const diff of data?.diffs || []) add(path, diff);
                    } catch (error) {
                        // A rate limit is not an empty diff: let the job retry
                        if (is429Error(error)) throw error;
                        this.logger.error({
                            message: `Could not fetch diff for ${path}`,
                            context: BitbucketDataCenterService.name,
                            metadata: { ...logMetadata, filePath: path },
                            error,
                        });
                    }
                }),
            ),
        );

        return patches;
    }

    /** Data Center returns diffs as JSON hunks; rebuilds the unified patch. */
    private toUnifiedPatch(diff: any): {
        patch: string;
        additions: number;
        deletions: number;
    } {
        let patch = '';
        let additions = 0;
        let deletions = 0;

        for (const hunk of diff?.hunks || []) {
            patch += `@@ -${hunk.sourceLine || 0},${hunk.sourceSpan || 0} +${hunk.destinationLine || 0},${hunk.destinationSpan || 0} @@\n`;

            for (const segment of hunk.segments || []) {
                const prefix =
                    segment.type === 'ADDED'
                        ? '+'
                        : segment.type === 'REMOVED'
                          ? '-'
                          : ' ';

                if (segment.type === 'ADDED')
                    additions += segment.lines?.length || 0;
                if (segment.type === 'REMOVED')
                    deletions += segment.lines?.length || 0;

                for (const line of segment.lines || []) {
                    patch += `${prefix}${line.line}\n`;
                }
            }
        }

        return { patch, additions, deletions };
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
        const metadata = {
            organizationId: organizationAndTeamData?.organizationId,
            repositoryId: repository?.id,
            prNumber,
            baseBranch,
            baseSha,
            headSha,
        };

        try {
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const repoConfig = await this.getRepoConfig(
                organizationAndTeamData,
                repository.id || repository.name,
            );
            if (!authDetails || !repoConfig) return null;

            const axiosClient = this.getAxiosInstance(authDetails);
            const repoPath = `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}`;

            // The target the review saw, when known: the PR's live one moves
            // when its target branch is rewritten, as a stacked PR's lower
            // branch is (#2872).
            const target =
                baseSha ||
                (await axiosClient.get(`${repoPath}/pull-requests/${prNumber}`))
                    .data?.toRef?.latestCommit;
            if (!target) {
                throw new Error('PR has no target commit');
            }

            // What `from` has that `to` does not: the PR's own changes.
            const { data } = await axiosClient.get(`${repoPath}/compare/diff`, {
                params: { from: headSha, to: target },
            });

            const diffs = data?.diffs || [];
            if (data?.truncated || diffs.some((diff) => diff?.truncated)) {
                this.logger.warn({
                    message: `Compare for PR#${prNumber} at ${headSha} was truncated`,
                    context: BitbucketDataCenterService.name,
                    metadata: { ...metadata, reason: 'compare_truncated' },
                });
                return null;
            }

            return diffs.map((diff) => {
                const source = diff.source?.toString;
                const destination = diff.destination?.toString;
                const unified = this.toUnifiedPatch(diff);
                return {
                    filename: destination ?? source,
                    previous_filename:
                        source && destination && source !== destination
                            ? source
                            : undefined,
                    status: !source
                        ? 'added'
                        : !destination
                          ? 'removed'
                          : source !== destination
                            ? 'renamed'
                            : 'modified',
                    additions: unified.additions,
                    deletions: unified.deletions,
                    changes: unified.additions + unified.deletions,
                    patch: unified.patch,
                } as FileChange;
            });
        } catch (error) {
            // A rate limit is not a missing diff: the caller must not answer it
            // with a full review.
            if (is429Error(error)) throw error;
            this.logger.warn({
                message: `Could not read the diff of PR#${prNumber} at ${headSha}`,
                context: BitbucketDataCenterService.name,
                error,
                metadata: { ...metadata, reason: 'compare_failed' },
            });
            return null;
        }
    }

    async uploadFiles(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        branchName?: string;
        baseBranch?: string;
        files: any[];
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
        } = params;

        try {
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) return false;

            const allRepositories = <Repositories[]>(
                    await this.integrationConfigService.findOne({
                        team: { uuid: organizationAndTeamData.teamId },
                        configKey: IntegrationConfigKey.REPOSITORIES,
                    })
                )?.configValue || [];

            const repoConfig = allRepositories.find(
                (r) => r.id === repository.id,
            );
            if (!repoConfig) return false;

            const axiosClient = this.getAxiosInstance(authDetails);
            const projectKey = repoConfig.workspaceId;
            const repoSlug = repoConfig.name;

            const resolvedBranchName = branchName || baseBranch || 'master';
            const resolvedMessage = message || 'Automated commit';

            // 1. Create the branch if it doesn't exist (assuming baseBranch is provided and differs)
            if (resolvedBranchName !== baseBranch) {
                try {
                    // Check if branch exists
                    await axiosClient.get(
                        `/projects/${projectKey}/repos/${repoSlug}/branches/default`,
                    );

                    // Note: Branch creation in DC: POST /rest/api/1.0/projects/{prj}/repos/{repo}/branches
                    await axiosClient.post(
                        `/projects/${projectKey}/repos/${repoSlug}/branches`,
                        {
                            name: resolvedBranchName,
                            startPoint: baseBranch || 'master',
                        },
                    );
                } catch (err) {
                    // Branch might already exist, which is fine.
                }
            }

            // 2. Upload files sequentially
            // Bitbucket DC requires PUT requests to /browse/{path} for file creation/updates
            for (const file of files) {
                const operation = file.operation || 'upsert';
                const filePath = file.path.startsWith('/')
                    ? file.path.substring(1)
                    : file.path;

                const form = new FormData();
                form.append('branch', resolvedBranchName);
                form.append('message', resolvedMessage);

                if (operation === 'delete') {
                    // DELETE /rest/api/1.0/projects/{prj}/repos/{repo}/browse/{path} doesn't exist in the same way.
                    // Usually you POST to /rest/api/1.0/projects/{prj}/repos/{repo}/commits or use a specific plugin.
                    // For pure REST, file deletion is tricky without a local git clone.
                    this.logger.warn({
                        message:
                            'File deletion via REST API in Data Center requires multipart form tricks or local git manipulation.',
                        context: BitbucketDataCenterService.name,
                        metadata: { filePath, operation, repository: repoSlug },
                    });
                    continue;
                }

                if (typeof file.content !== 'string') continue;

                form.append('content', file.content);

                // Note: The axios client needs specific headers for multipart/form-data here
                await axiosClient.put(
                    `/projects/${projectKey}/repos/${repoSlug}/browse/${filePath}`,
                    form,
                    { headers: { 'Content-Type': 'multipart/form-data' } },
                );
            }

            return true;
        } catch (error) {
            this.logger.error({
                message: 'Error uploading files to Bitbucket Data Center',
                context: BitbucketDataCenterService.name,
                error,
            });
            return false;
        }
    }

    // Seeds an empty repository with an initial commit so the base branch
    // exists for the branch + PR flow. A no-op when the branch already exists.
    private async ensureBaseBranchExists(params: {
        axiosClient: AxiosInstance;
        projectKey: string;
        repoSlug: string;
        baseBranch: string;
    }): Promise<void> {
        const { axiosClient, projectKey, repoSlug, baseBranch } = params;

        try {
            const res = await axiosClient.get(
                `/projects/${projectKey}/repos/${repoSlug}/branches`,
                { params: { filterText: baseBranch, limit: 100 } },
            );
            const branches = res.data?.values ?? [];
            const exists = branches.some(
                (b: any) =>
                    b?.displayId === baseBranch ||
                    b?.id === `refs/heads/${baseBranch}`,
            );
            if (exists) {
                return;
            }
        } catch (error) {
            // Listing branches on a commit-less repo can 404; fall through to
            // seeding the initial commit.
        }

        // A PUT to /browse without a `sourceCommitId` creates the first commit
        // (and the branch) on an empty repository.
        const form = new FormData();
        form.append('branch', baseBranch);
        form.append('message', EMPTY_REPO_SEED_COMMIT_MESSAGE);
        form.append('content', EMPTY_REPO_SEED_CONTENT);

        await axiosClient.put(
            `/projects/${projectKey}/repos/${repoSlug}/browse/${EMPTY_REPO_SEED_PATH}`,
            form,
            { headers: { 'Content-Type': 'multipart/form-data' } },
        );

        this.logger.log({
            message:
                'Seeded empty Bitbucket Data Center repository with an initial commit for centralized config',
            context: BitbucketDataCenterService.name,
            metadata: { repoSlug, baseBranch },
        });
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
        files: any[];
    }): Promise<Partial<PullRequest> | null> {
        try {
            const {
                organizationAndTeamData,
                repository,
                sourceBranch,
                targetBranch,
                title,
                description,
                files,
                commitMessage,
                author,
            } = params;

            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) return null;

            const allRepositories = <Repositories[]>(
                    await this.integrationConfigService.findOne({
                        team: { uuid: organizationAndTeamData.teamId },
                        configKey: IntegrationConfigKey.REPOSITORIES,
                    })
                )?.configValue || [];

            const repoConfig = allRepositories.find(
                (r) => r.id === repository.id,
            );
            if (!repoConfig) return null;

            const axiosClient = this.getAxiosInstance(authDetails);
            const projectKey = repoConfig.workspaceId;
            const repoSlug = repoConfig.name;

            const resolvedSourceBranch =
                sourceBranch || `kody-auto-${Date.now()}`;
            const resolvedTargetBranch = targetBranch || 'master';

            // An empty repository has no base branch yet, so branch creation
            // and the PR below fail. Seed an initial commit so the base branch
            // exists. No-op when the branch is already there.
            await this.ensureBaseBranchExists({
                axiosClient,
                projectKey,
                repoSlug,
                baseBranch: resolvedTargetBranch,
            });

            // 1. Upload the files sequentially to the source branch
            const uploadSuccess = await this.uploadFiles({
                organizationAndTeamData,
                repository,
                branchName: resolvedSourceBranch,
                baseBranch: resolvedTargetBranch,
                files,
                message: commitMessage,
                author,
            });

            if (!uploadSuccess)
                throw new BadRequestException(
                    'Failed to upload files to Data Center.',
                );

            // 2. Create the Pull Request
            const response = await axiosClient.post(
                `/projects/${projectKey}/repos/${repoSlug}/pull-requests`,
                {
                    title: title || 'Automated Pull Request',
                    description: description || '',
                    state: 'OPEN',
                    open: true,
                    closed: false,
                    fromRef: {
                        id: `refs/heads/${resolvedSourceBranch}`,
                        repository: {
                            slug: repoSlug,
                            project: { key: projectKey },
                        },
                    },
                    toRef: {
                        id: `refs/heads/${resolvedTargetBranch}`,
                        repository: {
                            slug: repoSlug,
                            project: { key: projectKey },
                        },
                    },
                },
            );

            return {
                id: response.data.id.toString(),
                number: response.data.id,
                title: response.data.title,
                prURL: response.data.links?.self?.[0]?.href || '',
            };
        } catch (error) {
            this.logger.error({
                message:
                    'Error creating pull request with files in Data Center',
                context: BitbucketDataCenterService.name,
                error,
            });
            // Propagate the real cause so the caller can surface it.
            throw error;
        }
    }

    async getRepositoryTree(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
        treeType?: 'all' | 'directories' | 'files';
    }): Promise<any[]> {
        try {
            const {
                organizationAndTeamData,
                repositoryId,
                treeType = 'all',
            } = params;

            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) return [];

            const allRepositories = <Repositories[]>(
                    await this.integrationConfigService.findOne({
                        team: { uuid: organizationAndTeamData.teamId },
                        configKey: IntegrationConfigKey.REPOSITORIES,
                    })
                )?.configValue || [];

            const targetRepo = allRepositories.find(
                (r) => r.id === repositoryId,
            );
            if (!targetRepo) return [];

            const axiosClient = this.getAxiosInstance(authDetails);

            // In DC, we use the /files endpoint to get a flat list of all files, or /browse for directories
            const response = await axiosClient.get(
                `/projects/${targetRepo.workspaceId}/repos/${targetRepo.name}/files`,
                { params: { limit: 100000 } },
            );

            const files = response.data.values || [];

            return files
                .map((filePath: string) => {
                    const isDir = filePath.endsWith('/');
                    if (treeType === 'directories' && !isDir) return null;
                    if (treeType === 'files' && isDir) return null;

                    return {
                        path: filePath,
                        type: isDir ? 'directory' : 'file',
                        sha: '', // Not provided directly in the flat list
                        url: '',
                        hasChildren: isDir,
                    };
                })
                .filter(Boolean);
        } catch (error) {
            this.logger.error({
                message:
                    'Error getting repository tree from Bitbucket Data Center',
                context: BitbucketDataCenterService.name,
                error,
            });
            return [];
        }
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
                language,
            } = params;

            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) return null;

            const allRepositories = <Repositories[]>(
                    await this.integrationConfigService.findOne({
                        team: { uuid: organizationAndTeamData.teamId },
                        configKey: IntegrationConfigKey.REPOSITORIES,
                    })
                )?.configValue || [];

            const repoConfig = allRepositories.find(
                (r) => r.id === repository.id,
            );
            if (!repoConfig) return null;

            const axiosClient = this.getAxiosInstance(authDetails);

            const translations = getTranslationsForLanguageByCategory(
                language as LanguageValue,
                TranslationsCategory.ReviewComment,
            );
            const commentBody = formatBitbucketSuggestionBody({
                label: lineComment?.suggestion?.label,
                severity: lineComment?.suggestion?.severity,
                title: lineComment?.suggestion?.oneSentenceSummary,
                body:
                    lineComment?.body?.suggestionContent ||
                    'Suggested changes.',
                actionStatement: lineComment?.body?.actionStatement,
                feedback: translations.feedbackReply || translations.feedback,
            });

            // Data Center specific payload for inline PR comments
            const payload = {
                text: commentBody,
                severity: 'NORMAL',
                anchor: {
                    line: lineComment.line || lineComment.start_line,
                    lineType: 'ADDED', // or CONTEXT, REMOVED depending on the diff
                    fileType: 'TO',
                    path: lineComment.path,
                    diffType: 'EFFECTIVE',
                },
            };

            const response = await axiosClient.post(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}/comments`,
                payload,
            );

            return response.data;
        } catch (error) {
            this.logger.error({
                message: 'Error creating inline review comment in Data Center',
                context: BitbucketDataCenterService.name,
                error,
            });
            return null;
        }
    }

    private async getRepoConfig(
        organizationAndTeamData: OrganizationAndTeamData,
        repositoryIdOrName: string,
    ): Promise<Repositories | null> {
        const allRepositories = <Repositories[]>(
                await this.integrationConfigService.findOne({
                    team: { uuid: organizationAndTeamData.teamId },
                    configKey: IntegrationConfigKey.REPOSITORIES,
                })
            )?.configValue || [];

        return (
            allRepositories.find(
                (r) => String(r.id) === String(repositoryIdOrName),
            ) ??
            findConfiguredRepository(allRepositories, {
                name: repositoryIdOrName,
            })
        );
    }

    async findRepositoryByName(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        name: string;
    }) {
        try {
            const { organizationAndTeamData, name } = params;
            const repositories = await this.getRepositories({
                organizationAndTeamData,
            });

            const wanted = name.trim().toLowerCase();
            const repository = repositories.find(
                (repo) =>
                    repo.name.toLowerCase() === wanted ||
                    `${repo.organizationName}/${repo.name}`.toLowerCase() ===
                        wanted,
            );

            if (!repository) return null;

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
                message: 'Error finding repository by name in Data Center',
                context: BitbucketDataCenterService.name,
                error,
            });
            return null;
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
        const fallback = (why: string) => {
            if (params.strict) {
                throw new Error(
                    `Bitbucket Data Center default branch not confirmed: ${why}`,
                );
            }
            return 'master';
        };
        try {
            const { organizationAndTeamData, repository } = params;
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) return fallback('no credentials');

            const repoConfig = await this.getRepoConfig(
                organizationAndTeamData,
                repository.id || repository.name,
            );
            if (!repoConfig) return fallback('repository not configured');

            const axiosClient = this.getAxiosInstance(authDetails);

            const response = await axiosClient.get(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/branches/default`,
            );

            return response.data?.displayId || fallback('none returned');
        } catch (error) {
            if (params.strict) throw error;
            this.logger.error({
                message: 'Error getting default branch from Data Center',
                context: BitbucketDataCenterService.name,
                error,
            });
            return 'master'; // Fallback
        }
    }

    async getLanguageRepository(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
    }): Promise<any | null> {
        // Note: Bitbucket Data Center does not expose a native repository language endpoint
        // in its standard REST API 1.0 unlike Bitbucket Cloud.
        this.logger.debug({
            message:
                'getLanguageRepository is not natively supported in Bitbucket Data Center REST API',
            context: BitbucketDataCenterService.name,
            metadata: { params },
        });
        return null;
    }

    async getCurrentUser(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<any | null> {
        try {
            const authDetails = await this.getAuthDetails(
                params.organizationAndTeamData,
            );
            if (!authDetails) return null;

            // DC does not have an exact equivalent to Cloud's /user, but we can query the users
            // endpoint for the currently authenticated username.
            const axiosClient = this.getAxiosInstance(authDetails);
            const response = await axiosClient.get('/users', {
                params: { filter: authDetails.username, limit: 1 },
            });

            const user = response.data?.values?.[0];

            if (!user) {
                // Fallback to basic auth details if endpoint fails or doesn't match
                return {
                    id: authDetails.username,
                    uuid: authDetails.username,
                    login: authDetails.username,
                    name: authDetails.username,
                };
            }

            return {
                id: user.name, // DC relies heavily on the 'name' (username) as the identifier
                uuid: user.name,
                login: user.name,
                name: user.displayName,
                email: user.emailAddress,
            };
        } catch (error) {
            this.logger.error({
                message: 'Error retrieving current user in Data Center',
                context: BitbucketDataCenterService.name,
                error,
            });
            return null;
        }
    }

    async getUserByUsername(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        username: string;
    }): Promise<any | null> {
        try {
            const authDetails = await this.getAuthDetails(
                params.organizationAndTeamData,
            );
            if (!authDetails) return null;

            const axiosClient = this.getAxiosInstance(authDetails);
            const response = await axiosClient.get('/users', {
                params: { filter: params.username, limit: 1 },
            });

            const user = response.data?.values?.[0];
            if (!user) return null;

            return {
                id: user.name,
                uuid: user.name,
                login: user.name,
                name: user.displayName,
                email: user.emailAddress,
            };
        } catch (error) {
            this.logger.error({
                message: `Error retrieving user ${params.username} in Data Center`,
                context: BitbucketDataCenterService.name,
                error,
            });
            return null;
        }
    }

    /** A pull request comment as Data Center stores it, read within its PR. */
    async readComment(
        params: ReadCommentParams,
    ): Promise<StoredComment | null | undefined> {
        const commentId = Number(params.commentId);
        const pullRequestId = Number(params.pullRequestNumber);
        if (
            !Number.isSafeInteger(commentId) ||
            !Number.isSafeInteger(pullRequestId) ||
            !params.repository.id
        ) {
            return undefined;
        }
        try {
            const authDetails = await this.getAuthDetails(
                params.organizationAndTeamData,
            );
            const repoConfig = await this.getRepoConfig(
                params.organizationAndTeamData,
                params.repository.id,
            );
            if (!authDetails || !repoConfig) {
                return undefined;
            }
            const { data } = await this.getAxiosInstance(authDetails).get(
                `/projects/${encodeURIComponent(repoConfig.workspaceId)}/repos/${encodeURIComponent(repoConfig.name)}/pull-requests/${pullRequestId}/comments/${commentId}`,
            );
            if (!data) {
                return null;
            }
            return {
                login: data.author?.name ?? '',
                authorId:
                    data.author?.id === undefined || data.author?.id === null
                        ? undefined
                        : String(data.author.id),
                body: data.text ?? '',
                pullRequestNumber: pullRequestId,
            };
        } catch (error) {
            if (providerErrorStatus(error) === 404) {
                return null;
            }
            this.logger.warn({
                message: 'Could not read a pull request comment',
                context: BitbucketDataCenterService.name,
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
     * Whether one user can push to the repository: their effective
     * REPO_WRITE, granted to them or to a group they are in, on the
     * repository or its project. Undefined when Data Center can't say.
     */
    async userCanWrite(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string };
        login?: string;
    }): Promise<boolean | undefined> {
        if (!params.login || !params.repository.id) return undefined;
        try {
            const authDetails = await this.getAuthDetails(
                params.organizationAndTeamData,
            );
            if (!authDetails) return undefined;
            const axiosClient = this.getAxiosInstance(authDetails);
            const login = params.login.toLowerCase();
            let start = 0;
            // `filter` matches a part of the name, slug or email: page until
            // the user is found or the list ends.
            for (;;) {
                const { data } = await axiosClient.get('/users', {
                    params: {
                        'filter': params.login,
                        'permission.1': 'REPO_WRITE',
                        'permission.1.repositoryId': params.repository.id,
                        start,
                        'limit': 100,
                    },
                });
                const users: { name?: string; slug?: string }[] =
                    data?.values ?? [];
                if (
                    users.some(
                        (u) =>
                            u.name?.toLowerCase() === login ||
                            u.slug?.toLowerCase() === login,
                    )
                ) {
                    return true;
                }
                if (data?.isLastPage !== false) return false;
                // A page that does not move forward would be read forever:
                // the rest of the list is unread, so Data Center can't say.
                if (
                    typeof data.nextPageStart !== 'number' ||
                    data.nextPageStart <= start
                ) {
                    return undefined;
                }
                start = data.nextPageStart;
            }
        } catch (error) {
            this.logger.warn({
                message: "Could not read a user's permission on the repository",
                context: BitbucketDataCenterService.name,
                error,
                metadata: {
                    organizationId:
                        params.organizationAndTeamData.organizationId,
                    teamId: params.organizationAndTeamData.teamId,
                    repositoryId: params.repository.id,
                },
            });
            return undefined;
        }
    }

    async getListMembers(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        /** Throw rather than return a list missing anyone it could not read. */
        requireComplete?: boolean;
    }): Promise<{ name: string; id: string | number }[]> {
        try {
            const { organizationAndTeamData } = params;
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) {
                if (params.requireComplete) {
                    throw new Error('Bitbucket credentials unavailable');
                }
                return [];
            }

            const repositories = <Repositories[]>(
                    await this.integrationConfigService.findOne({
                        team: { uuid: organizationAndTeamData.teamId },
                        configKey: IntegrationConfigKey.REPOSITORIES,
                    })
                )?.configValue || [];

            if (!repositories.length) {
                if (params.requireComplete) {
                    throw new Error('No Bitbucket repositories configured');
                }
                return [];
            }

            const axiosClient = this.getAxiosInstance(authDetails);
            const uniqueMembers = new Map<
                string,
                { name: string; id: string; type: string }
            >();

            // Collect unique project keys (Workspaces)
            const projectKeys = Array.from(
                new Set(repositories.map((r) => r.workspaceId).filter(Boolean)),
            );

            for (const projectKey of projectKeys) {
                let isLastPage = false;
                let start = 0;

                // Only users holding an EXPLICIT project grant show up here —
                // access inherited through a group is invisible to this
                // endpoint. Recent pull request authors are unioned in by
                // OrganizationMemberListService to close that gap.
                try {
                    while (!isLastPage) {
                        const response = await axiosClient.get(
                            `/projects/${projectKey}/permissions/users`,
                            {
                                params: { limit: 100, start },
                            },
                        );

                        const users = response.data.values || [];

                        for (const permission of users) {
                            const user = permission.user;
                            if (!user || uniqueMembers.has(user.name)) continue;

                            uniqueMembers.set(user.name, {
                                id: user.name, // Username is the primary ID in DC
                                name: user.displayName || user.name,
                                type: 'user',
                            });
                        }

                        isLastPage = response.data.isLastPage;
                        start = response.data.nextPageStart;
                    }
                } catch (error) {
                    if (params.requireComplete) throw error;
                    // One project the token cannot read must not discard the
                    // members already collected from the others.
                    this.logger.warn({
                        message: `Error fetching members for project ${projectKey}`,
                        context: BitbucketDataCenterService.name,
                        error,
                        metadata: {
                            ...organizationAndTeamData,
                            projectKey,
                        },
                    });
                }
            }

            return Array.from(uniqueMembers.values());
        } catch (error) {
            if (params.requireComplete) throw error;
            this.logger.error({
                message: 'Error getting list of members from Data Center',
                context: BitbucketDataCenterService.name,
                error,
            });
            return [];
        }
    }

    async getPullRequestAuthors(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        determineBots?: boolean;
    }): Promise<PullRequestAuthor[]> {
        try {
            const { organizationAndTeamData } = params;

            // We use the existing PR fetching logic, filtered to a recent window
            const startDate = new Date();
            const endDate = new Date(startDate);
            endDate.setDate(startDate.getDate() - 60);

            // In a highly optimized flow, we might directly query the DB,
            // but fetching recent PRs guarantees current API state.
            const pullRequests = await this.getPullRequests({
                organizationAndTeamData,
                filters: {
                    startDate: endDate,
                    endDate: startDate,
                },
            });

            const authorsMap = new Map<string, PullRequestAuthor>();

            for (const pr of pullRequests) {
                const authorId = pr.user.id || pr.user.login;
                if (!authorId || authorsMap.has(authorId)) continue;

                authorsMap.set(authorId, {
                    id: authorId,
                    name: pr.user.name || authorId,
                    type: 'user',
                });
            }

            return Array.from(authorsMap.values()).sort((a, b) =>
                a.name.localeCompare(b.name),
            );
        } catch (error) {
            this.logger.error({
                message: 'Error fetching pull request authors in Data Center',
                context: BitbucketDataCenterService.name,
                error,
            });
            return [];
        }
    }

    async getPullRequestsWithFiles(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        filters?: any;
    }): Promise<PullRequestWithFiles[] | null> {
        try {
            const { organizationAndTeamData, filters = {} } = params;

            // Map the generic state to DC state
            let prState = 'OPEN';
            if (filters.prStatus) {
                const statusStr = filters.prStatus.toLowerCase();
                if (statusStr === 'merged') prState = 'MERGED';
                if (statusStr === 'closed' || statusStr === 'declined')
                    prState = 'DECLINED';
            }

            const rawPrs = await this.getPullRequests({
                organizationAndTeamData,
                repository: filters.repositoryId
                    ? { id: String(filters.repositoryId), name: '' }
                    : undefined,
                filters: {
                    state: prState as PullRequestState,
                    startDate: filters.period?.startDate,
                    endDate: filters.period?.endDate,
                },
            });

            if (!rawPrs || rawPrs.length === 0) return [];

            // Apply limits if requested
            const limit = Math.min(Math.max(filters.limit || 5, 1), 20);
            const prsToProcess = rawPrs.slice(0, limit);

            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) return null;
            const axiosClient = this.getAxiosInstance(authDetails);

            const prsWithFiles: PullRequestWithFiles[] = [];

            for (const pr of prsToProcess) {
                const repoConfig = await this.getRepoConfig(
                    organizationAndTeamData,
                    pr.repositoryId,
                );
                if (!repoConfig) continue;

                let pullRequestFiles: any[] = [];

                if (!filters.skipFiles) {
                    // Fetch changes for this specific PR
                    const response = await axiosClient.get(
                        `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${pr.number}/changes`,
                        { params: { limit: 100 } },
                    );

                    const changes = response.data.values || [];
                    pullRequestFiles = changes.map((change: any) => ({
                        additions: 0, // DC doesn't give line counts directly in the changes endpoint without hitting diffs
                        deletions: 0,
                        changes: 0,
                        status: change.type.toLowerCase(),
                    }));
                }

                prsWithFiles.push({
                    id: pr.id as any,
                    pull_number: pr.number,
                    state: pr.state,
                    title: pr.title,
                    repository: {
                        id: repoConfig.id,
                        name: repoConfig.name,
                    },
                    pullRequestFiles,
                });
            }

            return prsWithFiles;
        } catch (error) {
            this.logger.error({
                message:
                    'Error getting pull requests with files in Data Center',
                context: BitbucketDataCenterService.name,
                error,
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
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const repoConfig = await this.getRepoConfig(
                organizationAndTeamData,
                repository.id || repository.name,
            );

            if (!authDetails || !repoConfig) return null;

            const axiosClient = this.getAxiosInstance(authDetails);
            const response = await axiosClient.get(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}/commits`,
                { params: { limit: 1000 } },
            );

            const commits = response.data.values || [];

            return commits
                .map((commit: any) => ({
                    sha: commit.id,
                    message: commit.message,
                    created_at: new Date(commit.authorTimestamp).toISOString(),
                    author: {
                        id: commit.author?.emailAddress || commit.author?.name,
                        username: commit.author?.name,
                        name: commit.author?.displayName || commit.author?.name,
                        email: commit.author?.emailAddress,
                        date: new Date(commit.authorTimestamp).toISOString(),
                    },
                    parents:
                        commit.parents?.map((p: any) => ({ sha: p.id })) || [],
                }))
                .sort(
                    (a, b) =>
                        new Date(a.created_at).getTime() -
                        new Date(b.created_at).getTime(),
                );
        } catch (error) {
            this.logger.error({
                message: `Error getting commits for PR #${params.prNumber} in Data Center`,
                context: BitbucketDataCenterService.name,
                error,
                metadata: {
                    organizationAndTeamData: params.organizationAndTeamData,
                    repositoryId: params.repository?.id,
                    prNumber: params.prNumber,
                },
            });
            // Couldn't read the commits is not "the PR has no commits":
            // callers would skip the review as if nothing changed.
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

    async getPullRequestReviewComments(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<any[] | null> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const repoConfig = await this.getRepoConfig(
                organizationAndTeamData,
                repository.id || repository.name,
            );

            if (!authDetails || !repoConfig) return null;

            const axiosClient = this.getAxiosInstance(authDetails);

            // In Data Center, activities endpoint contains comments, resolutions, approvals, etc.
            // One page holds at most 500 activities whatever the limit asks, so
            // follow nextPageStart as the answered-threads read does; a finding
            // past the first page would count as open and hold the approval.
            const { values: activities, complete } = await this.readAllPages(
                axiosClient,
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}/activities`,
            );
            if (!complete) {
                this.logger.warn({
                    message: `Review comments of PR#${prNumber} were not read in full`,
                    context: BitbucketDataCenterService.name,
                    metadata: {
                        organizationId: organizationAndTeamData?.organizationId,
                        repositoryId: repository?.id,
                        prNumber,
                        reason: 'activities_incomplete',
                    },
                });
            }

            // Filter out only activities that are comments (action === 'COMMENTED')
            const commentActivities = activities.filter(
                (act: any) => act.action === 'COMMENTED' && act.comment,
            );

            return commentActivities
                .map((act: any) => {
                    const comment = act.comment;
                    return {
                        id: comment.id,
                        threadId: comment.thread?.id || comment.id,
                        body: comment.text,
                        createdAt: new Date(comment.createdDate).toISOString(),
                        updatedAt: new Date(comment.updatedDate).toISOString(),
                        // The "Resolve" button sets threadResolved; Kody's own
                        // resolve, and servers without threadResolved, set state.
                        isResolved:
                            comment.threadResolved === true ||
                            comment.state === 'RESOLVED',
                        author: {
                            id: comment.author?.name || '',
                            username: comment.author?.name || '',
                            name: comment.author?.displayName || '',
                        },
                    };
                })
                .sort(
                    (a, b) =>
                        new Date(b.createdAt).getTime() -
                        new Date(a.createdAt).getTime(),
                );
        } catch (error) {
            this.logger.error({
                message: `Error getting review comments for PR #${params.prNumber} in Data Center`,
                context: BitbucketDataCenterService.name,
                error,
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
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const repoConfig = await this.getRepoConfig(
                organizationAndTeamData,
                repository.id || repository.name,
            );
            if (!authDetails || !repoConfig) return null;

            const axiosClient = this.getAxiosInstance(authDetails);

            // A partial read still marks what it saw: an answered mark is
            // never wrong, and what it missed stays as loaded.
            const { values } = await this.readAllPages(
                axiosClient,
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}/activities`,
            );

            // Data Center nests a thread's replies under the root comment, a
            // reply to a reply under its parent, and may also add each reply
            // as its own activity, which names its parent.
            const descendants = (comment: any): any[] =>
                (comment?.comments ?? []).flatMap((reply: any) => [
                    reply,
                    ...descendants(reply),
                ]);
            const added = values
                .filter(
                    (activity: any) =>
                        activity?.action === 'COMMENTED' &&
                        activity?.commentAction === 'ADDED' &&
                        activity?.comment,
                )
                .map((activity: any) => activity.comment);

            const parentOf = new Map<string, string>();
            added.forEach((comment: any) => {
                if (comment?.parent?.id != null)
                    parentOf.set(String(comment.id), String(comment.parent.id));
                descendants(comment).forEach((reply: any) =>
                    parentOf.set(
                        String(reply.id),
                        String(reply?.parent?.id ?? comment.id),
                    ),
                );
            });
            const rootOf = (id: string) => {
                const seen = new Set<string>();
                while (parentOf.has(id) && !seen.has(id)) {
                    seen.add(id);
                    id = parentOf.get(id);
                }
                return id;
            };

            const replies = new Map<string, Map<string, any>>();
            const addReply = (reply: any) => {
                const root = rootOf(String(reply.id));
                if (root === String(reply.id)) return;
                if (!replies.has(root)) replies.set(root, new Map());
                replies.get(root).set(String(reply.id), reply);
            };
            added.forEach((comment: any) => {
                addReply(comment);
                descendants(comment).forEach(addReply);
            });

            return answeredThreadRootIds(
                added
                    .filter((comment: any) => comment?.parent?.id == null)
                    .map((comment: any) => ({
                        rootIds: [comment.id],
                        replies: [
                            ...(replies.get(String(comment.id))?.values() ??
                                []),
                        ].map((reply) => ({ body: reply?.text })),
                    })),
            );
        } catch (error) {
            this.logger.warn({
                message: `Could not read answered review threads for PR#${prNumber}`,
                context: BitbucketDataCenterService.name,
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

    async getAllCommentsInPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
        failOnError?: boolean;
    }): Promise<any[]> {
        const comments = await this.getPullRequestReviewComments(params);
        if (!comments && params.failOnError) {
            throw new Error('Could not load pull request comments');
        }
        return comments || [];
    }

    async getPullRequestReviewComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        filters: any;
    }): Promise<any | null> {
        return this.getPullRequestReviewComments({
            organizationAndTeamData: params.organizationAndTeamData,
            repository: params.filters.repository,
            prNumber: params.filters.pullRequestNumber,
        });
    }

    // --- ALIASES FOR COMMENT CREATION ---
    async createIssueComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
        body: any;
    }): Promise<any | null> {
        return this.createCommentInPullRequest({
            organizationAndTeamData: params.organizationAndTeamData,
            repository: params.repository,
            prNumber: params.prNumber,
            overallComment: params.body,
        });
    }

    async createSingleIssueComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
        body: string;
    }): Promise<any | null> {
        return this.createCommentInPullRequest({
            organizationAndTeamData: params.organizationAndTeamData,
            repository: params.repository,
            prNumber: params.prNumber,
            overallComment: params.body,
        });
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
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const repoConfig = await this.getRepoConfig(
                organizationAndTeamData,
                repository.id || repository.name,
            );

            if (!authDetails || !repoConfig) return null;

            const axiosClient = this.getAxiosInstance(authDetails);

            // To reply to a comment in DC, provide the parent id in the payload
            const response = await axiosClient.post(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}/comments`,
                {
                    text: body,
                    parent: { id: inReplyToId },
                },
            );

            return response.data;
        } catch (error) {
            this.logger.error({
                message: `Error replying to comment ${params.inReplyToId} on PR #${params.prNumber}`,
                context: BitbucketDataCenterService.name,
                error,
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
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const repoConfig = await this.getRepoConfig(
                organizationAndTeamData,
                repository.id || repository.name,
            );

            if (!authDetails || !repoConfig) {
                if (params.failOnError)
                    throw new Error(
                        'Bitbucket credentials or repository unavailable',
                    );
                return null;
            }

            const axiosClient = this.getAxiosInstance(authDetails);

            // We must fetch the comment first to get its current version
            const commentRes = await axiosClient.get(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}/comments/${commentId}`,
            );

            const version = commentRes.data.version;

            const response = await axiosClient.put(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}/comments/${commentId}`,
                {
                    text: body,
                    version: version,
                },
            );

            return response.data;
        } catch (error) {
            this.logger.error({
                message: `Error updating comment ${params.commentId} on PR #${params.prNumber}`,
                context: BitbucketDataCenterService.name,
                error,
            });
            if (params.failOnError) throw error;
            return null;
        }
    }

    async updateResponseToComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        parentId?: string;
        commentId: string;
        body: string;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<any | null> {
        // In Bitbucket Data Center, updating a reply is identical to updating a root comment.
        return this.updateIssueComment({
            organizationAndTeamData: params.organizationAndTeamData,
            repository: {
                id: params.repository.id!,
                name: params.repository.name!,
            },
            prNumber: params.prNumber,
            commentId: Number(params.commentId),
            body: params.body,
        });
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
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const repoConfig = await this.getRepoConfig(
                organizationAndTeamData,
                repository.id || repository.name,
            );

            if (!authDetails || !repoConfig) {
                throw new Error(
                    `No Bitbucket Data Center credentials or repository config to update PR #${prNumber}`,
                );
            }

            const axiosClient = this.getAxiosInstance(authDetails);
            const prPath = `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}`;

            // Must fetch PR to get the current version and title (as PUT overwrites payload)
            const prRes = await axiosClient.get(prPath);
            const prData = prRes.data;

            const response = await axiosClient.put(prPath, {
                title: prData.title,
                description: summary,
                version: prData.version,
            });

            return response.data;
        } catch (error) {
            this.logger.error({
                message: `Error updating description in PR #${params.prNumber}`,
                context: BitbucketDataCenterService.name,
                error,
            });
            // The summary step reports a failed write only when it throws, as
            // on GitHub and GitLab; returning null read as a success (#2380).
            throw error;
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
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const repoConfig = await this.getRepoConfig(
                organizationAndTeamData,
                repository.id || repository.name,
            );

            if (!authDetails || !repoConfig) return null;

            const axiosClient = this.getAxiosInstance(authDetails);

            // Data Center resolves comments by updating the comment state.
            const commentRes = await axiosClient.get(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}/comments/${commentId}`,
            );

            const response = await axiosClient.put(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}/comments/${commentId}`,
                {
                    state: 'RESOLVED',
                    version: commentRes.data.version,
                },
            );

            return response.data;
        } catch (error) {
            this.logger.error({
                message: `Error marking comment ${params.commentId} as resolved in PR #${params.prNumber}`,
                context: BitbucketDataCenterService.name,
                error,
            });
            return null;
        }
    }
    async getReviewStatusByPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<PullRequestReviewState | null> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const repoConfig = await this.getRepoConfig(
                organizationAndTeamData,
                repository.id || repository.name,
            );
            const currentUser = await this.getCurrentUser({
                organizationAndTeamData,
            });

            if (!authDetails || !repoConfig || !currentUser) return null;

            const axiosClient = this.getAxiosInstance(authDetails);

            // Fetch the PR to inspect the reviewers array
            const response = await axiosClient.get(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}`,
            );

            const pr = response.data;
            // approvePullRequest approves through /participants/{user}, which
            // lists a user who is not a designated reviewer under
            // `participants`, so both lists are read.
            const userReview = [
                ...(pr.reviewers || []),
                ...(pr.participants || []),
            ].find((r: any) => r.user?.name === currentUser.id);

            if (!userReview) return PullRequestReviewState.NONE;

            if (userReview.status === 'APPROVED')
                return PullRequestReviewState.APPROVED;
            if (userReview.status === 'NEEDS_WORK')
                return PullRequestReviewState.CHANGES_REQUESTED;

            return PullRequestReviewState.NONE;
        } catch (error) {
            this.logger.error({
                message: `Error getting review status for PR #${params.prNumber} in Data Center`,
                context: BitbucketDataCenterService.name,
                error,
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
            const currentStatus = await this.getReviewStatusByPullRequest({
                organizationAndTeamData: params.organizationAndTeamData,
                repository: params.repository,
                prNumber: params.prNumber,
            });

            // Only approve if not already approved
            if (currentStatus !== PullRequestReviewState.APPROVED) {
                await this.approvePullRequest(params);
            }
        } catch (error) {
            this.logger.error({
                message: `Error checking/approving DC PR #${params.prNumber}`,
                context: BitbucketDataCenterService.name,
                error,
            });
            return null;
        }
    }

    async requestChangesPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        prNumber: number;
        repository: { id: string; name: string };
        criticalComments?: any[];
    }) {
        try {
            const {
                organizationAndTeamData,
                prNumber,
                repository,
                criticalComments,
            } = params;
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const repoConfig = await this.getRepoConfig(
                organizationAndTeamData,
                repository.id || repository.name,
            );
            const currentUser = await this.getCurrentUser({
                organizationAndTeamData,
            });

            if (!authDetails || !repoConfig || !currentUser) return null;

            const axiosClient = this.getAxiosInstance(authDetails);

            // 1. Mark the PR as NEEDS_WORK for the current user
            // In Data Center, this is done by updating the participant status
            await axiosClient.put(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}/participants/${currentUser.id}`,
                {
                    user: { name: currentUser.id },
                    status: 'NEEDS_WORK',
                },
            );

            // 2. Post a summary comment with critical issues if provided
            if (criticalComments && criticalComments.length > 0) {
                const title =
                    '# Found critical issues please review the requested changes';
                const listOfCriticalIssues = criticalComments
                    .map(
                        (c) =>
                            `- ${c.comment?.suggestion?.oneSentenceSummary || 'Critical issue'}`,
                    )
                    .join('\n');

                const bodyFormatted = withChangeRequestExitNote(
                    `${title}\n\n${listOfCriticalIssues}`,
                );

                await this.createCommentInPullRequest({
                    organizationAndTeamData,
                    repository,
                    prNumber,
                    overallComment: bodyFormatted,
                });
            }

            this.logger.log({
                message: `Requested changes (NEEDS_WORK) on DC PR #${prNumber}`,
                context: BitbucketDataCenterService.name,
            });
        } catch (error) {
            this.logger.error({
                message: `Error requesting changes on DC PR #${params.prNumber}`,
                context: BitbucketDataCenterService.name,
                error,
            });
            return null;
        }
    }

    async getPullRequestsWithChangesRequested(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
    }): Promise<any[] | null> {
        try {
            // Fetch all open PRs
            const prs = await this.getPullRequests({
                organizationAndTeamData: params.organizationAndTeamData,
                repository: {
                    id: params.repository.id!,
                    name: params.repository.name!,
                },
                filters: { state: PullRequestState.OPENED },
            });

            if (!prs) return null;

            const currentUser = await this.getCurrentUser({
                organizationAndTeamData: params.organizationAndTeamData,
            });
            const changesRequestedPRs = [];

            const authDetails = await this.getAuthDetails(
                params.organizationAndTeamData,
            );
            const repoConfig = await this.getRepoConfig(
                params.organizationAndTeamData,
                params.repository.id!,
            );
            if (!authDetails || !repoConfig || !currentUser) return null;
            const axiosClient = this.getAxiosInstance(authDetails);

            // We must inspect reviewers for each open PR
            for (const pr of prs) {
                try {
                    const response = await axiosClient.get(
                        `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${pr.number}`,
                    );
                    const reviewers = response.data.reviewers || [];
                    const userReview = reviewers.find(
                        (r: any) => r.user?.name === currentUser.id,
                    );

                    if (userReview && userReview.status === 'NEEDS_WORK') {
                        changesRequestedPRs.push({
                            title: pr.title,
                            number: pr.number,
                            reviewDecision:
                                PullRequestReviewState.CHANGES_REQUESTED,
                            date: new Date(pr.updated_at),
                        });
                    }
                } catch (e) {
                    continue; // skip on error fetching single PR details
                }
            }

            return changesRequestedPRs
                .sort((a, b) => a.date.getTime() - b.date.getTime())
                .map(({ date, ...rest }) => rest);
        } catch (error) {
            this.logger.error({
                message:
                    'Error fetching PRs with changes requested in Data Center',
                context: BitbucketDataCenterService.name,
                error,
            });
            return null;
        }
    }

    async getPullRequestsByRepository(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        filters?: { startDate?: string; endDate?: string };
    }): Promise<any[]> {
        return this.getPullRequests({
            organizationAndTeamData: params.organizationAndTeamData,
            repository: params.repository,
            filters: {
                startDate: params.filters?.startDate
                    ? new Date(params.filters.startDate)
                    : undefined,
                endDate: params.filters?.endDate
                    ? new Date(params.filters.endDate)
                    : undefined,
            },
        });
    }

    async createAuthIntegration(params: any): Promise<any> {
        // Data Center leverages Token Authentication (or Basic) primarily.
        if (params.authMode === AuthMode.OAUTH) {
            throw new BadRequestException(
                'OAuth not natively supported in standard Data Center setup. Use PAT or Basic.',
            );
        }

        if (params.token) {
            const resolvedAuthMode =
                params.authMode === AuthMode.BASIC
                    ? AuthMode.BASIC
                    : AuthMode.TOKEN;

            const res = await this.authenticateWithToken({
                organizationAndTeamData: params.organizationAndTeamData,
                token: params.token,
                username: params.username,
                email: params.email,
                host: params.host,
                authMode: resolvedAuthMode,
                newConnection: params.newConnection,
            });

            // Trigger background syncs if MCP is configured
            if (this.mcpManagerService) {
                this.mcpManagerService.createKodusMCPIntegration(
                    params.organizationAndTeamData.organizationId,
                );
            }
            return res;
        }

        throw new BadRequestException(
            'Token or password required for Data Center integration.',
        );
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
            if (!integration) return;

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

            // If repositories are updated, ensure webhooks are generated for
            // them — except for an intermediate chunk of a chunked save, whose
            // persisted selection is still partial. Reconciling against a
            // partial selection removes the hooks of everything not in it; the
            // last chunk arrives complete and runs this once.
            if (
                params.configKey === IntegrationConfigKey.REPOSITORIES &&
                !params.deferWebhooks
            ) {
                this.createWebhook(
                    params.organizationAndTeamData,
                    integration?.uuid,
                ).catch((err) => {
                    this.logger.warn({
                        message: 'Failed to background create webhooks',
                        context: BitbucketDataCenterService.name,
                        error: err,
                    });
                });
            }
        } catch (error) {
            if (error instanceof ConflictException) throw error;
            this.logger.error({
                message: 'Error creating/updating DC integration config',
                context: BitbucketDataCenterService.name,
                error,
            });
            throw new BadRequestException(error.message);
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
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const repoConfig = await this.getRepoConfig(
                organizationAndTeamData,
                repository.id || repository.name,
            );

            if (!authDetails || !repoConfig) return null;

            const axiosClient = this.getAxiosInstance(authDetails);

            // Determine the commit or branch reference to fetch the file from
            const ref =
                pullRequest.head?.ref || pullRequest.base?.ref || 'master';
            const filePath = file.filename;

            // In Bitbucket Data Center, fetching raw file content uses the /raw endpoint
            const response = await axiosClient.get(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/raw/${filePath}`,
                {
                    params: { at: ref },
                    responseType: 'text', // Ensure we get the raw string back
                },
            );

            return {
                data: {
                    content: response.data,
                    encoding: '', // Raw text, no base64 encoding needed unless specified by consumer
                },
            };
        } catch (error) {
            this.logger.error({
                message: `Error getting raw content for file ${params.file?.filename} in Data Center`,
                context: BitbucketDataCenterService.name,
                error,
            });
            if (params.throwOnReadError && isTransientProviderError(error)) {
                throw error;
            }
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
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const repoConfig = await this.getRepoConfig(
                organizationAndTeamData,
                repository.id || repository.name,
            );

            if (!authDetails || !repoConfig)
                return listingFailed(
                    params.throwOnError,
                    'Bitbucket Data Center authentication or repository config not found',
                );

            const axiosClient = this.getAxiosInstance(authDetails);

            let branch = filters.branch;
            if (!branch) {
                branch = await this.getDefaultBranch({
                    organizationAndTeamData,
                    repository,
                });
            }

            // A flat /files listing, in pages: the server caps `limit`, so
            // follow `nextPageStart` until `isLastPage`.
            const allFilePaths: string[] = [];
            let start = 0;
            let isLastPage = false;
            for (let page = 0; page < MAX_FILE_PAGES && !isLastPage; page++) {
                const response = await axiosClient.get(
                    `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/files`,
                    { params: { limit: FILES_PAGE_SIZE, at: branch, start } },
                );
                allFilePaths.push(...(response.data?.values || []));
                isLastPage =
                    response.data?.isLastPage !== false ||
                    response.data?.nextPageStart === undefined;
                start = response.data?.nextPageStart ?? start;
            }
            if (!isLastPage) {
                this.logger.warn({
                    message: `Repository has more than ${MAX_FILE_PAGES * FILES_PAGE_SIZE} files; the listing stops there`,
                    context: BitbucketDataCenterService.name,
                    metadata: {
                        organizationId: organizationAndTeamData?.organizationId,
                        teamId: organizationAndTeamData?.teamId,
                        repositoryId: repository.id,
                        branch,
                        files: allFilePaths.length,
                    },
                });
            }

            const { filePatterns, excludePatterns, maxFiles = 1000 } = filters;

            const filteredFiles: RepositoryFile[] = [];

            for (const filePath of allFilePaths) {
                if (maxFiles > 0 && filteredFiles.length >= maxFiles) break;

                if (
                    filePatterns?.length &&
                    !isFileMatchingGlobCaseInsensitive(filePath, filePatterns)
                ) {
                    continue;
                }

                if (
                    excludePatterns?.length &&
                    isFileMatchingGlob(filePath, excludePatterns)
                ) {
                    continue;
                }

                filteredFiles.push({
                    filename: filePath.split('/').pop() || '',
                    sha: '', // Not provided in the /files flat list response
                    size: -1,
                    path: filePath,
                    type: 'blob', // Flat files list only returns files, not directories
                });
            }

            return filteredFiles;
        } catch (error) {
            this.logger.error({
                message: 'Error getting all repository files from Data Center',
                context: BitbucketDataCenterService.name,
                error,
            });
            return listingFailed(
                params.throwOnError,
                'Failed to get repository files',
                error,
            );
        }
    }

    async getPullRequestsForRTTM(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        filters?: any;
    }): Promise<PullRequestCodeReviewTime[] | null> {
        try {
            const { organizationAndTeamData, filters = {} } = params;
            const { startDate, endDate } = filters.period || {};

            // Fetch ALL state PRs because DC doesn't easily support multi-state filtering via query
            const rawPrs = await this.getPullRequests({
                organizationAndTeamData,
                filters: { state: PullRequestState.ALL },
            });

            if (!rawPrs) return null;

            // Filter down to MERGED and DECLINED, and enforce the date boundaries
            const validPrs = rawPrs.filter((pr) => {
                if (
                    pr.state !== PullRequestState.MERGED &&
                    pr.state !== PullRequestState.CLOSED
                )
                    return false;

                const updatedDate = new Date(pr.updated_at);
                let isValid = true;

                if (startDate && updatedDate < new Date(startDate))
                    isValid = false;
                if (endDate && updatedDate > new Date(endDate)) isValid = false;

                return isValid;
            });

            return validPrs.map((pr) => ({
                id: pr.id as any,
                created_at: pr.created_at,
                closed_at: pr.closed_at || pr.updated_at, // Use updated_at as fallback for closed_at
            }));
        } catch (error) {
            this.logger.error({
                message: 'Error getting pull requests for RTTM in Data Center',
                context: BitbucketDataCenterService.name,
                error,
            });
            return null;
        }
    }

    async deleteWebhook(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<void> {
        try {
            const { organizationAndTeamData } = params;
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) return;

            const axiosClient = this.getAxiosInstance(authDetails);

            const repositories =
                <Repositories[]>(
                    await this.findOneByOrganizationAndTeamDataAndConfigKey(
                        organizationAndTeamData,
                        IntegrationConfigKey.REPOSITORIES,
                    )
                ) || [];

            const webhookUrl =
                this.configService.get<string>(
                    'GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK',
                ) ?? process.env.GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK;

            if (!webhookUrl) return;

            // The hook URL is shared: a repository another connection still
            // lists keeps it.
            const integrationId = (authDetails as { integrationId?: string })
                .integrationId;
            const listedElsewhere = integrationId
                ? await this.integrationConfigService.repositoryIdsListedByOtherConnections(
                      organizationAndTeamData.organizationId,
                      integrationId,
                  )
                : new Set<string>();

            for (const repo of repositories.filter(
                (r) => !listedElsewhere.has(String(r?.id)),
            )) {
                const projectKey = repo.workspaceId;
                const repoSlug = repo.name;

                try {
                    // Fetch existing webhooks
                    const existingHooksRes = await axiosClient.get(
                        `/projects/${projectKey}/repos/${repoSlug}/webhooks`,
                    );
                    const existingHooks = existingHooksRes.data.values || [];

                    // Find our webhook
                    const hookToDelete = existingHooks.find(
                        (hook: any) => hook?.url === webhookUrl,
                    );

                    if (hookToDelete) {
                        await axiosClient.delete(
                            `/projects/${projectKey}/repos/${repoSlug}/webhooks/${hookToDelete.id}`,
                        );
                        this.logger.log({
                            message: `Deleted webhook successfully for DC repository ${repoSlug}`,
                            context: BitbucketDataCenterService.name,
                        });
                    }
                } catch (repoErr) {
                    this.logger.error({
                        message: `Error deleting webhook for DC repository ${repoSlug}`,
                        context: BitbucketDataCenterService.name,
                        error: repoErr,
                    });
                }
            }
        } catch (error) {
            this.logger.error({
                message:
                    'Error authenticating for webhook deletion in Data Center',
                context: BitbucketDataCenterService.name,
                error,
            });
        }
    }

    async getChangedFilesSinceLastCommit(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
        lastCommit: any;
        /** Also the files deleted since the review that the PR no longer lists. */
        keepRemovedFiles?: boolean;
    }): Promise<any | null> {
        try {
            const {
                organizationAndTeamData,
                repository,
                prNumber,
                lastCommit,
                keepRemovedFiles,
            } = params;
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const repoConfig = await this.getRepoConfig(
                organizationAndTeamData,
                repository.id || repository.name,
            );

            if (!authDetails || !repoConfig) return null;

            const axiosClient = this.getAxiosInstance(authDetails);

            // In Data Center, we can get changes between the PR's latest commit and the provided lastCommit
            const prResponse = await axiosClient.get(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/pull-requests/${prNumber}`,
            );
            const latestPrCommit = prResponse.data.fromRef.latestCommit;

            const repoPath = `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}`;
            // What `from` has that `to` lacks: the head's changes since the
            // last reviewed commit.
            const compared = await this.readAllPages(
                axiosClient,
                `${repoPath}/compare/changes`,
                { from: latestPrCommit, to: lastCommit.sha },
            );
            // Files the target branch brought in through a merge are in the
            // compare; only the PR's own changes are kept (#2268).
            const prChanges = compared.complete
                ? await this.readAllPages(
                      axiosClient,
                      `${repoPath}/pull-requests/${prNumber}/changes`,
                  )
                : null;

            if (!compared.complete || !prChanges?.complete) {
                this.logger.warn({
                    message: `Changes of PR#${prNumber} since ${lastCommit.sha} were not read in full`,
                    context: BitbucketDataCenterService.name,
                    metadata: {
                        organizationId: organizationAndTeamData?.organizationId,
                        repositoryId: repository?.id,
                        prNumber,
                        baseCommit: lastCommit.sha,
                        targetCommitId: latestPrCommit,
                        comparedRead: compared.values.length,
                        reason: 'diff_incomplete',
                    },
                });
                return null;
            }

            const prPaths = new Set(
                prChanges.values.map((change: any) => change.path?.toString),
            );

            // A file the PR added and a later push deleted is no longer in
            // the PR's changes; a caller that asks for removed files gets it.
            return compared.values
                .filter(
                    (change: any) =>
                        prPaths.has(change.path?.toString) ||
                        (keepRemovedFiles && change.type === 'DELETE'),
                )
                .map((change: any) => ({
                    filename: change.path.toString,
                    sha: latestPrCommit,
                    status:
                        change.type === 'MODIFY'
                            ? 'modified'
                            : change.type === 'ADD'
                              ? 'added'
                              : 'removed',
                    additions: 0,
                    deletions: 0,
                    changes: 0,
                    patch: null, // Requires individual diff endpoint calls in DC
                    content: null,
                }));
        } catch (error) {
            // A rate-limited listing is not "nothing changed": let the job retry
            if (is429Error(error)) throw error;
            this.logger.error({
                message:
                    'Error fetching changed files since last commit in Data Center',
                context: BitbucketDataCenterService.name,
                error,
            });
            return null;
        }
    }

    /** Follows `nextPageStart` until `isLastPage`; `complete` is false when
     *  the last page was not reached. */
    private async readAllPages(
        axiosClient: AxiosInstance,
        url: string,
        params: Record<string, string> = {},
    ): Promise<{ values: any[]; complete: boolean }> {
        const values: any[] = [];
        let start = 0;
        for (let page = 0; page < MAX_FILE_PAGES; page++) {
            const { data } = await axiosClient.get(url, {
                params: { ...params, limit: FILES_PAGE_SIZE, start },
            });
            // A page without its list or its last-page flag is not a read.
            if (!Array.isArray(data?.values)) break;
            values.push(...data.values);
            if (data.isLastPage === true) return { values, complete: true };
            if (data.isLastPage !== false || data.nextPageStart === undefined)
                break;
            start = data.nextPageStart;
        }
        return { values, complete: false };
    }

    async getPullRequestByNumber(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
    }): Promise<any | null> {
        // This is essentially an alias for getPullRequest.
        return this.getPullRequest({
            organizationAndTeamData: params.organizationAndTeamData,
            repository: params.repository,
            prNumber: params.prNumber,
        });
    }

    async getRepositoryTreeByDirectory(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
        directoryPath?: string;
    }): Promise<any[]> {
        try {
            const {
                organizationAndTeamData,
                repositoryId,
                directoryPath = '',
            } = params;
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const repoConfig = await this.getRepoConfig(
                organizationAndTeamData,
                repositoryId,
            );

            if (!authDetails || !repoConfig) return [];

            const axiosClient = this.getAxiosInstance(authDetails);

            // Clean the path to ensure it doesn't have a leading slash which breaks the Data Center API
            const cleanPath = directoryPath.startsWith('/')
                ? directoryPath.substring(1)
                : directoryPath;

            // Bitbucket Data Center uses the /browse endpoint to look at specific directories
            const response = await axiosClient.get(
                `/projects/${repoConfig.workspaceId}/repos/${repoConfig.name}/browse/${cleanPath}`,
                {
                    params: { limit: 1000 },
                },
            );

            // The /browse endpoint returns the file/directory metadata inside a 'children' object
            const children = response.data.children?.values || [];

            return children.map((child: any) => {
                const isDirectory = child.type === 'DIRECTORY';
                // Construct the full path
                const fullPath = cleanPath
                    ? `${cleanPath}/${child.path.toString}`
                    : child.path.toString;

                return {
                    path: fullPath,
                    type: isDirectory ? 'directory' : 'file',
                    sha: '', // Data Center doesn't provide SHA directly in the browse endpoint
                    size: child.size,
                    url: '',
                    hasChildren: isDirectory,
                };
            });
        } catch (error) {
            this.logger.error({
                message: `Error getting repository tree for directory '${params.directoryPath}' in Data Center`,
                context: BitbucketDataCenterService.name,
                error,
            });
            return [];
        }
    }

    async isDraftPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<boolean> {
        try {
            // We already implemented the draft detection logic in our `transformDataCenterPR` method
            // inside `getPullRequest`, so we can reuse it here.
            const pr = await this.getPullRequest({
                organizationAndTeamData: params.organizationAndTeamData,
                repository: params.repository,
                prNumber: params.prNumber,
            });

            return pr?.isDraft ?? false;
        } catch (error) {
            this.logger.error({
                message: `Error checking if PR #${params.prNumber} is a draft in Data Center`,
                context: BitbucketDataCenterService.name,
                error,
            });
            return false;
        }
    }

    async getRepositoryContentBatch(
        _params: any,
    ): Promise<Map<string, any> | null> {
        // Not implemented for Bitbucket Data Center — callers fall
        // back to per-file `getRepositoryContentFile`.
        return null;
    }

    async getUsersByUsername(_params: any): Promise<Map<string, any> | null> {
        // Not implemented for Bitbucket Data Center — callers fall
        // back to per-user `getUserByUsername`.
        return null;
    }
    // ---- Kody Runtime (code-management.interface.ts optional methods) ----

    /** The server's base URL and the Authorization header of the stored credential; throws unsupported_auth without one. */
    private async runtimeServer(
        organizationAndTeamData: OrganizationAndTeamData,
    ) {
        const authDetails = await this.getAuthDetails(organizationAndTeamData);
        const host = authDetails?.host?.trim();
        if (
            !host ||
            !authDetails?.appPassword ||
            (authDetails.authMode !== AuthMode.TOKEN && !authDetails.username)
        ) {
            throw new RepositoryDownloadTokenError(
                'unsupported_auth',
                'A Bitbucket Data Center source download needs a stored host and token',
            );
        }
        const base = new URL(host.replace(/\/+$/, ''));
        return {
            authDetails,
            base: base.toString().replace(/\/+$/, ''),
            apiHost: base.host.toLowerCase(),
        };
    }

    /** `projects/{key}/repos/{slug}` of a configured repository, encoded; null when it is not the team's. */
    private async runtimeRepoPath(
        organizationAndTeamData: OrganizationAndTeamData,
        repositoryId: string,
    ): Promise<string | null> {
        const repoConfig = await this.getRepoConfig(
            organizationAndTeamData,
            repositoryId,
        );
        if (!repoConfig?.workspaceId || !repoConfig?.name) return null;
        return `projects/${encodeURIComponent(repoConfig.workspaceId)}/repos/${encodeURIComponent(repoConfig.name)}`;
    }

    /**
     * The commit's tarball from the server's archive API
     * (`/rest/api/latest/.../archive?at=<sha>&format=tar.gz`), dialed through
     * the guard every org-typed Git server goes through; every redirect hop is
     * judged again. The credential goes in the header only.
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
        const { authDetails, base, apiHost } = await this.runtimeServer(
            params.organizationAndTeamData,
        );
        const repo = await this.runtimeRepoPath(
            params.organizationAndTeamData,
            params.repository.id,
        );
        if (!repo) return { status: 404 };
        const headers = this.getAxiosInstance(authDetails).defaults
            .headers as Record<string, any>;
        const authorization =
            headers?.Authorization ?? headers?.common?.Authorization;
        const response = await integrationGuardedFetch(undefined, 'Git server')(
            `${base}/rest/api/latest/${repo}/archive?at=${params.sha}&format=tar.gz`,
            {
                headers: { Authorization: String(authorization) },
                signal: params.signal,
            },
        );
        if (response.status !== 200 || !response.body) {
            await response.body?.cancel().catch(() => undefined);
            return { status: response.status === 200 ? 502 : response.status };
        }
        const length = Number(response.headers.get('content-length'));
        return {
            status: 200,
            body: response.body,
            ...(Number.isSafeInteger(length) && length > 0
                ? { contentLength: length }
                : {}),
            format: 'tar.gz',
            apiHost,
        };
    }

    /** The connection's server host, from the stored connection only. */
    async repositorySourceApiHost(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<string> {
        return (await this.runtimeServer(organizationAndTeamData)).apiHost;
    }

    /** The default branch and its latest commit (`/branches/default`, one call). Null on 404 or an empty repository. */
    async getDefaultBranchHead(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
    }): Promise<{ branch: string; sha: string } | null> {
        const { authDetails } = await this.runtimeServer(
            params.organizationAndTeamData,
        );
        const repo = await this.runtimeRepoPath(
            params.organizationAndTeamData,
            params.repository.id,
        );
        if (!repo) return null;
        try {
            const { data, status } = await this.getAxiosInstance(
                authDetails,
            ).get(`/${repo}/branches/default`);
            if (status === 204) return null;
            const branch = data?.displayId;
            const sha = data?.latestCommit;
            return typeof branch === 'string' &&
                branch &&
                typeof sha === 'string' &&
                COMMIT_SHA_PATTERN.test(sha)
                ? { branch, sha }
                : null;
        } catch (error) {
            if ((error as any)?.response?.status === 404) return null;
            throw error;
        }
    }

    /** One file at an exact commit (`/raw/{path}?at=`); null when it is not there. Larger than maxBytes throws. */
    async getFileContentAtRef(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        path: string;
        ref: string;
        maxBytes: number;
    }): Promise<string | null> {
        const { authDetails } = await this.runtimeServer(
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
        try {
            const { data } = await this.getAxiosInstance(authDetails).get(
                `/${repo}/raw/${filePath}`,
                {
                    params: { at: params.ref },
                    responseType: 'arraybuffer',
                    // Stop reading past the bound instead of buffering any size.
                    maxContentLength: params.maxBytes,
                },
            );
            const bytes = Buffer.from(data);
            if (bytes.length > params.maxBytes)
                throw new Error(
                    `${params.path} is larger than ${params.maxBytes} bytes`,
                );
            return bytes.toString('utf8');
        } catch (error) {
            if ((error as any)?.response?.status === 404) return null;
            if (
                (error as any)?.code === 'ERR_BAD_RESPONSE' &&
                /maxContentLength/.test(String((error as any)?.message))
            ) {
                throw new Error(
                    `${params.path} is larger than ${params.maxBytes} bytes`,
                );
            }
            throw error;
        }
    }
}
