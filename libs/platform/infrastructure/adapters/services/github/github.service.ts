import type {
    RepositoryArchiveAnswer,
    RepositoryArchiveLinkAnswer,
    RepositoryArchiveRequest,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/repository-archive.type';
import {
    githubOwnApprovalState,
    type OwnApprovalState,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/own-approval-state';
import { connectionCacheScope } from '@libs/integrations/domain/integrations/utils/connection-cache-scope';
import { isTransientProviderError } from '../transient-provider-error';
import { withChangeRequestExitNote } from '@libs/common/utils/codeManagement/changeRequestNote';
import { answeredThreadRootIds } from '@libs/common/utils/codeManagement/answered-review-threads';
import { connectionScope } from '@libs/integrations/domain/integrations/utils/connection-scope';
import { assertGitServerUrlAllowed } from '../git-server-url.guard';
import { integrationGuardedFetch } from '@libs/llm/gateway-address-guard';
import { webhookConfigsOfInstance } from '@libs/common/utils/webhooks/webhook-source-host';
import type {
    ApprovalTeamMembership,
    ApprovalTeamMembershipParams,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/approvalTeamMembership.type';
import {
    BadRequestException,
    ConflictException,
    Inject,
    Injectable,
    InternalServerErrorException,
} from '@nestjs/common';
import {
    hostErrorBehind,
    isIntegrationLinkRefusal,
    logIntegrationLinkFailure,
    toIntegrationLinkError,
} from '../integration-link-error';
import { is429Error } from '@libs/core/infrastructure/http/rate-limit-retry';
import { extractDiffHunks } from './extract-diff-hunks';
import { isCommentPermissionRefusal } from './github-comment-permission';
import { CommentPermissionRefusedError } from '@libs/core/infrastructure/pipeline/interfaces/checks-adapter.interface';
import {
    DOWNLOAD_TOKEN_PERMISSIONS,
    downloadTokenProblem,
    numericRepositoryId,
    RepositoryDownloadTokenError,
    type RepositoryDownloadToken,
    devPatDownloadAllowed,
    COMMIT_SHA_PATTERN,
} from './repository-download-token';
import { hunkNewRanges, keepHunksWithin, prOwnedLines } from './pr-owned-hunks';
import { ConfigService } from '@nestjs/config';
import { createAppAuth } from '@octokit/auth-app';
import { INTEGRATION_REQUEST_TIMEOUT_MS } from '@libs/core/infrastructure/http/integration-timeouts';
import { runWithBoundedTimeout } from '@libs/core/workflow/infrastructure/run-with-bounded-timeout';
import { graphql } from '@octokit/graphql';
import { enterpriseServer313 } from '@octokit/plugin-enterprise-server';
import { retry } from '@octokit/plugin-retry';
import { groupCommentsByPullRequest } from './github-comment-sample';
import {
    githubUserAuthorizationUrl,
    installationAuthorizationRedirectUri,
    InstallationAuthorizationError,
    InstallationLinkProgress,
    installationLinkLogMetadata,
    isInstallationId,
    openInstallationState,
    sealInstallationState,
} from './installation-authorization';
import { throttling, type ThrottlingOptions } from '@octokit/plugin-throttling';
import { Octokit, RestEndpointMethodTypes } from '@octokit/rest';

import moment from 'moment-timezone';

import pLimit from 'p-limit';
import { v4 as uuidv4 } from 'uuid';

import { createLogger } from '@libs/core/log/logger';
import {
    deriveWebhookSecret,
    signsExistingWebhooks,
} from '@libs/common/utils/webhooks/webhookSignature';
import {
    GitHubReaction,
    Reaction,
} from '@libs/code-review/domain/codeReviewFeedback/enums/codeReviewCommentReaction.enum';
import { fitPRDescription } from '@libs/code-review/utils/fit-pr-description';
import { getCodeReviewBadge } from '@libs/common/utils/codeManagement/codeReviewBadge';
import { getSuggestionShield } from '@libs/common/utils/codeManagement/labels';
import { getSeverityLevelShield } from '@libs/common/utils/codeManagement/severityLevel';
import {
    resolveAgentPrompt,
    formatFixBlock,
    formatTitleLine,
} from '@libs/common/utils/codeManagement/suggestion-comment-blocks';
import { decrypt, encrypt } from '@libs/common/utils/crypto';
import { createHash } from 'node:crypto';
import { IntegrationServiceDecorator } from '@libs/common/utils/decorators/integration-service.decorator';
import {
    isFileMatchingGlob,
    isFileMatchingGlobCaseInsensitive,
} from '@libs/common/utils/glob-utils';
import {
    extractRepoData,
    extractRepoName,
    extractRepoNames,
} from '@libs/common/utils/helpers';
import {
    getTranslationsForLanguageByCategory,
    TranslationsCategory,
} from '@libs/common/utils/translations/translations';
import { CacheService } from '@libs/core/cache/cache.service';
import {
    CreateAuthIntegrationResult,
    CreateAuthIntegrationStatus,
    InstallationStatus,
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
import { classifyGitHubError } from '@libs/core/workflow/domain/errors/classify-github-error';
import { isRateLimitError } from '@libs/core/workflow/domain/errors/rate-limit.error';
import {
    AUTH_INTEGRATION_SERVICE_TOKEN,
    IAuthIntegrationService,
} from '@libs/integrations/domain/authIntegrations/contracts/auth-integration.service.contracts';
import { GithubAuthDetail } from '@libs/integrations/domain/authIntegrations/types/github-auth-detail.type';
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
import { IGithubService } from '@libs/platform/domain/github/contracts/github.service.contract';
import {
    CodeManagementIssue,
    GetIssueParams,
    ListIssuesParams,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/issues.type';
import {
    CheckAnnotation,
    CheckEvidence,
    CheckEvidenceConclusion,
    CheckEvidenceStatus,
    CheckEvidenceSupport,
    GetCheckEvidenceParams,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/checkEvidence.type';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';
import {
    isDeniedStatus,
    providerErrorStatus,
    RepositoryAccessDiagnosis,
    summarizeProviderError,
    UNKNOWN_REPOSITORY_ACCESS,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositoryAccessDiagnosis.type';
import {
    CodeManagementConnectionStatus,
    type HostAccount,
    ICodeManagementService,
    PullRequestFileChange,
} from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';
import type {
    ReadCommentParams,
    StoredComment,
} from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';
import { GitCloneParams } from '@libs/platform/domain/platformIntegrations/types/codeManagement/gitCloneParams.type';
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
import {
    RepositoryFile,
    RepositoryFileWithContent,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositoryFile.type';
import { IRepository } from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import {
    ALLOWLIST_TREES_ONLY,
    attachETagHooksAllowlist,
    ETagCacheEntry,
    ETagStore,
} from './octokit-etag-allowlist';
import {
    buildDefaultSourceBranchName,
    DEFAULT_COMMIT_MESSAGE,
    DEFAULT_PR_TITLE,
    EMPTY_REPO_SEED_COMMIT_MESSAGE,
    EMPTY_REPO_SEED_CONTENT,
    EMPTY_REPO_SEED_PATH,
} from '../code-management-defaults.constants';
import { listingFailed } from '../repository-listing';
import {
    failWebhookSetupForAll,
    runWebhookSetup,
    webhookSetupReachedEveryRepository,
    WebhookSetupResult,
} from '../webhook-setup/webhook-setup';
import { recordWebhookSetupOutcome } from '../webhook-setup/webhook-setup-failures.service';
import {
    contentRateLimitGate,
    contentRateLimitKey,
} from './content-rate-limit-gate';

interface ConnectedSelection {
    ownerById: Map<string, string>;
    ownerByName: Map<string, string>;
    owners: Set<string>;
}

interface GitHubAuthResponse {
    token: string;
    expiresAt: string;
    permissions?: Record<string, string>;
    repositorySelection?: string;
}

interface GitHubInstallationAccount {
    login: string;
    id: number;
    type: 'User' | 'Organization';
}

interface GitHubInstallationData {
    id: number;
    account: GitHubInstallationAccount;
    target_type: 'User' | 'Organization';
    target_id: number;
}

/** A compare response lists at most this many files, with no way to page. */
const GITHUB_COMPARE_MAX_FILES = 300;

/**
 * The patch of a file in a files or compare response. GitHub leaves `patch`
 * out both when it withholds a diff for size and when there is no diff: a
 * mode-only change (sent as `modified`), a binary file, a pure rename. Only
 * the second kind counts no changed line, and it is sent as an empty patch so
 * the review knows the file has no hunk a line comment could sit on.
 */
function patchOf(file: { patch?: string; changes?: number }) {
    return file.patch ?? (file.changes === 0 ? '' : undefined);
}

/** Who opened a PR in this many days counts as a recent PR author. */
const PULL_REQUEST_AUTHORS_WINDOW_DAYS = 60;

/**
 * Repositories whose PR list is walked at the same time. GitHub's secondary
 * rate limit forbids more than 100 concurrent requests per token, and the
 * client fails fast on it, so an organization with hundreds of repositories
 * must not list them all at once.
 */
const PULL_REQUEST_AUTHORS_REPO_CONCURRENCY = 10;

/** GitHub said the App installation is uninstalled or suspended. */
export class InstallationUnavailableError extends Error {}

/** Whether the error is that answer, itself or as the response of the HTTP error that wraps it. */
function isInstallationUnavailable(error: unknown): boolean {
    if (error instanceof InstallationUnavailableError) return true;
    const wrapped = error as { getResponse?: () => unknown } | undefined;
    return wrapped?.getResponse?.() instanceof InstallationUnavailableError;
}

/**
 * Whether GitHub's answer to minting an installation token refuses the
 * installation itself: 404 (uninstalled) or 403 (suspended, or a permission
 * the App was not granted), never a 403 that is a rate limit.
 */
function isInstallationRefusal(error: unknown): boolean {
    const status = providerErrorStatus(error);
    if (status === 404) return true;
    if (status !== 403) return false;
    const e = error as {
        message?: unknown;
        response?: { headers?: Record<string, unknown> };
    };
    const headers = e?.response?.headers ?? {};
    const rateLimited =
        String(headers['x-ratelimit-remaining']) === '0' ||
        headers['retry-after'] !== undefined ||
        /rate limit/i.test(String(e?.message ?? ''));
    return !rateLimited;
}

/** Blobs one GraphQL query asks for (one point of the GraphQL rate limit, however many are read). */
const GITHUB_BLOB_BATCH = 50;

/** The github.com REST API (the Kodus GitHub App and a PAT without a GHES host). */
const GITHUB_COM_API_BASE = 'https://api.github.com';

@Injectable()
@IntegrationServiceDecorator(PlatformType.GITHUB, 'codeManagement')
export class GithubService
    implements
        IGithubService,
        Omit<
            ICodeManagementService,
            | 'getOrganizations'
            | 'getUserById'
            | 'getLanguageRepository'
            | 'createSingleIssueComment'
        >
{
    private readonly MAX_RETRY_ATTEMPTS = 2;
    private readonly TTL = 50 * 60 * 1000; // 50 minutes
    // How long GitHub's "uninstalled" / "suspended" answer is trusted before
    // asking again: a reinstall or unsuspend is picked up within this window.
    private readonly UNAVAILABLE_INSTALLATION_TTL = 60 * 60 * 1000;

    private readonly logger = createLogger(GithubService.name);

    /** Caps on the extra annotation round trips a single review will make. */
    private static readonly MAX_ANNOTATED_RUNS = 10;
    private static readonly MAX_RAW_DIFF_CHARS = 8_000_000;
    private static readonly MAX_ANNOTATIONS_PER_RUN = 50;

    private readonly enterpriseOctokit = Octokit.plugin(
        enterpriseServer313,
        retry,
        throttling,
    );

    private readonly standardUserOctokit = Octokit.plugin(retry, throttling);

    constructor(
        @Inject(INTEGRATION_SERVICE_TOKEN)
        private readonly integrationService: IIntegrationService,

        @Inject(AUTH_INTEGRATION_SERVICE_TOKEN)
        private readonly authIntegrationService: IAuthIntegrationService,

        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,
        private readonly cacheService: CacheService,
        private readonly configService: ConfigService,
        private readonly mcpManagerService?: MCPManagerService,
    ) {}

    /** Creates the connection or rewrites its credentials; returns its id. */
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

    /**
     * The connection a connect call rewrites. The one named; else the one
     * already holding this App installation (a reconfigure, whatever the
     * caller asked; the same id linked on another server is another
     * installation); else none when the caller adds a new one, or the
     * workspace's only GitHub connection. With several and none of them
     * matching, it refuses instead of rewriting one of them.
     */
    private async findConnectionToUpdate(
        params: any,
        installationId?: string | number | null,
    ): Promise<any> {
        const scope = {
            organization: {
                uuid: params.organizationAndTeamData.organizationId,
            },
            team: { uuid: params.organizationAndTeamData.teamId },
            platform: PlatformType.GITHUB,
        };
        if (params.organizationAndTeamData?.integrationId) {
            return this.integrationService.findOne({
                ...scope,
                ...connectionScope(params.organizationAndTeamData),
            });
        }

        const existing =
            (await this.integrationService.find({ ...scope, status: true })) ??
            [];
        if (installationId != null) {
            const holding = existing.find(
                (connection) =>
                    String(
                        connection?.authIntegration?.authDetails
                            ?.installationId,
                    ) === String(installationId) &&
                    !this.appInstallationLinkedElsewhere(
                        connection.authIntegration.authDetails,
                    ),
            );
            if (holding) return holding;
        }
        if (params?.newConnection) return undefined;
        if (existing.length > 1) {
            throw new BadRequestException(
                'This workspace has several GitHub connections: reconnect one from its card in Settings > Git.',
            );
        }
        return existing[0];
    }

    private normalizeGithubHost(host?: string): string | undefined {
        if (!host?.trim()) {
            return undefined;
        }

        const normalized = host.trim().replace(/\/+$/, '');
        const withProtocol = /^https?:\/\//i.test(normalized)
            ? normalized
            : `https://${normalized}`;

        return withProtocol.replace(/\/+$/, '');
    }

    private getGithubApiBaseUrl(host?: string): string | undefined {
        const normalizedHost = this.normalizeGithubHost(host);

        if (!normalizedHost) {
            return undefined;
        }

        return `${normalizedHost}/api/v3`;
    }

    /**
     * Host of the GitHub Enterprise Server the GitHub App is registered on
     * (`API_GITHUB_APP_HOST`, e.g. `https://ghe.example.com`). The App is one
     * per deployment, like its id and private key, so its host is deployment
     * config too. Unset means github.com, and so does github.com itself: its
     * API is api.github.com, not github.com/api/v3.
     */
    private getGithubAppHost(): string | undefined {
        const host = this.normalizeGithubHost(
            this.configService?.get<string>('API_GITHUB_APP_HOST'),
        );
        return host && /^https?:\/\/(www\.)?github\.com$/i.test(host)
            ? undefined
            : host;
    }

    /**
     * The server an App installation record was linked on, when it is not the
     * one the App lives on now. A record without a host was linked on
     * github.com: before the App could live on GHES, none stored one.
     * Installation ids are only unique on one server, so such a record's id
     * names an unrelated installation here.
     */
    private appInstallationLinkedElsewhere(authDetail?: {
        host?: string;
    }): { linkedOn: string; appHost: string } | undefined {
        const linkedOn = this.getGithubWebBaseUrl(authDetail?.host);
        const appHost = this.getGithubWebBaseUrl(this.getGithubAppHost());
        return linkedOn === appHost ? undefined : { linkedOn, appHost };
    }

    private getGithubWebBaseUrl(host?: string): string {
        const normalizedHost = this.normalizeGithubHost(host);

        if (!normalizedHost) {
            return 'https://github.com';
        }

        return normalizedHost;
    }

    private createUserOctokitClient(params: {
        auth: string;
        host?: string;
        retries?: number;
        retry?: {
            doNotRetry: number[];
        };
        /** The throttling plugin's options. Clients with the same `id`
         *  share the plugin's write queues. */
        throttle?: ThrottlingOptions;
    }): Octokit {
        const baseUrl = this.getGithubApiBaseUrl(params.host);
        const throttleConfig: ThrottlingOptions = params.throttle ?? {
            onRateLimit: () => false,
            onSecondaryRateLimit: () => false,
        };

        // Use the enterprise plugin only for GHES hosts to avoid changing
        // endpoint behavior for github.com PAT integrations.
        if (!baseUrl) {
            return new this.standardUserOctokit({
                auth: params.auth,
                request: { retries: params.retries ?? 0 },
                ...(params.retry && { retry: params.retry }),
                throttle: throttleConfig,
            }) as unknown as Octokit;
        }

        // A GHES host is the org's: every connection to it is judged by what
        // it resolves to then (gateway-address-guard.ts).
        return new this.enterpriseOctokit({
            auth: params.auth,
            ...(baseUrl && { baseUrl }),
            request: {
                retries: params.retries ?? 0,
                fetch: integrationGuardedFetch(undefined, 'Git server'),
            },
            ...(params.retry && { retry: params.retry }),
            throttle: throttleConfig,
        }) as unknown as Octokit;
    }

    private assertGithubAppEnv(): void {
        const required = [
            'API_GITHUB_APP_ID',
            'API_GITHUB_PRIVATE_KEY',
        ] as const;

        const missing = required.filter(
            (key) => !this.configService.get<string>(key)?.trim(),
        );

        if (missing.length > 0) {
            const message = `GitHub App is not configured. Missing required env var(s): ${missing.join(', ')}. Populate them from your GitHub App settings (https://github.com/settings/apps/<your-app>) and restart the API.`;
            this.logger.error({
                message,
                context: GithubService.name,
            });
            throw new BadRequestException(message);
        }
    }

    // OAuth web-flow specific check — only relevant when exchanging an
    // installation code for tokens via authenticateWithCodeOauth.
    private assertGithubOAuthEnv(): void {
        const required = [
            'GLOBAL_GITHUB_CLIENT_ID',
            'API_GITHUB_CLIENT_SECRET',
        ] as const;

        const missing = required.filter(
            (key) => !this.configService.get<string>(key)?.trim(),
        );

        if (missing.length > 0) {
            const message = `GitHub OAuth is not configured. Missing required env var(s): ${missing.join(', ')}. Populate them from your GitHub App settings (https://github.com/settings/apps/<your-app>) and restart the API.`;
            this.logger.error({
                message,
                context: GithubService.name,
            });
            throw new BadRequestException(message);
        }
    }

    // Helper functions
    private createOctokitInstance(): Octokit {
        this.assertGithubAppEnv();

        let privateKey = this.configService.get<string>(
            'API_GITHUB_PRIVATE_KEY',
        );

        if (privateKey) {
            // Trim whitespace first
            privateKey = privateKey.trim();

            // Remove surrounding double quotes if present (common in .env misconfiguration)
            privateKey = privateKey.replace(/^"|"$/g, '');

            // Remove escape characters that might have been added by JSON stringify/env injection
            privateKey = privateKey.replace(/\\n/g, '\n');

            // Check if key is malformed (single line or missing newlines between headers)
            // Supports both PKCS#1 (RSA PRIVATE KEY) and PKCS#8 (PRIVATE KEY)
            const headerMatch = privateKey.match(
                /-----BEGIN (RSA )?PRIVATE KEY-----/,
            );
            if (headerMatch && !privateKey.includes(`${headerMatch[0]}\n`)) {
                // Aggressively clean: remove headers, spaces, newlines, trim
                const cleanBody = privateKey
                    .replace(/-----BEGIN (RSA )?PRIVATE KEY-----/g, '')
                    .replace(/-----END (RSA )?PRIVATE KEY-----/g, '')
                    .replace(/\s+/g, '') // Remove all whitespaces/newlines from body
                    .trim();

                const header = headerMatch[0];
                const footer = header.replace('BEGIN', 'END');

                // Reformat to proper PEM with 64 char line breaks
                const chunks = cleanBody.match(/.{1,64}/g) || [];
                privateKey = `${header}\n${chunks.join('\n')}\n${footer}`;
            }
        }

        if (!privateKey) {
            this.logger.error({
                message: 'Github Private Key is missing or invalid',
                context: GithubService.name,
            });
        }

        const appBaseUrl = this.getGithubApiBaseUrl(this.getGithubAppHost());

        return new Octokit({
            // createAppAuth requests installation tokens through this client's
            // request defaults, so the base URL also routes them to GHES.
            ...(appBaseUrl && { baseUrl: appBaseUrl }),
            request: {
                timeout: 60000,
            },
            authStrategy: createAppAuth,
            auth: {
                appId: this.configService.get<string>('API_GITHUB_APP_ID'),
                privateKey: privateKey,
                clientId: this.configService.get<string>(
                    'GLOBAL_GITHUB_CLIENT_ID',
                ),
                clientSecret: this.configService.get<string>(
                    'API_GITHUB_CLIENT_SECRET',
                ),
            },
        });
    }

    async createOrUpdateIntegrationConfig(params: any): Promise<any> {
        try {
            const integration = await this.integrationService.findOne({
                organization: {
                    uuid: params.organizationAndTeamData.organizationId,
                },
                team: { uuid: params.organizationAndTeamData.teamId },
                ...connectionScope(params.organizationAndTeamData),
                platform: PlatformType.GITHUB,
            });

            if (!integration && params.expectedRepositories) {
                throw new ConflictException(
                    'Git connection no longer available.',
                );
            }
            if (!integration) {
                return;
            }

            const githubAuthDetail = await this.getGithubAuthDetails(
                params.organizationAndTeamData,
            );

            // `deferWebhooks` marks an intermediate chunk of a chunked save,
            // whose persisted selection is still partial. Reconciling here
            // would read that partial selection as the desired state and
            // delete the webhooks of every repository outside it — with 200
            // repositories saved in chunks of 50, the first chunk removes the
            // other 150, and the later chunks recreate them. In between, those
            // repositories silently stop delivering PR events, and the hooks
            // never come back if the process dies mid-save. The last chunk
            // arrives with the complete selection and reconciles once.
            const shouldRefreshTokenWebhooks =
                githubAuthDetail?.authMode === AuthMode.TOKEN &&
                params.configKey === IntegrationConfigKey.REPOSITORIES &&
                !params.deferWebhooks;

            const previousRepositories = shouldRefreshTokenWebhooks
                ? ((await this.findOneByOrganizationAndTeamDataAndConfigKey(
                      params.organizationAndTeamData,
                      IntegrationConfigKey.REPOSITORIES,
                  )) ?? [])
                : [];

            const updatedConfig =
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

            if (params.configKey === IntegrationConfigKey.REPOSITORIES) {
                this.forgetConnectedSelections(params.organizationAndTeamData);
            }

            if (shouldRefreshTokenWebhooks) {
                // The config update does not return the saved row
                // (`integrationConfig.repository.ts` update needs the
                // integration in its filter), so an append's request holds
                // only the repositories it adds. An append never removes:
                // the selection is what was there plus what it adds.
                const requested = <Repositories[]>(params.configValue ?? []);
                const nextRepositories = <Repositories[]>(
                    (updatedConfig?.configValue ??
                        (params.type === 'append'
                            ? [...previousRepositories, ...requested]
                            : requested))
                );
                const removedRepositories = previousRepositories.filter(
                    (previousRepository) =>
                        !nextRepositories.some(
                            (nextRepository) =>
                                nextRepository.id?.toString() ===
                                    previousRepository.id?.toString() ||
                                nextRepository.name === previousRepository.name,
                        ),
                );

                if (removedRepositories.length > 0) {
                    await this.deleteWebhook({
                        organizationAndTeamData: params.organizationAndTeamData,
                        repositories: removedRepositories,
                    });
                }

                await this.createPullRequestWebhook({
                    organizationAndTeamData: params.organizationAndTeamData,
                    integrationId: integration?.uuid,
                });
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
            // An App link words and logs its own failures, with the step it
            // reached; mapping again would turn its faults into refusals.
            if (params?.authMode === AuthMode.OAUTH) {
                throw err;
            }
            const linkError = toIntegrationLinkError(err, 'GitHub');
            logIntegrationLinkFailure(this.logger, {
                provider: 'GitHub',
                context: GithubService.name,
                err,
                linkError,
                // Named fields only: params carries the PAT.
                metadata: {
                    organizationAndTeamData: params?.organizationAndTeamData,
                    authMode: params?.authMode,
                    host: params?.host,
                },
            });
            throw linkError;
        }
    }

    /**
     * GitHub's authorization page for linking an installation, with a state
     * bound to the user and organization asking (see
     * installation-authorization).
     */
    getInstallationAuthorizationUrl(params: {
        installationId: unknown;
        userId: string;
        organizationId: string;
        newConnection?: boolean;
    }): { url: string } {
        if (!isInstallationId(params.installationId)) {
            throw new BadRequestException('Invalid GitHub installation id.');
        }
        if (!params.userId || !params.organizationId) {
            throw new BadRequestException('A signed-in user is required.');
        }
        this.assertGithubOAuthEnv();
        const redirectUri = this.installationRedirectUri();
        const state = sealInstallationState({
            installationId: params.installationId,
            userId: params.userId,
            organizationId: params.organizationId,
            ...(params.newConnection ? { newConnection: true as const } : {}),
        });
        return {
            url: githubUserAuthorizationUrl(
                this.configService.get<string>('GLOBAL_GITHUB_CLIENT_ID'),
                state,
                redirectUri,
                this.getGithubWebBaseUrl(this.getGithubAppHost()),
            ),
        };
    }

    private installationRedirectUri(): string {
        // Self-hosted installs set NEXTAUTH_URL, the web app's public URL,
        // in the .env every service reads; cloud sets API_FRONTEND_URL.
        const frontendUrl = (
            this.configService.get<string>('API_FRONTEND_URL') ||
            this.configService.get<string>('NEXTAUTH_URL')
        )?.trim();
        // A server misconfiguration, not a bad request (as BillingSignatureGuard
        // treats a missing secret).
        if (!frontendUrl) {
            throw new InternalServerErrorException(
                'Neither API_FRONTEND_URL nor NEXTAUTH_URL is configured: one is needed to send the user back from GitHub.',
            );
        }
        return installationAuthorizationRedirectUri(frontendUrl);
    }

    /**
     * Proof that the caller can see the installation on GitHub before it is
     * linked: the code from GitHub's user authorization of the App becomes a
     * user token, and that user's installations must include this one. The
     * installation must not belong to another Kodus organization either.
     */
    private async assertCanLinkInstallation(
        appOctokit: Octokit,
        params: any,
        progress: InstallationLinkProgress = { step: 'open-state' },
    ): Promise<void> {
        const installationId = params?.code;
        if (!isInstallationId(installationId)) {
            throw new BadRequestException('Invalid GitHub installation id.');
        }
        const organizationId = params?.organizationAndTeamData?.organizationId;

        progress.step = 'open-state';
        let state: ReturnType<typeof openInstallationState>;
        try {
            state = openInstallationState(params?.githubState);
        } catch (err) {
            if (err instanceof InstallationAuthorizationError) {
                throw new BadRequestException(err.message);
            }
            throw err;
        }
        if (
            state.installationId !== installationId ||
            !params?.userId ||
            state.userId !== params.userId ||
            state.organizationId !== organizationId
        ) {
            throw new BadRequestException(
                'The GitHub authorization was issued for another connection. Start the GitHub connection again.',
            );
        }
        if (typeof params?.githubCode !== 'string' || !params.githubCode) {
            throw new BadRequestException(
                'The GitHub authorization is missing or invalid. Start the GitHub connection again.',
            );
        }

        progress.step = 'exchange-user-code';
        let userToken: string;
        try {
            const userAuth = (await appOctokit.auth({
                type: 'oauth-user',
                code: params.githubCode,
                redirectUrl: this.installationRedirectUri(),
            })) as { token: string };
            userToken = userAuth.token;
        } catch {
            throw new BadRequestException(
                'GitHub did not accept the authorization. Start the GitHub connection again.',
            );
        }

        progress.step = 'list-user-installations';
        const installations = await this.createUserOctokit(userToken).paginate(
            'GET /user/installations',
            { per_page: 100 },
        );
        // GitHub's list can carry null entries; one must not end the link
        // with "Cannot read properties of null (reading 'id')".
        if (!installations.some((i) => String(i?.id) === installationId)) {
            throw new BadRequestException(
                'Your GitHub account cannot access this installation of the Kodus app. Ask an owner of the GitHub organization to connect it.',
            );
        }

        progress.step = 'check-existing-links';
        // Every active link, not one of them: an installation linked to the
        // caller's organization may also be linked to another one. A link made
        // on another server names another installation with the same id.
        const linked = (
            await Promise.all(
                [Number(installationId), installationId].map((id) =>
                    this.authIntegrationService.find({
                        authDetails: { installationId: id },
                        status: true,
                    }),
                ),
            )
        )
            .flat()
            .filter(
                (integration) =>
                    !this.appInstallationLinkedElsewhere(
                        integration?.authDetails,
                    ),
            );
        if (
            linked.some(
                (integration) =>
                    integration?.organization?.uuid &&
                    integration.organization.uuid !== organizationId,
            )
        ) {
            throw new BadRequestException(
                'This GitHub installation is already connected to another Kodus organization.',
            );
        }
        // Asked for a new connection while a connection of this workspace
        // holds the installation (an intent left over from an earlier
        // attempt): that connection is reconnected instead. One of another
        // workspace is refused.
        const teamId = params?.organizationAndTeamData?.teamId;
        if (
            params?.newConnection &&
            linked.some(
                (integration) =>
                    integration?.organization?.uuid === organizationId &&
                    integration?.team?.uuid !== teamId,
            )
        ) {
            throw new BadRequestException(
                'This GitHub account is already connected in this Kodus organization.',
            );
        }
    }

    private createUserOctokit(userToken: string): Octokit {
        // The user authorized the App, so the token was issued where the App
        // lives (API_GITHUB_APP_HOST, unset = github.com).
        const appBaseUrl = this.getGithubApiBaseUrl(this.getGithubAppHost());
        return new Octokit({
            auth: userToken,
            ...(appBaseUrl && { baseUrl: appBaseUrl }),
            request: { timeout: 60000 },
        });
    }

    async authenticateWithCodeOauth(
        params: any,
    ): Promise<CreateAuthIntegrationResult> {
        // Which step a failed link stopped at: the error below is rewrapped
        // for the client, so without it the log only shows the catch.
        const progress: InstallationLinkProgress = { step: 'check-env' };
        try {
            this.assertGithubOAuthEnv();
            const appOctokit = this.createOctokitInstance();

            await this.assertCanLinkInstallation(appOctokit, params, progress);

            progress.step = 'mint-installation-token';
            const installationAuthentication = await appOctokit.auth({
                type: 'installation',
                installationId: params.code,
            });

            progress.step = 'get-installation';
            const installLogin = await appOctokit.rest.apps.getInstallation({
                installation_id: parseInt(params.code),
            });

            // Removed restriction for personal accounts - now we support both organizations and personal accounts
            // Detectar tipo de conta e cachear no authDetails
            const installationData =
                installLogin.data as GitHubInstallationData;
            progress.targetType = installationData?.target_type;
            progress.hasAccount = !!installationData?.account;
            const accountLogin = installationData.account.login;
            const accountType =
                installationData.target_type.toLowerCase() === 'user'
                    ? 'user'
                    : 'organization';

            const installationToken: string | undefined =
                // @ts-expect-error property not found in type
                installationAuthentication?.token;

            const authDetails = {
                // Encrypt at rest like the PAT path (authenticateWithToken):
                // the installation token is a live credential and must not be
                // persisted in clear. Every
                // reader already decrypt()s authToken.
                authToken: installationToken
                    ? encrypt(installationToken)
                    : null,
                installationId:
                    // @ts-expect-error property not found in type
                    installationAuthentication?.installationId || null,
                org: accountLogin || null,
                authMode: params.authMode || AuthMode.OAUTH,
                accountType: accountType as 'organization' | 'user',
                ...(this.getGithubAppHost() && {
                    host: this.getGithubAppHost(),
                }),
            };

            progress.step = 'list-repositories';
            const repoPermissions = await this.checkRepositoryPermissions({
                organizationAndTeamData: params.organizationAndTeamData,
                org: accountLogin,
                authDetails,
            });

            if (!repoPermissions.success) {
                this.logger.warn({
                    message:
                        'GitHub App installation not linked: no repository visible to it',
                    context: GithubService.name,
                    metadata: {
                        ...installationLinkLogMetadata(params, progress),
                        status: repoPermissions.status,
                    },
                });
                return repoPermissions;
            }

            progress.step = 'find-integration';
            const integration = await this.findConnectionToUpdate(
                params,
                authDetails.installationId,
            );

            progress.step = integration
                ? 'update-integration'
                : 'create-integration';
            const integrationId = await this.handleIntegration(
                integration,
                authDetails,
                params.organizationAndTeamData,
            );
            const connectionTeamData = {
                ...params.organizationAndTeamData,
                integrationId,
            };

            progress.step = 'update-installation-status';
            const githubStatus =
                await this.findOneByOrganizationId(connectionTeamData);
            if (
                githubStatus?.installationStatus === InstallationStatus.PENDING
            ) {
                await this.updateInstallationItems(
                    {
                        installationStatus: InstallationStatus.SUCCESS,
                        organizationName: accountLogin,
                    },
                    connectionTeamData,
                );
            }

            this.logger.log({
                message: 'GitHub App installation linked',
                context: GithubService.name,
                metadata: {
                    ...installationLinkLogMetadata(params, progress),
                    created: !integration,
                    integrationId,
                },
            });

            return {
                success: true,
                status: CreateAuthIntegrationStatus.SUCCESS,
                integrationId,
            };
        } catch (err) {
            const metadata = {
                ...installationLinkLogMetadata(params, progress),
                githubStatus: err?.status,
            };
            // The user gives no token here: a 401 is GitHub refusing the
            // App's own credentials.
            const linkError = toIntegrationLinkError(err, 'GitHub', {
                kodusCredentials: true,
            });
            if (isIntegrationLinkRefusal(linkError)) {
                // An expected refusal (state, access, another org's link,
                // GitHub refusing the App): the reason is what the user sees.
                const hostError = hostErrorBehind(linkError);
                this.logger.warn({
                    message: 'GitHub App installation link refused',
                    context: GithubService.name,
                    ...(hostError && { error: hostError }),
                    metadata: { ...metadata, reason: linkError.message },
                });
                throw linkError;
            }
            this.logger.error({
                message: 'GitHub App installation link failed',
                context: GithubService.name,
                error: err,
                metadata,
            });
            throw linkError;
        }
    }

    async authenticateWithToken(
        params: any,
    ): Promise<CreateAuthIntegrationResult> {
        try {
            const { token } = params;
            const normalizedHost = this.normalizeGithubHost(params.host);
            await assertGitServerUrlAllowed(normalizedHost);
            const userOctokit = this.createUserOctokitClient({
                auth: token,
                host: normalizedHost,
            });

            const user = await userOctokit.rest.users.getAuthenticated();

            const organizations = await userOctokit.paginate(
                userOctokit.rest.orgs.listForAuthenticatedUser,
                { per_page: 100 },
            );
            // The connection this call rewrites, if any: a reconnect keeps
            // the account it holds unless the caller names another one.
            const integration = await this.findConnectionToUpdate({
                organizationAndTeamData: params.organizationAndTeamData,
                newConnection: params.newConnection,
            });
            const held = integration?.authIntegration?.authDetails as
                { org?: string; accountType?: string } | undefined;
            const given =
                typeof params.organizationLogin === 'string'
                    ? params.organizationLogin.trim().toLowerCase()
                    : params.organizationLogin;
            // An empty optional field is not a request.
            const asked = given === null || given === '' ? undefined : given;
            const keepsUser =
                asked === undefined && held?.accountType === 'user';
            if (
                keepsUser &&
                held?.org &&
                held.org.toLowerCase() !== user.data.login.toLowerCase()
            ) {
                throw new BadRequestException(
                    `The token belongs to ${user.data.login}, not ${held.org}, the GitHub account this connection holds.`,
                );
            }
            const requestedLogin =
                asked ??
                (held?.accountType === 'organization' && held.org
                    ? held.org.toLowerCase()
                    : undefined);
            const listedLogin = keepsUser
                ? undefined
                : requestedLogin === undefined
                  ? organizations[0]?.login
                  : organizations.find(
                        ({ login }) => login.toLowerCase() === requestedLogin,
                    )?.login;
            // A fine-grained token lists no organizations, so the list is
            // not the whole answer: the repositories it reaches are.
            const organizationLogin =
                listedLogin ??
                (typeof requestedLogin === 'string' && requestedLogin
                    ? await this.organizationReachedByToken(
                          userOctokit,
                          requestedLogin,
                      )
                    : undefined);
            if (requestedLogin !== undefined && !organizationLogin) {
                throw new BadRequestException(
                    asked === undefined
                        ? `The token does not reach ${held?.org}, the GitHub organization this connection holds.`
                        : 'The token does not reach the requested GitHub organization.',
                );
            }
            const accountLogin = organizationLogin ?? user.data.login;
            const accountType = organizationLogin ? 'organization' : 'user';

            const encryptedPAT = encrypt(token);

            const authDetails = {
                authToken: encryptedPAT,
                org: accountLogin,
                authMode: params.authMode || AuthMode.TOKEN,
                host: normalizedHost,
                accountType: accountType as 'organization' | 'user',
            };

            const repoPermissions = await this.checkRepositoryPermissions({
                organizationAndTeamData: params.organizationAndTeamData,
                org: accountLogin,
                authDetails,
            });

            if (!repoPermissions.success) return repoPermissions;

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
            throw toIntegrationLinkError(err, 'GitHub');
        }
    }

    /**
     * The login of the organization, as GitHub spells it, when the token
     * reaches one of its private repositories; undefined otherwise. A public
     * repository is readable by any token, so it proves no access.
     */
    private async organizationReachedByToken(
        octokit: any,
        login: string,
    ): Promise<string | undefined> {
        const pages = octokit.paginate.iterator(
            octokit.rest.repos.listForAuthenticatedUser,
            { per_page: 100 },
        );
        for await (const { data } of pages) {
            const owner = data.find(
                (repository) =>
                    repository.private === true &&
                    repository.owner?.type === 'Organization' &&
                    repository.owner.login.toLowerCase() === login,
            )?.owner;
            if (owner) return owner.login;
        }
        return undefined;
    }

    /**
     * Obtém o owner correto para operações de API GitHub
     * Para organizações: usa o nome da organização
     * Para contas pessoais: usa o nome do usuário autenticado
     * @param githubAuthDetail - detalhes de autenticação do GitHub
     * @param octokit - instância do Octokit
     * @returns owner correto para usar nas chamadas de API
     */
    private async getCorrectOwner(
        githubAuthDetail: GithubAuthDetail,
        octokit: any,
    ): Promise<string> {
        // Usar cache do accountType se disponível
        if (githubAuthDetail.accountType) {
            if (githubAuthDetail.accountType === 'organization') {
                return githubAuthDetail.org;
            } else if (githubAuthDetail.authMode === AuthMode.OAUTH) {
                return githubAuthDetail.org;
            } else {
                // Para contas pessoais, usar o nome do usuário autenticado
                const user = await octokit.rest.users.getAuthenticated();
                return user.data.login;
            }
        }

        // Para integrações legadas, assumir organização (historicamente só orgs eram permitidas)
        this.logger.log({
            message: 'Legacy integration detected - assuming organization',
            context: 'GitHubService',
            metadata: { org: githubAuthDetail.org },
        });

        return githubAuthDetail.org;
    }

    async findRepositoryByName(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        name: string;
    }): Promise<Partial<Repository> | null> {
        const repositories = await this.getRepositories({
            organizationAndTeamData: params.organizationAndTeamData,
        });

        const wanted = params.name.trim().toLowerCase();
        const foundRepo = repositories.find((repo) => {
            const fullName = (
                repo.full_name || `${repo.organizationName}/${repo.name}`
            ).toLowerCase();

            return repo.name.toLowerCase() === wanted || fullName === wanted;
        });

        if (!foundRepo) {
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

        const pullRequestTitle = title?.trim() || DEFAULT_PR_TITLE;
        const resolvedBaseBranch =
            baseBranch ||
            targetBranch ||
            (await this.getDefaultBranch({
                organizationAndTeamData,
                repository,
            }));
        const resolvedSourceBranch =
            sourceBranch || buildDefaultSourceBranchName();
        const resolvedTargetBranch = targetBranch || resolvedBaseBranch;
        const resolvedCommitMessage =
            commitMessage?.trim() || DEFAULT_COMMIT_MESSAGE;

        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            const octokit = await this.instanceOctokit(
                organizationAndTeamData,
                githubAuthDetail,
            );

            const owner = await this.ownerFor(
                repository,
                githubAuthDetail,
                octokit,
            );

            // A freshly created repository has no ref for its default branch
            // yet, so branch creation and the PR below fail with "Git
            // Repository is empty". Seed an initial commit first so there is a
            // base branch to branch from and target.
            await this.ensureBaseBranchExists({
                octokit,
                owner,
                repo: repository.name,
                baseBranch: resolvedBaseBranch,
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
                this.logger.error({
                    message: 'Failed to upload files for pull request creation',
                    context: GithubService.name,
                    metadata: {
                        repository: repository.name,
                        sourceBranch: resolvedSourceBranch,
                        targetBranch: resolvedTargetBranch,
                        baseBranch: resolvedBaseBranch,
                        title: pullRequestTitle,
                        files: files.map((f) => f.path),
                    },
                });
                throw new Error(
                    `Failed to upload files to "${repository.name}" for the pull request.`,
                );
            }

            const prResponse = await octokit.rest.pulls.create({
                owner,
                repo: repository.name,
                title: pullRequestTitle,
                head: resolvedSourceBranch,
                base: resolvedTargetBranch,
                body: description,
            });

            if (prResponse.status === 201) {
                const prData = prResponse.data;

                return {
                    id: prData.id.toString(),
                    number: prData.number,
                    title: prData.title,
                    prURL: prData.html_url,
                };
            } else {
                this.logger.error({
                    message: 'Failed to create pull request',
                    context: GithubService.name,
                    metadata: {
                        repository: repository.name,
                        sourceBranch: resolvedSourceBranch,
                        targetBranch: resolvedTargetBranch,
                        baseBranch: resolvedBaseBranch,
                        title: pullRequestTitle,
                        files: files.map((f) => f.path),
                        status: prResponse.status,
                    },
                });

                throw new Error(
                    `GitHub rejected the pull request creation (status ${prResponse.status}).`,
                );
            }
        } catch (error) {
            this.logger.error({
                message: 'Error creating pull request with files',
                context: GithubService.name,
                error,
                metadata: {
                    repository: repository.name,
                    sourceBranch: resolvedSourceBranch,
                    targetBranch: resolvedTargetBranch,
                    baseBranch: resolvedBaseBranch,
                    title: pullRequestTitle,
                    files: files.map((f) => f.path),
                },
            });

            // Propagate the real cause (empty repo, permissions, etc.) so the
            // caller can surface it instead of a generic "failed" message.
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

        const resolvedBaseBranch =
            baseBranch ||
            (await this.getDefaultBranch({
                organizationAndTeamData,
                repository,
            }));
        const resolvedBranchName = branchName || resolvedBaseBranch;
        const resolvedMessage = message?.trim() || DEFAULT_COMMIT_MESSAGE;

        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            const tokenAuthorIdentity =
                githubAuthDetail?.authMode === AuthMode.TOKEN && author?.name
                    ? {
                          name: author.name,
                          email: author.email || 'kody@kodus.io',
                      }
                    : undefined;

            const octokit = await this.instanceOctokit(
                organizationAndTeamData,
                githubAuthDetail,
            );

            const owner = await this.ownerFor(
                repository,
                githubAuthDetail,
                octokit,
            );

            const { data: baseRef } = await octokit.rest.git.getRef({
                owner,
                repo: repository.name,
                ref: `heads/${resolvedBaseBranch}`,
            });
            const baseSha = baseRef.object.sha;

            let parentSha = baseSha;
            let branchAlreadyExists = resolvedBranchName === resolvedBaseBranch;

            if (resolvedBranchName !== resolvedBaseBranch) {
                try {
                    const { data: sourceBranchRef } =
                        await octokit.rest.git.getRef({
                            owner,
                            repo: repository.name,
                            ref: `heads/${resolvedBranchName}`,
                        });

                    parentSha = sourceBranchRef.object.sha;
                    branchAlreadyExists = true;
                } catch (error) {
                    if ((error as { status?: number })?.status !== 404) {
                        throw error;
                    }
                }
            }

            const treeItems = await Promise.all(
                files.map(async (file) => {
                    const operation = file.operation || 'upsert';

                    if (operation === 'delete') {
                        return {
                            path: file.path,
                            mode: '100644' as const,
                            type: 'blob' as const,
                            sha: null,
                        };
                    }

                    if (typeof file.content !== 'string') {
                        throw new Error(
                            `File content is required for upsert operation: ${file.path}`,
                        );
                    }

                    const { data: blob } = await octokit.rest.git.createBlob({
                        owner,
                        repo: repository.name,
                        content: Buffer.from(file.content).toString('base64'),
                        encoding: 'base64',
                    });

                    return {
                        path: file.path,
                        mode: '100644' as const,
                        type: 'blob' as const,
                        sha: blob.sha,
                    };
                }),
            );

            // GitHub's createTree fails atomically with GitRPC::BadObjectState
            // when any delete op targets a path that doesn't exist in
            // base_tree. Filter and retry once before giving up — this covers
            // DB/repo drift (e.g., a directory group with kody-rules but no
            // kodus-config.yml override never produced a config file on disk).
            let effectiveTreeItems = treeItems;
            let createdTreeSha: string;
            try {
                const { data: tree } = await octokit.rest.git.createTree({
                    owner,
                    repo: repository.name,
                    tree: effectiveTreeItems,
                    base_tree: parentSha,
                });
                createdTreeSha = tree.sha;
            } catch (treeError) {
                if (!this.isBadObjectStateError(treeError)) {
                    throw treeError;
                }

                const existingPaths = await this.fetchTreeBlobPaths(
                    octokit,
                    owner,
                    repository.name,
                    parentSha,
                );

                if (existingPaths === null) {
                    // Couldn't reliably enumerate the tree — don't risk a
                    // false-positive filter. Rethrow original error.
                    throw treeError;
                }

                const filtered = effectiveTreeItems.filter((item) => {
                    if (item.sha === null) {
                        return existingPaths.has(item.path);
                    }
                    return true;
                });

                if (filtered.length === effectiveTreeItems.length) {
                    // Nothing to drop — error came from something else.
                    throw treeError;
                }

                const droppedPaths = effectiveTreeItems
                    .filter(
                        (item) =>
                            item.sha === null && !existingPaths.has(item.path),
                    )
                    .map((item) => item.path);

                if (filtered.length === 0) {
                    // Updating an existing tracked PR is fine — the branch
                    // already has whatever it had before. For a fresh branch
                    // there's nothing to commit and no branch to attach a PR
                    // to, so signal failure to the caller.
                    if (branchAlreadyExists) {
                        this.logger.warn({
                            message:
                                'All requested file operations were no-ops on an existing branch; skipping commit',
                            context: GithubService.name,
                            metadata: {
                                repository: repository.name,
                                branchName: resolvedBranchName,
                                droppedPaths,
                            },
                        });
                        return true;
                    }
                    this.logger.warn({
                        message:
                            'All requested deletes targeted non-existent paths and no upserts remain; nothing to commit on a new branch',
                        context: GithubService.name,
                        metadata: {
                            repository: repository.name,
                            branchName: resolvedBranchName,
                            droppedPaths,
                        },
                    });
                    return false;
                }

                this.logger.warn({
                    message:
                        'Retrying tree creation after dropping deletes for non-existent paths',
                    context: GithubService.name,
                    metadata: {
                        repository: repository.name,
                        branchName: resolvedBranchName,
                        droppedPaths,
                    },
                });

                effectiveTreeItems = filtered;
                const { data: retryTree } = await octokit.rest.git.createTree({
                    owner,
                    repo: repository.name,
                    tree: effectiveTreeItems,
                    base_tree: parentSha,
                });
                createdTreeSha = retryTree.sha;
            }

            const { data: commit } = await octokit.rest.git.createCommit({
                owner,
                repo: repository.name,
                message: resolvedMessage,
                tree: createdTreeSha,
                parents: [parentSha],
                ...(tokenAuthorIdentity
                    ? {
                          author: tokenAuthorIdentity,
                          committer: tokenAuthorIdentity,
                      }
                    : {}),
            });

            if (branchAlreadyExists) {
                await octokit.rest.git.updateRef({
                    owner,
                    repo: repository.name,
                    ref: `heads/${resolvedBranchName}`,
                    sha: commit.sha,
                });
            } else {
                await octokit.rest.git.createRef({
                    owner,
                    repo: repository.name,
                    ref: `refs/heads/${resolvedBranchName}`,
                    sha: commit.sha,
                });
            }

            return true;
        } catch (error) {
            this.logger.error({
                message: 'Error uploading files to GitHub',
                context: GithubService.name,
                error,
                metadata: {
                    repository: repository.name,
                    branchName: resolvedBranchName,
                    baseBranch: resolvedBaseBranch,
                    files: files.map((f) => f.path),
                },
            });

            return false;
        }
    }

    // GitHub answers ref/branch reads on a commit-less repository with a 409
    // "Git Repository is empty" instead of a 404.
    private isEmptyRepositoryError(error: unknown): boolean {
        const { status, message } = (error ?? {}) as {
            status?: number;
            message?: string;
        };
        return (
            status === 409 &&
            typeof message === 'string' &&
            message.toLowerCase().includes('empty')
        );
    }

    // Ensures the base branch exists so the branch + PR flow has something to
    // target. A brand-new repository has no commits and therefore no
    // default-branch ref; in that case we create an initial commit so it can be
    // branched from. A no-op when the branch already exists.
    private async ensureBaseBranchExists(params: {
        octokit: Octokit;
        owner: string;
        repo: string;
        baseBranch: string;
    }): Promise<void> {
        const { octokit, owner, repo, baseBranch } = params;

        try {
            await octokit.rest.git.getRef({
                owner,
                repo,
                ref: `heads/${baseBranch}`,
            });
            return;
        } catch (error) {
            const status = (error as { status?: number })?.status;
            if (status !== 404 && !this.isEmptyRepositoryError(error)) {
                throw error;
            }
        }

        // The Contents API initializes a commit-less repository in a single
        // call — it creates the file, the initial commit, and the branch. The
        // low-level git data API (blobs/trees/commits) rejects an empty repo
        // with "Git Repository is empty".
        await octokit.rest.repos.createOrUpdateFileContents({
            owner,
            repo,
            path: EMPTY_REPO_SEED_PATH,
            message: EMPTY_REPO_SEED_COMMIT_MESSAGE,
            content: Buffer.from(EMPTY_REPO_SEED_CONTENT).toString('base64'),
            branch: baseBranch,
        });

        this.logger.log({
            message:
                'Seeded empty repository with an initial commit for centralized config',
            context: GithubService.name,
            metadata: { repo, baseBranch },
        });
    }

    private isBadObjectStateError(error: unknown): boolean {
        if (!error) {
            return false;
        }
        const message =
            (error as { message?: unknown })?.message ?? String(error);
        return typeof message === 'string'
            ? message.toLowerCase().includes('badobjectstate')
            : false;
    }

    private async fetchTreeBlobPaths(
        octokit: any,
        owner: string,
        repo: string,
        commitOrTreeSha: string,
    ): Promise<Set<string> | null> {
        try {
            // The commit SHA resolves to its tree via `getTree` — GitHub's API
            // accepts either a commit SHA or a tree SHA on this endpoint.
            const { data } = await octokit.rest.git.getTree({
                owner,
                repo,
                tree_sha: commitOrTreeSha,
                recursive: 'true',
            });

            // Truncated responses can't be trusted for filtering — a missing
            // path could still be present in a chunk we didn't see.
            if (data.truncated) {
                return null;
            }

            const paths = new Set<string>();
            for (const node of data.tree ?? []) {
                if (node.type === 'blob' && typeof node.path === 'string') {
                    paths.add(node.path);
                }
            }
            return paths;
        } catch {
            return null;
        }
    }

    private async checkRepositoryPermissions(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        org: string;
        authDetails: GithubAuthDetail;
    }) {
        try {
            const { organizationAndTeamData, org, authDetails } = params;

            const octokit = await this.instanceOctokit(
                organizationAndTeamData,
                authDetails,
            );

            // Usar cache do accountType se disponível
            let isOrgAccount = authDetails.accountType === 'organization';

            // Para integrações legadas, assumir organização (historicamente só orgs eram permitidas)
            if (!authDetails.accountType) {
                isOrgAccount = true;
                this.logger.log({
                    message:
                        'Legacy integration detected - assuming organization',
                    context: 'GitHubService',
                    metadata: { org },
                });
            }

            let repos;

            if (isOrgAccount) {
                repos = await octokit.paginate(octokit.rest.repos.listForOrg, {
                    org,
                });
            } else {
                // Para contas pessoais, verificar o tipo de autenticação
                if (
                    authDetails.authMode === AuthMode.OAUTH &&
                    'installationId' in authDetails
                ) {
                    // Para GitHub Apps, usar a API específica que lista repos acessíveis à instalação
                    repos = await octokit.paginate(
                        octokit.rest.apps.listReposAccessibleToInstallation,
                    );
                    // A API retorna objetos com estrutura diferente, extrair os repositórios
                    repos = repos.map((item) => item.repository || item);
                } else {
                    // Para PATs, usar a API tradicional
                    repos = await octokit.paginate(
                        octokit.rest.repos.listForAuthenticatedUser,
                        { type: 'all' },
                    );
                }
            }

            if (repos.length === 0) {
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
                context: GithubService.name,
                error: error,
                metadata: params,
            });
            return {
                success: false,
                status: CreateAuthIntegrationStatus.NO_REPOSITORIES,
            };
        }
    }

    // `User.suspendedAt` only exists on GitHub Enterprise schemas — on
    // github.com every batch fails with "Field 'suspendedAt' doesn't exist"
    // and we were re-issuing (and error-logging) the doomed query on every
    // member listing. Remember the schema verdict PER API BASE URL: the
    // schema is a property of the GitHub instance, and a process-wide flag
    // would let a github.com org disable the (real) suspension check for a
    // GHE org served by the same service instance.
    private suspendedAtUnsupportedByBaseUrl = new Map<string, boolean>();

    private graphqlBaseUrlOf(octokit: Octokit): string {
        return (
            (octokit as any)?.request?.endpoint?.DEFAULTS?.baseUrl ??
            'https://api.github.com'
        );
    }

    private async getSuspendedStatusBatch(
        octokit: Octokit,
        logins: string[],
        batchSize: number = 100,
    ): Promise<Map<string, boolean>> {
        if (logins.length === 0) return new Map();

        const statusMap = new Map<string, boolean>();

        const baseUrl = this.graphqlBaseUrlOf(octokit);
        if (this.suspendedAtUnsupportedByBaseUrl.get(baseUrl)) {
            logins.forEach((login) => statusMap.set(login, true));
            return statusMap;
        }

        let aliasCounter = 0;

        for (let i = 0; i < logins.length; i += batchSize) {
            const batch = logins.slice(i, i + batchSize);

            const aliasFields = batch.map((login) => {
                const alias = `u${aliasCounter++}`;
                const safeLogin = login
                    .replace(/\\/g, '\\\\')
                    .replace(/"/g, '\\"');
                return `${alias}: user(login: "${safeLogin}") { suspendedAt }`;
            });

            const query = `query { ${aliasFields.join('\n')} }`;

            try {
                const response = (await octokit.graphql(query)) as Record<
                    string,
                    { suspendedAt: string | null } | null
                >;

                batch.forEach((login, idx) => {
                    const alias = `u${aliasCounter - batch.length + idx}`;
                    const userData = response[alias];
                    statusMap.set(login, userData?.suspendedAt === null);
                });
            } catch (error) {
                const message =
                    error instanceof Error ? error.message : String(error);
                if (/'suspendedAt' doesn't exist/.test(message)) {
                    this.suspendedAtUnsupportedByBaseUrl.set(baseUrl, true);
                    this.logger.warn({
                        message:
                            'GraphQL schema has no User.suspendedAt (github.com) — treating all members as active and skipping future suspended-status batches for this API base URL',
                        context: GithubService.name,
                        metadata: { baseUrl },
                    });
                    logins.forEach((login) => statusMap.set(login, true));
                    return statusMap;
                }
                this.logger.error({
                    message: 'GraphQL batch query failed for suspended status',
                    context: GithubService.name,
                    error,
                    metadata: { batch: batch.join(', ') },
                });

                batch.forEach((login) => statusMap.set(login, true));
            }
        }

        return statusMap;
    }

    async getListMembers(
        params: any,
    ): Promise<{ name: string; id: string | number; type?: string }[]> {
        const members = await this.getAllMembersByOrg(
            params.organizationAndTeamData,
        );

        if (!members || members.length === 0) return [];

        const octokit = await this.instanceOctokit(
            params.organizationAndTeamData,
        );
        const logins = members.map((user) => user.login);
        const activeMap = await this.getSuspendedStatusBatch(octokit, logins);

        return members
            .filter((user) => activeMap.get(user.login) ?? true)
            .map((user) => ({
                name: user.login,
                id: user.id,
                type: user?.type === 'Bot' ? 'bot' : 'user',
            }));
    }

    /**
     * Fetches all commits from GitHub based on the provided parameters.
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
            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            const configuredRepositories = <Repositories[]>(
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                )
            );

            if (
                !githubAuthDetail ||
                !configuredRepositories ||
                configuredRepositories.length === 0
            ) {
                this.logger.warn({
                    message: 'GitHub auth details or repositories not found.',
                    context: GithubService.name,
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
                        message: `Repository ${repository.name} not found in the list of repositories.`,
                        context: GithubService.name,
                        metadata: params,
                    });

                    return [];
                }

                reposToProcess = [foundRepo];
            }

            const octokit = await this.instanceOctokit(organizationAndTeamData);
            const fallbackOwner = await this.getCorrectOwner(
                githubAuthDetail,
                octokit,
            );

            const promises = reposToProcess.map((repo) =>
                this.getCommitsByRepo({
                    octokit,
                    owner:
                        this.trustedOwnerOf(repo, githubAuthDetail) ||
                        fallbackOwner,
                    repo: repo.name,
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
                message: 'Error fetching commits from GitHub',
                context: GithubService.name,
                error,
                metadata: params,
            });

            return [];
        }
    }

    /**
     * Fetches all commits for a single Github repository based on the provided filters.
     * @param params - The parameters for fetching commits.
     * @returns A promise that resolves to an array of raw commit data.
     */
    private async getCommitsByRepo(params: {
        octokit: Octokit;
        owner: string;
        repo: string;
        filters?: {
            startDate?: Date;
            endDate?: Date;
            author?: string;
            branch?: string;
        };
    }): Promise<
        | RestEndpointMethodTypes['repos']['listCommits']['response']['data']
        | RestEndpointMethodTypes['repos']['getCommit']['response']['data'][]
    > {
        const { octokit, owner, repo, filters = {} } = params;
        const { startDate, endDate, author, branch } = filters;

        const commits = await octokit.paginate(octokit.rest.repos.listCommits, {
            owner,
            repo,
            author: author,
            sha: branch,
            since: startDate?.toISOString(),
            until: endDate?.toISOString(),
            per_page: 100,
        });

        return commits;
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

    /**
     * The owner a repository record names: its full name's owner, then its
     * organization. Undefined when the record carries none.
     */
    static recordedOwnerOf(
        repository:
            | {
                  fullName?: string;
                  full_name?: string;
                  organizationName?: string;
                  name?: string;
                  // A webhook payload spreads GitHub's repository, whose
                  // owner is the account object.
                  owner?: string | { login?: string };
              }
            | string
            | null
            | undefined,
    ): string | undefined {
        // `extractRepoData` builds `${organizationName}/${name}`, so a record
        // without an organization arrives as "undefined/<name>".
        const ownerFromFullName = (value?: string) => {
            if (typeof value !== 'string' || !value.includes('/')) {
                return undefined;
            }
            const owner = value.split('/')[0].trim();
            return owner && owner !== 'undefined' && owner !== 'null'
                ? owner
                : undefined;
        };

        if (typeof repository === 'string') {
            return ownerFromFullName(repository);
        }

        return (
            ownerFromFullName(repository?.fullName) ||
            ownerFromFullName(repository?.full_name) ||
            repository?.organizationName ||
            (typeof repository?.owner === 'string'
                ? repository.owner
                : repository?.owner?.login) ||
            ownerFromFullName(repository?.name)
        );
    }

    /**
     * The saved selection of a token integration, as owners: by repository
     * id, by repository name (only names a single owner holds) and the set
     * of owners. Read when the auth details are loaded and keyed by that
     * object, so a copy of it falls back to the recorded account.
     */
    private readonly connectedSelection = new WeakMap<
        object,
        ConnectedSelection
    >();

    /**
     * The same selection per organization and team, so a review step does
     * not re-read it on every GitHub call. Dropped when this instance saves
     * the selection; another instance sees a change after the TTL.
     */
    private readonly connectedSelectionByTeam = new Map<
        string,
        { selection: ConnectedSelection; expiresAt: number }
    >();
    private static readonly CONNECTED_SELECTION_TTL_MS = 60_000;

    private static teamKey(
        organizationAndTeamData: OrganizationAndTeamData,
    ): string {
        return `${GithubService.teamPrefix(organizationAndTeamData)}${organizationAndTeamData?.integrationId ?? ''}`;
    }

    private static teamPrefix(
        organizationAndTeamData: OrganizationAndTeamData,
    ): string {
        return `${organizationAndTeamData?.organizationId}:${organizationAndTeamData?.teamId}:`;
    }

    /** A saved selection drops every cached read of the workspace's connections. */
    private forgetConnectedSelections(
        organizationAndTeamData: OrganizationAndTeamData,
    ): void {
        const prefix = GithubService.teamPrefix(organizationAndTeamData);
        for (const key of this.connectedSelectionByTeam?.keys() ?? []) {
            if (key.startsWith(prefix)) {
                this.connectedSelectionByTeam.delete(key);
            }
        }
    }

    /**
     * The owner GitHub addresses a repository under, when one can be
     * trusted; undefined otherwise.
     *
     * A token integration records one account as `org` (for a fine-grained
     * token or a personal account, the user's login), while its repositories
     * can belong to an organization. Callers often pass only `{ id, name }`,
     * and a webhook payload can carry any owner, so the saved selection is
     * the source: the record with the repository's id, then the owner the
     * repository names when it is the recorded account or a connected owner,
     * then, for a repository that names no owner, the record with its name
     * when one owner holds it.
     * An App installation has no selection here and keeps its own account.
     */
    private trustedOwnerOf(
        repository: Parameters<typeof GithubService.recordedOwnerOf>[0],
        githubAuthDetail: { org?: string } | null | undefined,
    ): string | undefined {
        const org = githubAuthDetail?.org;
        const selection = githubAuthDetail
            ? this.connectedSelection?.get(githubAuthDetail)
            : undefined;
        const record =
            repository && typeof repository === 'object'
                ? (repository as { id?: unknown; name?: string })
                : undefined;

        if (selection && record?.id !== undefined && record?.id !== null) {
            const byId = selection.ownerById.get(String(record.id));
            if (byId) {
                return byId;
            }
        }

        const owner = GithubService.recordedOwnerOf(repository);
        if (owner && owner.toLowerCase() === org?.toLowerCase()) {
            return owner;
        }
        if (owner && selection?.owners.has(owner.toLowerCase())) {
            return owner;
        }

        // The name only stands in for an owner the repository does not name:
        // `OtherOrg/api` outside the selection must not become the selected
        // `Novaorg01/api`, a different repository.
        const name = typeof repository === 'string' ? repository : record?.name;
        const bareName = name?.split('/').pop()?.toLowerCase();
        if (selection && bareName && !owner) {
            const byName = selection.ownerByName.get(bareName);
            if (byName) {
                return byName;
            }
        }

        return undefined;
    }

    private ownerOf(
        repository: Parameters<typeof GithubService.recordedOwnerOf>[0],
        githubAuthDetail: { org?: string } | null | undefined,
    ): string {
        return (
            this.trustedOwnerOf(repository, githubAuthDetail) ||
            githubAuthDetail?.org
        );
    }

    /**
     * `ownerOf` for the calls that fell back to `getCorrectOwner`, which
     * reads the authenticated user for a personal account.
     */
    private async ownerFor(
        repository: Parameters<typeof GithubService.recordedOwnerOf>[0],
        githubAuthDetail: GithubAuthDetail,
        octokit: any,
    ): Promise<string> {
        return (
            this.trustedOwnerOf(repository, githubAuthDetail) ||
            (await this.getCorrectOwner(githubAuthDetail, octokit))
        );
    }

    /**
     * Retrieves the authentication details for a specific GitHub Oauth organization.
     *
     * @param {string} organizationId - The ID of the GitHub organization.
     * @return {Promise<GithubAuthDetail>} - The authentication details for the GitHub organization.
     */
    async getGithubAuthDetails(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<GithubAuthDetail> {
        const githubAuthDetail =
            await this.integrationService.getPlatformAuthDetails<GithubAuthDetail>(
                organizationAndTeamData,
                PlatformType.GITHUB,
            );

        const authMode = githubAuthDetail?.authMode || AuthMode.OAUTH;

        if (authMode !== AuthMode.OAUTH) {
            const authDetail = { ...githubAuthDetail, authMode };

            // An App installation only reaches its own account's repositories,
            // so only a token can need another owner.
            if (authMode === AuthMode.TOKEN) {
                this.connectedSelection?.set(
                    authDetail,
                    await this.readConnectedSelection(organizationAndTeamData),
                );
            }

            return authDetail;
        }

        // An App installation lives where the App does: its installation
        // tokens are issued and validated against API_GITHUB_APP_HOST (unset =
        // github.com). One linked on another server is refused rather than
        // served from this one: its id could mint a token for an unrelated
        // installation here. Reconnecting links it on the App's server.
        const linkedElsewhere =
            githubAuthDetail?.installationId &&
            this.appInstallationLinkedElsewhere(githubAuthDetail);

        if (linkedElsewhere) {
            this.logger.warn({
                message:
                    'GitHub App installation was linked on another server than API_GITHUB_APP_HOST; refusing it until it is reconnected',
                context: GithubService.name,
                metadata: {
                    organizationId: organizationAndTeamData?.organizationId,
                    installationId: githubAuthDetail.installationId,
                    ...linkedElsewhere,
                },
            });
            throw new InstallationUnavailableError(
                `This GitHub connection was made on ${linkedElsewhere.linkedOn}, but this Kodus deployment's GitHub App is on ${linkedElsewhere.appHost}. Reconnect GitHub.`,
            );
        }

        // The App host, not the stored one: github.com must stay unset so its
        // API is api.github.com, not github.com/api/v3.
        const appHost = this.getGithubAppHost();
        const { host: _storedHost, ...rest } = githubAuthDetail ?? {};

        return {
            ...rest,
            authMode,
            ...(appHost && { host: appHost }),
        } as GithubAuthDetail;
    }

    /**
     * A failed read throws: an unreadable selection is not an empty one, and
     * resolving it as empty would quietly send every call to the recorded
     * account.
     */
    private async readConnectedSelection(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<ConnectedSelection> {
        const key = GithubService.teamKey(organizationAndTeamData);
        const cached = this.connectedSelectionByTeam?.get(key);
        if (cached && cached.expiresAt > Date.now()) {
            return cached.selection;
        }

        const repositories =
            await this.findOneByOrganizationAndTeamDataAndConfigKey(
                organizationAndTeamData,
                IntegrationConfigKey.REPOSITORIES,
            );

        const selection: ConnectedSelection = {
            ownerById: new Map(),
            ownerByName: new Map(),
            owners: new Set(),
        };
        const ambiguousNames = new Set<string>();
        for (const repository of Array.isArray(repositories)
            ? repositories
            : []) {
            const owner = GithubService.recordedOwnerOf(repository);
            if (!owner) {
                continue;
            }
            selection.owners.add(owner.toLowerCase());
            if (repository?.id !== undefined && repository?.id !== null) {
                selection.ownerById.set(String(repository.id), owner);
            }
            const name = String(repository?.name ?? '')
                .split('/')
                .pop()
                ?.toLowerCase();
            if (!name || ambiguousNames.has(name)) {
                continue;
            }
            const held = selection.ownerByName.get(name);
            if (held && held.toLowerCase() !== owner.toLowerCase()) {
                selection.ownerByName.delete(name);
                ambiguousNames.add(name);
            } else {
                selection.ownerByName.set(name, owner);
            }
        }

        this.connectedSelectionByTeam?.set(key, {
            selection,
            expiresAt: Date.now() + GithubService.CONNECTED_SELECTION_TTL_MS,
        });
        return selection;
    }

    /**
     * Retrieves pull requests from GitHub based on the provided parameters.
     * @param params - The parameters for fetching pull requests, including organization and team data, repository filters, and pull request filters.
     * @param params.organizationAndTeamData - The organization and team data containing organizationId and teamId.
     * @param params.repository - Optional repository filter to fetch pull requests from a specific repository.
     * @param params.filters - Optional filters for pull requests, including startDate, endDate, state, author, branch, number, id, title, repository, and url.
     * @param params.filters.startDate - The start date for filtering pull requests.
     * @param params.filters.endDate - The end date for filtering pull requests.
     * @param params.filters.state - The state of the pull requests to filter (e.g., 'open', 'closed', 'all').
     * @param params.filters.author - The author of the pull requests to filter.
     * @param params.filters.branch - The branch from which to fetch pull requests.
     * @param params.filters.number - The pull request number to retrieve.
     * @param params.filters.id - The pull request id to filter by.
     * @param params.filters.title - The pull request title to filter by (contains match).
     * @param params.filters.repository - The repository name to filter by (contains match).
     * @param params.filters.url - The pull request URL to filter by (contains match).
     * @returns A promise that resolves to an array of PullRequest objects.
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
            number?: number;
            id?: number;
            title?: string;
            repository?: string;
            url?: string;
        };
    }): Promise<PullRequest[]> {
        const { organizationAndTeamData, repository, filters = {} } = params;

        try {
            if (!organizationAndTeamData.organizationId) {
                this.logger.warn({
                    message:
                        'Organization ID is required to fetch pull requests.',
                    context: GithubService.name,
                    metadata: params,
                });

                return [];
            }

            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );
            const allRepositories = <Repositories[]>(
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                )
            );

            if (
                !githubAuthDetail ||
                !allRepositories ||
                allRepositories.length === 0
            ) {
                this.logger.warn({
                    message: 'GitHub auth details or repositories not found.',
                    context: GithubService.name,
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
                        context: GithubService.name,
                        metadata: params,
                    });

                    return [];
                }

                reposToProcess = [foundRepo];
            } else if (filters.repository) {
                reposToProcess = allRepositories.filter((r) =>
                    r.name
                        .toLowerCase()
                        .includes(filters.repository!.toLowerCase()),
                );

                if (reposToProcess.length === 0) {
                    this.logger.warn({
                        message: `No repositories found matching filter: ${filters.repository}`,
                        context: GithubService.name,
                        metadata: params,
                    });

                    return [];
                }
            }

            const octokit = await this.instanceOctokit(organizationAndTeamData);
            const fallbackOwner = await this.getCorrectOwner(
                githubAuthDetail,
                octokit,
            );
            const ownerOfRepo = (repo: Repositories) =>
                this.trustedOwnerOf(repo, githubAuthDetail) || fallbackOwner;

            // If URL filter is provided, try to extract PR info from URL for optimization
            if (filters.url) {
                const urlInfo = this.parseGithubUrl(filters.url);
                if (urlInfo?.owner && urlInfo?.repo && urlInfo?.prNumber) {
                    // Direct fetch if URL contains complete PR info
                    const specificRepo = reposToProcess.find(
                        (r) =>
                            r.name === urlInfo.repo ||
                            r.name === `${urlInfo.owner}/${urlInfo.repo}`,
                    );

                    if (specificRepo) {
                        const directResult = await this.getPullRequestsByRepo({
                            octokit,
                            owner: ownerOfRepo(specificRepo),
                            repo: specificRepo.name,
                            filters: { ...filters, number: urlInfo.prNumber },
                        });

                        const rawPullRequests = directResult.flat();
                        return rawPullRequests.map((rawPr) =>
                            this.transformPullRequest(
                                rawPr,
                                organizationAndTeamData,
                            ),
                        );
                    }
                }
            }

            const promises = reposToProcess.map((r) =>
                this.getPullRequestsByRepo({
                    octokit,
                    owner: ownerOfRepo(r),
                    repo: r.name,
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
                message: 'Error fetching pull requests from GitHub',
                context: GithubService.name,
                error,
                metadata: params,
            });

            return [];
        }
    }

    /**
     * Retrieves pull requests from a specific GitHub repository based on the provided parameters.
     * @param params - The parameters for fetching pull requests, including the Octokit instance, owner, repository name, and optional filters.
     * @returns A promise that resolves to an array of pull request data.
     */
    private async getPullRequestsByRepo(params: {
        octokit: Octokit;
        owner: string;
        repo: string;
        filters?: {
            startDate?: Date;
            endDate?: Date;
            state?: PullRequestState;
            author?: string;
            branch?: string;
            number?: number;
            id?: number;
            title?: string;
            url?: string;
        };
    }): Promise<
        | RestEndpointMethodTypes['pulls']['list']['response']['data']
        | RestEndpointMethodTypes['pulls']['get']['response']['data'][]
    > {
        const { octokit, owner, repo, filters = {} } = params;
        const {
            startDate,
            endDate,
            state,
            author,
            branch,
            number,
            id,
            title,
            url,
        } = filters;

        // If PR number is provided, fetch it directly for this repo
        if (number) {
            try {
                const { data: pr } = await octokit.rest.pulls.get({
                    owner,
                    repo,
                    pull_number: number,
                });

                let isValid = true;

                if (author) {
                    isValid =
                        isValid &&
                        pr.user?.login.toLowerCase() === author.toLowerCase();
                }

                if (typeof id === 'number') {
                    isValid = isValid && pr.id === id;
                }

                if (title) {
                    isValid =
                        isValid &&
                        pr.title.toLowerCase().includes(title.toLowerCase());
                }

                if (url) {
                    isValid =
                        isValid &&
                        pr.html_url.toLowerCase().includes(url.toLowerCase());
                }

                return isValid ? [pr] : [];
            } catch (error) {
                const status = (error as { status?: number })?.status;
                if (status === 404) return [];
                return [];
            }
        }

        // Use GitHub Search API for text-based filters (more efficient)
        if (title || url) {
            return this.searchPullRequestsByTitle({
                octokit,
                owner,
                repo,
                filters,
            });
        }

        // Use native API filters when possible
        const pullRequests = await octokit.paginate(octokit.rest.pulls.list, {
            owner,
            repo,
            state: state
                ? this._prStateMapReverse.get(state)
                : this._prStateMapReverse.get(PullRequestState.ALL),
            base: branch,
            sort: 'created',
            direction: 'desc',
            since: startDate?.toISOString(),
            until: endDate?.toISOString(),
            per_page: 100,
        });

        return pullRequests.filter((pr) => {
            let isValid = true;

            if (author) {
                isValid =
                    isValid &&
                    pr.user?.login.toLowerCase() === author.toLowerCase();
            }

            if (typeof id === 'number') {
                isValid = isValid && pr.id === id;
            }

            if (url) {
                isValid =
                    isValid &&
                    pr.html_url.toLowerCase().includes(url.toLowerCase());
            }

            return isValid;
        });
    }

    private async searchPullRequestsByTitle(params: {
        octokit: Octokit;
        owner: string;
        repo: string;
        filters: {
            startDate?: Date;
            endDate?: Date;
            state?: PullRequestState;
            author?: string;
            branch?: string;
            title?: string;
            id?: number;
            url?: string;
        };
    }): Promise<RestEndpointMethodTypes['pulls']['list']['response']['data']> {
        const { octokit, owner, repo, filters } = params;
        const { startDate, endDate, state, author, branch, title, id, url } =
            filters;

        let query = `is:pr repo:${owner}/${repo}`;

        if (title) {
            query += ` ${title} in:title`;
        }

        if (state && state !== PullRequestState.ALL) {
            const githubState = this._prStateMapReverse.get(state);
            if (githubState && githubState !== 'all') {
                query += ` is:${githubState}`;
            }
        }

        if (author) {
            query += ` author:${author}`;
        }

        if (branch) {
            query += ` base:${branch}`;
        }

        if (startDate) {
            query += ` created:>=${startDate.toISOString().split('T')[0]}`;
        }

        if (endDate) {
            query += ` created:<=${endDate.toISOString().split('T')[0]}`;
        }

        try {
            const searchResults = await octokit.paginate(
                octokit.rest.search.issuesAndPullRequests,
                {
                    q: query,
                    sort: 'created',
                    order: 'desc',
                    per_page: 100,
                },
            );

            const pullRequests = searchResults.filter(
                (item) => item.pull_request,
            );

            const filteredBySearch = pullRequests.filter((pr) => {
                let isValid = true;

                if (typeof id === 'number') {
                    isValid = isValid && pr.id === id;
                }

                return isValid;
            });

            const prNumbers = filteredBySearch.map((pr) => pr.number);

            const detailedPRs = await Promise.all(
                prNumbers.map(async (prNumber) => {
                    try {
                        const { data } = await octokit.rest.pulls.get({
                            owner,
                            repo,
                            pull_number: prNumber,
                        });
                        return data;
                    } catch {
                        return null;
                    }
                }),
            );

            return detailedPRs.filter(
                (pr) => pr !== null,
            ) as unknown as RestEndpointMethodTypes['pulls']['list']['response']['data'];
        } catch (error) {
            this.logger.warn({
                message: 'GitHub Search API failed, falling back to list API',
                context: GithubService.name,
                error,
                metadata: { query, repo: `${owner}/${repo}` },
            });

            const pullRequests = await octokit.paginate(
                octokit.rest.pulls.list,
                {
                    owner,
                    repo,
                    state: state
                        ? this._prStateMapReverse.get(state)
                        : this._prStateMapReverse.get(PullRequestState.ALL),
                    base: branch,
                    sort: 'created',
                    direction: 'desc',
                    since: startDate?.toISOString(),
                    until: endDate?.toISOString(),
                    per_page: 100,
                },
            );

            return pullRequests.filter((pr) => {
                let isValid = true;

                if (author) {
                    isValid =
                        isValid &&
                        pr.user?.login.toLowerCase() === author.toLowerCase();
                }

                if (typeof id === 'number') {
                    isValid = isValid && pr.id === id;
                }

                if (title) {
                    isValid =
                        isValid &&
                        pr.title.toLowerCase().includes(title.toLowerCase());
                }

                if (url) {
                    isValid =
                        isValid &&
                        pr.html_url.toLowerCase().includes(url.toLowerCase());
                }

                return isValid;
            });
        }
    }

    private parseGithubUrl(
        url: string,
    ): { owner: string; repo: string; prNumber: number } | null {
        try {
            // Parse GitHub PR URLs like:
            // https://github.com/owner/repo/pull/123
            // https://github.com/owner/repo/pulls/123
            const urlObj = new URL(url);
            const pathParts = urlObj.pathname.split('/').filter((part) => part);

            if (
                pathParts.length >= 4 &&
                (pathParts[2] === 'pull' || pathParts[2] === 'pulls')
            ) {
                const owner = pathParts[0];
                const repo = pathParts[1];
                const prNumber = parseInt(pathParts[3], 10);

                if (!isNaN(prNumber)) {
                    return { owner, repo, prNumber };
                }
            }
        } catch {
            // Invalid URL, ignore
        }

        return null;
    }

    async getPullRequestAuthors(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        requireLoaded?: boolean;
    }): Promise<PullRequestAuthor[]> {
        let failedRepositories = 0;
        const authorsData = new Map<string, PullRequestAuthor>();

        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                params.organizationAndTeamData,
            );
            const allRepositories =
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    params?.organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                );

            if (!githubAuthDetail || !allRepositories) {
                return [];
            }

            const octokit = await this.instanceOctokit(
                params?.organizationAndTeamData,
            );
            const since = new Date();
            since.setDate(since.getDate() - PULL_REQUEST_AUTHORS_WINDOW_DAYS);
            const sinceTime = since.getTime();

            const limit = pLimit(PULL_REQUEST_AUTHORS_REPO_CONCURRENCY);

            const repoPromises = allRepositories.map((repo) =>
                limit(async () => {
                    try {
                        // "List pull requests" has no `since` filter, so
                        // the window is walked page by page: newest first,
                        // stopping at the first PR created before it. One
                        // page of 100 left out anyone, a bot included,
                        // whose last PR was not among the newest 100.
                        // Authors are taken page by page, so a later page
                        // that fails keeps the ones already read.
                        await octokit.paginate(
                            octokit.rest.pulls.list,
                            {
                                owner: this.ownerOf(repo, githubAuthDetail),
                                repo: repo.name,
                                state: 'all',
                                per_page: 100,
                                sort: 'created',
                                direction: 'desc',
                            },
                            (response, done) => {
                                for (const pr of response.data) {
                                    if (
                                        new Date(pr.created_at).getTime() <
                                        sinceTime
                                    ) {
                                        done();
                                        break;
                                    }
                                    const userId = pr.user?.id?.toString();
                                    if (userId && !authorsData.has(userId)) {
                                        authorsData.set(userId, {
                                            id: userId,
                                            name: pr.user.login,
                                            type:
                                                pr.user.type === 'Bot'
                                                    ? 'bot'
                                                    : 'user',
                                        });
                                    }
                                }
                                return [];
                            },
                        );
                    } catch (error) {
                        // A 404 means the credential cannot see the
                        // repository (deleted, dropped from the install,
                        // made private), so no review runs there and none
                        // of its authors needs a seat for it. The selection
                        // never drops a repository, so failing on it would
                        // stop the seat prune for good.
                        const hidden = error?.status === 404;
                        if (!hidden) {
                            failedRepositories += 1;
                        }
                        this.logger[hidden ? 'warn' : 'error']({
                            message: hidden
                                ? 'Repository not visible to the credential; listed with no pull request authors'
                                : 'Could not list the pull request authors of a repository',
                            context: GithubService.name,
                            error: error,
                            metadata: {
                                organizationAndTeamData:
                                    params?.organizationAndTeamData,
                                repository: repo.name,
                                status: error?.status,
                            },
                        });
                    }
                }),
            );

            await Promise.all(repoPromises);
        } catch (err) {
            this.logger.error({
                message: 'Error in getPullRequestAuthors',
                context: GithubService.name,
                error: err,
                metadata: {
                    organizationAndTeamData: params?.organizationAndTeamData,
                },
            });
            if (params.requireLoaded) {
                throw err;
            }
            return [];
        }

        // The seat prune revokes whoever is missing, so a repository whose
        // list could not be read (a rate limit on page N, an outage) must
        // fail the call instead of passing for "nobody opened a PR there".
        if (params.requireLoaded && failedRepositories > 0) {
            throw new Error(
                `Could not list pull request authors for ${failedRepositories} of the configured GitHub repositories`,
            );
        }

        return Array.from(authorsData.values()).sort((a, b) =>
            a.name.localeCompare(b.name),
        );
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

    async addIntegrationWithoutToken(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<IntegrationEntity> {
        const authUuid = uuidv4();

        const authIntegration = await this.authIntegrationService.create({
            uuid: authUuid,
            status: true,
            authDetails: {},
            organization: {
                uuid: organizationAndTeamData.organizationId,
            },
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
            platform: PlatformType.GITHUB,
            integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
            status: true,
            organization: { uuid: organizationAndTeamData.organizationId },
            team: { uuid: organizationAndTeamData.teamId },
            authIntegration: { uuid: authIntegrationId },
        });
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
            const githubAuthDetail = await this.getGithubAuthDetails(
                params.organizationAndTeamData,
            );

            if (!githubAuthDetail) {
                return [];
            }

            const octokit = await this.instanceOctokit(
                params.organizationAndTeamData,
            );

            // Usar cache do accountType se disponível
            let isOrgAccount = githubAuthDetail.accountType === 'organization';

            // Para integrações legadas, assumir organização (historicamente só orgs eram permitidas)
            if (!githubAuthDetail.accountType) {
                isOrgAccount = true;
                this.logger.log({
                    message:
                        'Legacy integration detected - assuming organization',
                    context: 'GitHubService',
                    metadata: { org: githubAuthDetail?.org },
                });
            }

            let repos;

            if (isOrgAccount) {
                repos = await octokit.paginate(octokit.rest.repos.listForOrg, {
                    org: githubAuthDetail?.org,
                });
            } else {
                // Para contas pessoais, verificar o tipo de autenticação
                if (
                    githubAuthDetail.authMode === AuthMode.OAUTH &&
                    'installationId' in githubAuthDetail
                ) {
                    // Para GitHub Apps, usar a API específica que lista repos acessíveis à instalação
                    repos = await octokit.paginate(
                        octokit.rest.apps.listReposAccessibleToInstallation,
                    );
                    // A API retorna objetos com estrutura diferente, extrair os repositórios
                    repos = repos.map((item) => item.repository || item);
                } else {
                    // Para PATs, usar a API tradicional
                    repos = await octokit.paginate(
                        octokit.rest.repos.listForAuthenticatedUser,
                        { type: 'all' },
                    );
                }
            }

            const integration = await this.integrationService.findOne({
                organization: {
                    uuid: params.organizationAndTeamData.organizationId,
                },
                team: { uuid: params.organizationAndTeamData.teamId },
                ...connectionScope(params.organizationAndTeamData),
                platform: PlatformType.GITHUB,
                status: true,
            });

            const integrationConfig =
                await this.integrationConfigService.findOne({
                    integration: { uuid: integration?.uuid },
                    configKey: IntegrationConfigKey.REPOSITORIES,
                    team: { uuid: params.organizationAndTeamData.teamId },
                });

            return repos.map((repo) => ({
                id: repo.id.toString(),
                name: repo.name,
                full_name: repo.full_name,
                http_url: repo.html_url,
                avatar_url: repo.owner.avatar_url,
                organizationName: repo.owner.login,
                default_branch: repo?.default_branch,
                language: repo?.language,
                visibility: repo.private ? 'private' : 'public',
                selected: integrationConfig?.configValue?.some(
                    (repository: { name: string }) =>
                        repository?.name === repo?.name,
                ),
                lastActivityAt: (repo as any)?.pushed_at || repo.updated_at,
                archived: Boolean(repo?.archived),
                fork: Boolean(repo?.fork),
                mirror: Boolean(repo?.mirror_url),
            }));
        } catch (err) {
            throw new BadRequestException(err);
        }
    }

    async findOneByOrganizationId(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<any> {
        try {
            const integration = await this.integrationService.findOne({
                organization: { uuid: organizationAndTeamData.organizationId },
                team: { uuid: organizationAndTeamData.teamId },
                ...connectionScope(organizationAndTeamData),
                platform: PlatformType.GITHUB,
                status: true,
            });

            if (!integration) {
                return;
            }

            const integrationConfig =
                await this.integrationConfigService.findOne({
                    integration: { uuid: integration?.uuid },
                    team: { uuid: organizationAndTeamData.teamId },
                    configKey: IntegrationConfigKey.INSTALLATION_GITHUB,
                });

            return integrationConfig?.configValue;
        } catch (err) {
            throw new BadRequestException(err);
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
                platform: PlatformType.GITHUB,
            });

            if (!integration) {
                return;
            }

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

    async findOneByOrganizationName(organizationName: string): Promise<any> {
        try {
            const integrationConfig =
                await this.integrationConfigService.findByOrganizationName(
                    organizationName?.toLocaleLowerCase()?.trim(),
                );

            const integration = await this.integrationService.findById(
                integrationConfig?.integration?.uuid,
            );

            return {
                ...integrationConfig?.configValue,
                organizationId: integration?.organization?.uuid,
            };
        } catch (err) {
            throw new BadRequestException(err);
        }
    }

    async findOneByInstallId(installId: string): Promise<any> {
        try {
            const integrationConfig =
                await this.integrationConfigService.findByInstallId(installId);

            return integrationConfig?.configValue ?? {};
        } catch (err) {
            throw new BadRequestException(err);
        }
    }

    async verifyConnection(
        params: any,
    ): Promise<CodeManagementConnectionStatus> {
        try {
            if (!params.organizationAndTeamData.organizationId) {
                return {
                    platformName: PlatformType.GITHUB,
                    isSetupComplete: false,
                    hasConnection: false,
                    config: {},
                };
            }

            const [githubRepositories, githubInstallation, githubOrg] =
                await Promise.all([
                    this.findOneByOrganizationAndTeamDataAndConfigKey(
                        params.organizationAndTeamData,
                        IntegrationConfigKey.REPOSITORIES,
                    ),
                    this.findOneByOrganizationAndTeamDataAndConfigKey(
                        params.organizationAndTeamData,
                        IntegrationConfigKey.INSTALLATION_GITHUB,
                    ),
                    this.integrationService.findOne({
                        organization: {
                            uuid: params.organizationAndTeamData.organizationId,
                        },
                        team: { uuid: params.organizationAndTeamData.teamId },
                        ...connectionScope(params.organizationAndTeamData),
                        status: true,
                        platform: PlatformType.GITHUB,
                    }),
                ]);

            const authMode =
                githubOrg?.authIntegration?.authDetails?.authMode ||
                AuthMode.OAUTH;

            const hasRepositories = githubRepositories?.length > 0;

            const isSetupComplete =
                hasRepositories &&
                ((authMode === AuthMode.OAUTH &&
                    !!githubOrg?.authIntegration?.authDetails?.org &&
                    !!githubOrg?.authIntegration?.authDetails
                        ?.installationId) ||
                    (authMode === AuthMode.TOKEN &&
                        !!githubOrg?.authIntegration?.authDetails?.authToken));

            return {
                platformName: PlatformType.GITHUB,
                isSetupComplete,
                hasConnection: !!githubOrg,
                config: {
                    hasRepositories: hasRepositories,
                    status: githubInstallation?.installationStatus,
                    // The settings card offers a credential update only on a
                    // token connection: the App has no credential to update.
                    authMode,
                },
                category: IntegrationCategory.CODE_MANAGEMENT,
            };
        } catch (err) {
            throw new BadRequestException(err);
        }
    }

    async updateInstallationItems(
        body: {
            installId?: string;
            installationStatus?: InstallationStatus;
            organizationName?: string;
        },
        organizationAndTeamData: OrganizationAndTeamData,
    ) {
        try {
            await this.createOrUpdateIntegrationConfig({
                configKey: IntegrationConfigKey.INSTALLATION_GITHUB,
                configValue: body,
                organizationAndTeamData,
            });
        } catch (err) {
            throw new BadRequestException(err);
        }
    }

    async getAuthenticationOAuthToken(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<string> {
        const { organizationAndTeamData } = params;

        const githubAuthDetail: any = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );

        if (!githubAuthDetail) {
            throw new BadRequestException('Installation not found');
        }

        const installationAuthentication =
            await this.getInstallationAuthentication(
                githubAuthDetail.installationId,
            );

        return installationAuthentication.token;
    }

    /**
     * Download token of the Kody Runtime cell (ADR-002, ADR-052): an
     * installation token for this one repository with contents:read only.
     * GitHub fixes an installation token's lifetime at 1 h, the shortest
     * there is. Minted outside the installation-token cache on purpose: that
     * cache holds the whole-installation token, which must never reach the
     * cell, and this narrow token must never be served from it.
     *
     * GitHub App installations only: a PAT cannot be narrowed to one
     * repository and never leaves the product, so token auth answers
     * `personal_token` (the Runtime then gets a source ticket and the product
     * streams the tarball, see streamRepositoryTarball). An answer wider than
     * asked is revoked and refused. The token is never logged.
     */
    async issueRepositoryDownloadToken(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
    }): Promise<RepositoryDownloadToken> {
        const { organizationAndTeamData } = params;
        const repositoryId = numericRepositoryId(params.repositoryId);
        if (repositoryId === null) {
            throw new RepositoryDownloadTokenError(
                'invalid_repository_id',
                'A repository download token needs the numeric GitHub repository id',
            );
        }

        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );
        if (githubAuthDetail?.authMode !== AuthMode.OAUTH) {
            // Dev stacks only (refused in production): the raw PAT, for a cell run with -dev.
            if (
                devPatDownloadAllowed(process.env) &&
                githubAuthDetail?.authToken
            ) {
                this.logger.warn({
                    message:
                        'Runtime download token is the organization PAT (dev stack, not scoped to a single repository)',
                    context: GithubService.name,
                    metadata: {
                        organizationId: organizationAndTeamData.organizationId,
                        repositoryId,
                    },
                });
                return {
                    token: decrypt(githubAuthDetail.authToken),
                    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                };
            }
            // A PAT never leaves the product: the caller downloads the source through streamRepositoryTarball.
            if (
                githubAuthDetail?.authMode === AuthMode.TOKEN &&
                githubAuthDetail.authToken
            ) {
                throw new RepositoryDownloadTokenError(
                    'personal_token',
                    'The organization connects with a personal access token, which is not handed out',
                );
            }
            throw new RepositoryDownloadTokenError(
                'unsupported_auth',
                'A repository download token needs a GitHub App installation or a GitHub personal access token',
            );
        }
        const installationId = Number(githubAuthDetail.installationId);
        if (!Number.isSafeInteger(installationId) || installationId <= 0) {
            throw new RepositoryDownloadTokenError(
                'no_installation',
                'No GitHub App installation for this organization',
            );
        }

        const appOctokit = this.createOctokitInstance();
        const response = await appOctokit
            .request(
                'POST /app/installations/{installation_id}/access_tokens',
                {
                    installation_id: installationId,
                    repository_ids: [repositoryId],
                    permissions: { ...DOWNLOAD_TOKEN_PERMISSIONS },
                },
            )
            .catch((error: unknown) => {
                // GitHub refused this installation (removed, suspended, or not
                // granted what is asked): no retry changes it, an admin does.
                // Anything else (5xx, network, a rate limit, the App's own
                // credentials) stays the error it is, and is retried.
                if (isInstallationRefusal(error)) {
                    throw new RepositoryDownloadTokenError(
                        'no_installation',
                        'GitHub refused the App installation of this organization (removed, suspended or without contents:read)',
                    );
                }
                throw error;
            });

        const problem = downloadTokenProblem(response?.data, repositoryId);
        if (problem) {
            const token = (response?.data as { token?: unknown })?.token;
            if (typeof token === 'string' && token) {
                await this.revokeInstallationToken(token);
            }
            this.logger.error({
                message:
                    'GitHub answered the repository download token wider than asked; refused',
                context: GithubService.name,
                metadata: {
                    organizationId: organizationAndTeamData.organizationId,
                    repositoryId,
                    problem,
                },
            });
            throw new RepositoryDownloadTokenError(
                'unexpected_scope',
                `Refused the repository download token: ${problem}`,
            );
        }

        return {
            token: response.data.token,
            expiresAt: response.data.expires_at,
        };
    }

    /**
     * A Runtime download token for a git submodule's repository, named by its
     * `owner/name` (it need not be connected to the team): a contents:read
     * installation token for that one repository, from the same installation
     * as the organization's. GitHub refuses a repository the installation
     * does not reach (another owner, or not granted), which is answered as
     * `no_installation` naming it. On a dev stack with the PAT download
     * allowed, the PAT, as for the environment's own repository.
     */
    async issueSubmoduleDownloadToken(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        fullName: string;
    }): Promise<RepositoryDownloadToken> {
        const { organizationAndTeamData, fullName } = params;
        const [owner, name, ...rest] = fullName.split('/');
        if (!owner || !name || rest.length) {
            throw new RepositoryDownloadTokenError(
                'invalid_repository_id',
                `A submodule download token needs owner/name, not ${JSON.stringify(fullName)}`,
            );
        }
        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );
        if (githubAuthDetail?.authMode !== AuthMode.OAUTH) {
            if (
                devPatDownloadAllowed(process.env) &&
                githubAuthDetail?.authToken
            ) {
                return {
                    token: decrypt(githubAuthDetail.authToken),
                    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                };
            }
            if (
                githubAuthDetail?.authMode === AuthMode.TOKEN &&
                githubAuthDetail.authToken
            ) {
                throw new RepositoryDownloadTokenError(
                    'personal_token',
                    'The organization connects with a personal access token; a submodule needs the Kodus GitHub App',
                );
            }
            throw new RepositoryDownloadTokenError(
                'unsupported_auth',
                'A submodule download token needs a GitHub App installation',
            );
        }
        const installationId = Number(githubAuthDetail.installationId);
        if (!Number.isSafeInteger(installationId) || installationId <= 0) {
            throw new RepositoryDownloadTokenError(
                'no_installation',
                'No GitHub App installation for this organization',
            );
        }
        const appOctokit = this.createOctokitInstance();
        const response = await appOctokit
            .request(
                'POST /app/installations/{installation_id}/access_tokens',
                {
                    installation_id: installationId,
                    repositories: [name],
                    permissions: { ...DOWNLOAD_TOKEN_PERMISSIONS },
                },
            )
            .catch((error: unknown) => {
                // 422: a repository the installation does not reach (another
                // owner, or not granted); 403/404: the installation refused.
                if (
                    providerErrorStatus(error) === 422 ||
                    isInstallationRefusal(error)
                ) {
                    throw new RepositoryDownloadTokenError(
                        'no_installation',
                        `The Kodus GitHub App cannot reach ${fullName}: add it to the App's installation`,
                    );
                }
                throw error;
            });
        const problem = downloadTokenProblem(response?.data, { fullName });
        if (problem) {
            const token = (response?.data as { token?: unknown })?.token;
            if (typeof token === 'string' && token) {
                await this.revokeInstallationToken(token);
            }
            // Another owner's repository of the same name is "another repository".
            throw new RepositoryDownloadTokenError(
                problem === 'the token covers another repository'
                    ? 'no_installation'
                    : 'unexpected_scope',
                problem === 'the token covers another repository'
                    ? `The Kodus GitHub App cannot reach ${fullName}: add it to the App's installation`
                    : `Refused the submodule download token: ${problem}`,
            );
        }
        return {
            token: response.data.token,
            expiresAt: response.data.expires_at,
        };
    }

    /**
     * The tarball of one commit of one repository, for the Kody Runtime source
     * ticket: GitHub's own archive, with its single top-level
     * `owner-repo-sha/` directory, fetched by repository id
     * (`/repositories/{id}/tarball/{sha}`), so a renamed or transferred
     * repository is still the one the ticket names. The credential stays here:
     * the org's PAT (token auth), sent only to the connection's own API (a
     * GHES host through the guarded fetch, never api.github.com), or a one-repo
     * contents:read installation token, revoked once GitHub answered. A status
     * other than 200 comes back without a body. Neither the credential nor
     * GitHub's answer text is logged or returned.
     */
    async streamRepositoryTarball(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
        sha: string;
        signal?: AbortSignal;
    }): Promise<
        | {
              status: 200;
              body: ReadableStream<Uint8Array>;
              contentLength?: number;
              /** The API host the tarball came from (repositorySourceApiHost). */
              apiHost: string;
          }
        | { status: number; body?: undefined }
    > {
        const { organizationAndTeamData, sha } = params;
        const repositoryId = numericRepositoryId(params.repositoryId);
        if (repositoryId === null || !COMMIT_SHA_PATTERN.test(sha)) {
            throw new RepositoryDownloadTokenError(
                'invalid_repository_id',
                'A source tarball needs the numeric GitHub repository id and a full commit SHA',
            );
        }
        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );
        const { apiBase, apiHost, ghes } = this.sourceApiOf(githubAuthDetail);
        let credential: string;
        // A GHES PAT goes to its own server only, dialed through the guard
        // every org-typed Git server goes through (gateway-address-guard.ts).
        const send: typeof fetch = ghes
            ? integrationGuardedFetch(undefined, 'Git server')
            : fetch;
        let minted = false;
        if (
            githubAuthDetail?.authMode === AuthMode.TOKEN &&
            githubAuthDetail.authToken
        ) {
            credential = decrypt(githubAuthDetail.authToken);
        } else if (githubAuthDetail?.authMode === AuthMode.OAUTH) {
            // The App's server is API_GITHUB_APP_HOST, github.com when unset.
            credential = (
                await this.issueRepositoryDownloadToken({
                    organizationAndTeamData,
                    repositoryId: String(repositoryId),
                })
            ).token;
            minted = true;
        } else {
            throw new RepositoryDownloadTokenError(
                'unsupported_auth',
                'A source tarball needs a GitHub App installation or a GitHub personal access token',
            );
        }

        try {
            // GitHub answers 302 to codeload with a short-lived signed URL; the
            // Authorization header is not sent across that redirect.
            const response = await send(
                `${apiBase}/repositories/${repositoryId}/tarball/${sha}`,
                {
                    headers: {
                        'Authorization': `Bearer ${credential}`,
                        'Accept': 'application/vnd.github+json',
                        'X-GitHub-Api-Version': '2022-11-28',
                    },
                    redirect: 'follow',
                    signal: params.signal,
                },
            );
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
                contentLength:
                    Number.isSafeInteger(length) && length > 0
                        ? length
                        : undefined,
                apiHost,
            };
        } finally {
            // The signed codeload URL already carries the download; the minted
            // token has no further use, so it does not live out its hour.
            if (minted) await this.revokeInstallationToken(credential);
        }
    }

    /** The Runtime archive (code-management.interface.ts): GitHub's tarball of the commit. */
    async streamRepositoryArchive(
        params: RepositoryArchiveRequest,
    ): Promise<RepositoryArchiveAnswer> {
        const answer = await this.streamRepositoryTarball({
            organizationAndTeamData: params.organizationAndTeamData,
            repositoryId: params.repository.id,
            sha: params.sha,
            signal: params.signal,
        });
        return answer.status === 200 && answer.body && 'apiHost' in answer
            ? { ...answer, format: 'tar.gz' }
            : { status: answer.status === 200 ? 502 : answer.status };
    }

    /**
     * GitHub's own signed archive URL of one commit, for the Kody Runtime cell
     * to download from GitHub directly (no bytes through Kodus). Only for a
     * PAT connection on github.com: GET /repositories/{id}/tarball/{sha} with
     * the PAT, redirect not followed, answers 302 with a codeload URL whose
     * `token` expires after five minutes (GitHub REST docs, "Download a
     * repository archive (tar)") and reads that one repository only. The PAT
     * goes to api.github.com and nowhere else; the Location is returned as
     * is, for the caller to check, and is never logged. A GHES server is never
     * a link (cells must not reach a private host), nor an App installation
     * (its cell gets a one-repository token already). Every other outcome is
     * `none` with a reason that carries nothing of the request.
     */
    async repositoryArchiveLink(
        params: RepositoryArchiveRequest,
    ): Promise<RepositoryArchiveLinkAnswer> {
        const repositoryId = numericRepositoryId(params.repository.id);
        if (repositoryId === null || !COMMIT_SHA_PATTERN.test(params.sha)) {
            return { kind: 'none', reason: 'invalid_repository_or_commit' };
        }
        const githubAuthDetail = await this.getGithubAuthDetails(
            params.organizationAndTeamData,
        );
        if (
            githubAuthDetail?.authMode !== AuthMode.TOKEN ||
            !githubAuthDetail.authToken
        ) {
            return { kind: 'none', reason: 'not_a_personal_token' };
        }
        const { apiBase, apiHost, ghes } = this.sourceApiOf(githubAuthDetail);
        if (ghes || apiBase !== GITHUB_COM_API_BASE) {
            return { kind: 'none', reason: 'self_hosted_server' };
        }
        const signal = params.signal
            ? AbortSignal.any([
                  params.signal,
                  AbortSignal.timeout(INTEGRATION_REQUEST_TIMEOUT_MS),
              ])
            : AbortSignal.timeout(INTEGRATION_REQUEST_TIMEOUT_MS);
        let response: Response;
        try {
            response = await fetch(
                `${apiBase}/repositories/${repositoryId}/tarball/${params.sha}`,
                {
                    headers: {
                        'Authorization': `Bearer ${decrypt(githubAuthDetail.authToken)}`,
                        'Accept': 'application/vnd.github+json',
                        'X-GitHub-Api-Version': '2022-11-28',
                    },
                    redirect: 'manual',
                    signal,
                },
            );
        } catch (error) {
            return {
                kind: 'none',
                reason: `request_failed:${(error as Error)?.name ?? 'Error'}`,
            };
        }
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get('location');
        if (response.status !== 302 || !location) {
            return { kind: 'none', reason: `status_${response.status}` };
        }
        return { kind: 'link', location, apiHost };
    }

    /**
     * The API host streamRepositoryTarball downloads from for this connection,
     * read from the stored connection only (GitHub is not called):
     * `api.github.com` for a PAT without a GHES host and for the App when
     * API_GITHUB_APP_HOST is unset, else the GHES host. Part of the Runtime
     * source scope, so a source staged from one host is never served for
     * another. A connection with neither an App nor a PAT throws
     * RepositoryDownloadTokenError `unsupported_auth`.
     */
    async repositorySourceApiHost(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<string> {
        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );
        const pat =
            githubAuthDetail?.authMode === AuthMode.TOKEN &&
            !!githubAuthDetail.authToken;
        if (!pat && githubAuthDetail?.authMode !== AuthMode.OAUTH) {
            throw new RepositoryDownloadTokenError(
                'unsupported_auth',
                'A source tarball needs a GitHub App installation or a GitHub personal access token',
            );
        }
        return this.sourceApiOf(githubAuthDetail).apiHost;
    }

    /** The REST base and host of a source download: the GHES server of a PAT that names one, the server the App lives on (API_GITHUB_APP_HOST) for an installation, else github.com. */
    private sourceApiOf(githubAuthDetail: GithubAuthDetail | undefined): {
        apiBase: string;
        apiHost: string;
        ghes: boolean;
    } {
        const ghesBase =
            githubAuthDetail?.authMode === AuthMode.TOKEN
                ? this.getGithubApiBaseUrl(githubAuthDetail.host)
                : githubAuthDetail?.authMode === AuthMode.OAUTH
                  ? this.getGithubApiBaseUrl(this.getGithubAppHost())
                  : undefined;
        const apiBase = ghesBase ?? GITHUB_COM_API_BASE;
        return {
            apiBase,
            apiHost: new URL(apiBase).host.toLowerCase(),
            ghes: !!ghesBase,
        };
    }

    /** Best effort: a revoked token is dead even if the caller dropped it. It is always an App token, so it goes to the App's server. */
    private async revokeInstallationToken(token: string): Promise<void> {
        const appBaseUrl = this.getGithubApiBaseUrl(this.getGithubAppHost());
        try {
            await new Octokit({
                auth: token,
                ...(appBaseUrl && { baseUrl: appBaseUrl }),
                request: { timeout: INTEGRATION_REQUEST_TIMEOUT_MS },
            }).request('DELETE /installation/token');
        } catch (error) {
            this.logger.warn({
                message: 'Could not revoke a refused installation token',
                context: GithubService.name,
                metadata: { status: (error as { status?: number })?.status },
            });
        }
    }

    private async getInstallationAuthentication(
        installationId: string,
        retryCount = 0,
    ): Promise<GitHubAuthResponse> {
        const unavailableKey = `github:installation-unavailable:${installationId}`;
        const unavailable = await this.cacheService.getFromCache<{
            message: string;
        }>(unavailableKey);
        if (unavailable) {
            throw new InstallationUnavailableError(unavailable.message);
        }

        try {
            const cachedAuth = await this.getCachedToken(installationId);

            if (cachedAuth) {
                const isValid = await this.validateCachedToken(cachedAuth);

                if (isValid) {
                    return cachedAuth;
                }

                await this.cacheService.removeFromCache(installationId);
            }

            return await this.generateAndCacheNewToken(installationId);
        } catch (error) {
            // The App was uninstalled (404) or suspended: GitHub gives the same
            // answer until the customer acts, so don't retry it or ask again on
            // every call.
            if (
                error?.status === 404 ||
                (error?.status === 403 &&
                    /installation has been suspended/i.test(error.message))
            ) {
                await this.cacheService.addToCache(
                    unavailableKey,
                    { message: error.message },
                    this.UNAVAILABLE_INSTALLATION_TTL,
                );
                this.logger.warn({
                    message:
                        'GitHub App installation is uninstalled or suspended; skipping it for an hour',
                    context: GithubService.name,
                    metadata: { installationId, status: error.status },
                });
                throw new InstallationUnavailableError(error.message);
            }

            if (
                error.message?.includes('token') &&
                retryCount < this.MAX_RETRY_ATTEMPTS
            ) {
                this.logger.warn({
                    message:
                        'Error while trying to obtain a new authentication token',
                    context: GithubService.name,
                    metadata: { installationId, retryCount },
                });

                await this.cacheService.removeFromCache(installationId);

                return this.getInstallationAuthentication(
                    installationId,
                    retryCount + 1,
                );
            }

            this.logger.error({
                message: 'Fatal error while obtaining authentication token',
                context: GithubService.name,
                error,
                metadata: { installationId, retryCount },
            });
            throw error;
        }
    }

    private async getCachedToken(
        installationId: string,
    ): Promise<GitHubAuthResponse | null> {
        return this.cacheService.getFromCache<GitHubAuthResponse>(
            installationId,
        );
    }

    private async generateAndCacheNewToken(
        installationId: string,
    ): Promise<GitHubAuthResponse> {
        const appOctokit = this.createOctokitInstance();

        const auth = (await appOctokit.auth({
            type: 'installation',
            installationId: parseInt(installationId),
        })) as GitHubAuthResponse;

        await this.cacheService.addToCache(installationId, auth, this.TTL);

        return auth;
    }

    private async validateCachedToken(
        auth: GitHubAuthResponse,
    ): Promise<boolean> {
        try {
            const appBaseUrl = this.getGithubApiBaseUrl(
                this.getGithubAppHost(),
            );
            const octokit = new Octokit({
                auth: auth.token,
                ...(appBaseUrl && { baseUrl: appBaseUrl }),
                request: { timeout: INTEGRATION_REQUEST_TIMEOUT_MS },
            });

            await octokit.rest.rateLimit.get();
            return true;
        } catch {
            return false;
        }
    }

    private makeTenantETagStore(namespace: string): ETagStore {
        const prefix = `etag:${namespace}:`;
        return {
            get: async <T>(key: string) =>
                (await this.cacheService.getFromCache<ETagCacheEntry<T>>(
                    prefix + key,
                )) ?? undefined,
            set: async <T>(
                key: string,
                value: ETagCacheEntry<T>,
                ttlSeconds?: number,
            ) =>
                this.cacheService.addToCache(
                    prefix + key,
                    value,
                    (ttlSeconds ?? 86400) * 1000,
                ),
        };
    }

    public async getAuthenticatedOctokit(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<Octokit> {
        return this.instanceOctokit(organizationAndTeamData);
    }

    /** Id of the GitHub App this deployment authenticates as, if set. */
    public getGithubAppId(): number | undefined {
        const raw = this.configService.get<string>('API_GITHUB_APP_ID')?.trim();
        const appId = raw ? Number(raw) : NaN;
        return Number.isInteger(appId) && appId > 0 ? appId : undefined;
    }

    async getCheckEvidence(
        params: GetCheckEvidenceParams,
    ): Promise<CheckEvidence[]> {
        const { organizationAndTeamData, repository, commitSha } = params;

        const octokit = await this.getAuthenticatedOctokit(
            organizationAndTeamData,
        );

        // Check runs and commit statuses are separate surfaces — modern
        // integrations report through the former, older ones (and many
        // self-hosted CIs) still only post the latter. Fetch both; a failure
        // on one must not discard the other.
        const [runs, statuses] = await Promise.allSettled([
            octokit.rest.checks.listForRef({
                owner: repository.owner,
                repo: repository.name,
                ref: commitSha,
                per_page: 100,
            }),
            octokit.rest.repos.listCommitStatusesForRef({
                owner: repository.owner,
                repo: repository.name,
                ref: commitSha,
                per_page: 100,
            }),
        ]);

        const evidence: CheckEvidence[] = [];
        const needingAnnotations: Array<{
            evidence: CheckEvidence;
            runId: number;
        }> = [];

        if (runs.status === 'fulfilled') {
            for (const run of runs.value.data?.check_runs ?? []) {
                const mapped = this.mapGithubCheckRun(run);

                if (params.includeAnnotations) {
                    // The run reports its own annotation count, so a run with
                    // none costs no extra round trip.
                    if ((run.output?.annotations_count ?? 0) > 0) {
                        needingAnnotations.push({
                            evidence: mapped,
                            runId: run.id,
                        });
                    } else {
                        mapped.annotations = [];
                    }
                }

                evidence.push(mapped);
            }
        } else {
            // Names the consequence, because the review continues with
            // whatever is readable. A token without Checks:read — a PAT rather
            // than the App installation — sees commit statuses only, and since
            // only FAILING checks become evidence, a repository whose CI runs
            // entirely on GitHub Actions then contributes nothing at all
            // rather than obviously nothing.
            this.logger.warn({
                message:
                    'Failed to list GitHub check runs; CI evidence is limited ' +
                    'to commit statuses for this commit. Observed with a ' +
                    'fine-grained token, which cannot reach this endpoint; a ' +
                    'GitHub App installation can, as can a classic token with ' +
                    'the repo scope.',
                context: GithubService.name,
                error: runs.reason,
                metadata: {
                    repository: repository.name,
                    commitSha,
                    evidenceFrom: 'commit-statuses-only',
                },
            });
        }

        if (statuses.status === 'fulfilled') {
            for (const status of statuses.value.data ?? []) {
                evidence.push(this.mapGithubCommitStatus(status));
            }
        } else {
            this.logger.warn({
                message: 'Failed to list GitHub commit statuses',
                context: GithubService.name,
                error: statuses.reason,
                metadata: { repository: repository.name, commitSha },
            });
        }

        if (needingAnnotations.length > 0) {
            await this.attachGithubAnnotations(
                octokit,
                repository,
                needingAnnotations,
            );
        }

        return evidence;
    }

    /**
     * The hunks GitHub omitted from the file listing.
     *
     * `pulls.listFiles` (and `compare`, which shares the limit) drop `patch`
     * once a single file's diff grows past their size cap — routinely true of
     * a lockfile bump, which is precisely the change a dependency scan cares
     * about. The raw diff media type is not capped the same way, so one
     * request recovers every missing hunk at once.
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

        try {
            const octokit = await this.getAuthenticatedOctokit(
                organizationAndTeamData,
            );

            // The repository comes from the webhook payload: its owner is
            // resolved against the saved selection like every other call.
            const owner = this.ownerOf(
                repository,
                await this.getGithubAuthDetails(organizationAndTeamData),
            );

            const { data } = await octokit.rest.pulls.get({
                owner,
                repo: repository.name,
                pull_number: prNumber,
                mediaType: { format: 'diff' },
            });

            // A whole-PR diff is large by nature; refuse one big enough to be
            // a memory problem rather than trading a missing hunk for an OOM.
            const diff = String(data ?? '');
            if (diff.length > GithubService.MAX_RAW_DIFF_CHARS) {
                this.logger.warn({
                    message:
                        'Raw pull request diff is too large to parse for the ' +
                        'missing hunks; those files keep no patch.',
                    context: GithubService.name,
                    metadata: {
                        prNumber,
                        repository: repository.name,
                        diffChars: diff.length,
                    },
                });
                return [];
            }

            return extractDiffHunks(diff, paths);
        } catch (error) {
            this.logger.warn({
                message: 'Failed to read the raw pull request diff',
                context: GithubService.name,
                error,
                metadata: { prNumber, repository: repository.name },
            });
            return [];
        }
    }

    async supportsCheckEvidence(
        _organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<CheckEvidenceSupport> {
        return { statuses: true, annotations: true };
    }

    private async attachGithubAnnotations(
        octokit: Awaited<ReturnType<GithubService['getAuthenticatedOctokit']>>,
        repository: { owner: string; name: string },
        targets: Array<{ evidence: CheckEvidence; runId: number }>,
    ): Promise<void> {
        const capped = targets.slice(0, GithubService.MAX_ANNOTATED_RUNS);

        const results = await Promise.allSettled(
            capped.map(({ runId }) =>
                octokit.rest.checks.listAnnotations({
                    owner: repository.owner,
                    repo: repository.name,
                    check_run_id: runId,
                    per_page: GithubService.MAX_ANNOTATIONS_PER_RUN,
                }),
            ),
        );

        results.forEach((result, index) => {
            if (result.status !== 'fulfilled') {
                // Leave `annotations` unset: the caller must be able to tell a
                // failed fetch from a run that genuinely reported nothing.
                this.logger.warn({
                    message: 'Failed to list GitHub check annotations',
                    context: GithubService.name,
                    error: result.reason,
                    metadata: { checkRunId: capped[index].runId },
                });
                return;
            }

            capped[index].evidence.annotations = (result.value.data ?? [])
                .slice(0, GithubService.MAX_ANNOTATIONS_PER_RUN)
                .map((annotation) => this.mapGithubAnnotation(annotation));
        });
    }

    private mapGithubAnnotation(annotation: {
        path?: string | null;
        start_line?: number | null;
        end_line?: number | null;
        annotation_level?: string | null;
        message?: string | null;
        title?: string | null;
    }): CheckAnnotation {
        const startLine = annotation.start_line ?? 0;

        const mapped: CheckAnnotation = {
            path: annotation.path ?? '',
            startLine,
            endLine: annotation.end_line ?? startLine,
            level: this.mapGithubAnnotationLevel(annotation.annotation_level),
            message: annotation.message ?? '',
        };

        if (annotation.title) {
            mapped.title = annotation.title;
        }

        return mapped;
    }

    private mapGithubAnnotationLevel(
        level: string | null | undefined,
    ): CheckAnnotation['level'] {
        if (level === 'notice' || level === 'warning' || level === 'failure') {
            return level;
        }
        return 'warning';
    }

    private mapGithubCheckRun(run: {
        id: number;
        name: string;
        status: string | null;
        conclusion: string | null;
        html_url?: string | null;
        completed_at?: string | null;
        app?: { slug?: string | null } | null;
        output?: { annotations_count?: number | null } | null;
    }): CheckEvidence {
        const evidence: CheckEvidence = {
            id: String(run.id),
            name: run.name,
            status: this.mapGithubCheckStatus(run.status),
            conclusion: this.mapGithubCheckConclusion(run.conclusion),
            url: run.html_url ?? null,
            completedAt: run.completed_at ?? null,
            platform: PlatformType.GITHUB,
        };

        if (run.app?.slug) {
            evidence.reporter = run.app.slug;
        }

        return evidence;
    }

    private mapGithubCheckStatus(status: string | null): CheckEvidenceStatus {
        if (status === 'completed') {
            return 'completed';
        }
        // GitHub has grown extra pre-run states (waiting/requested/pending);
        // they all mean "no result yet", same as queued.
        if (
            status === 'queued' ||
            status === 'waiting' ||
            status === 'requested' ||
            status === 'pending'
        ) {
            return 'queued';
        }
        return 'in_progress';
    }

    private mapGithubCheckConclusion(
        conclusion: string | null,
    ): CheckEvidenceConclusion | null {
        const known: CheckEvidenceConclusion[] = [
            'success',
            'failure',
            'neutral',
            'cancelled',
            'timed_out',
            'skipped',
            'stale',
            'action_required',
        ];
        return known.find((value) => value === conclusion) ?? null;
    }

    private mapGithubCommitStatus(status: {
        id: number;
        context: string;
        state: string;
        target_url?: string | null;
        updated_at?: string | null;
    }): CheckEvidence {
        // Commit statuses have no queued/in-progress split: `pending` covers
        // both, and every other state is terminal.
        const pending = status.state === 'pending';

        return {
            id: String(status.id),
            name: status.context,
            status: pending ? 'in_progress' : 'completed',
            conclusion: pending
                ? null
                : status.state === 'success'
                  ? 'success'
                  : 'failure',
            url: status.target_url ?? null,
            completedAt: pending ? null : (status.updated_at ?? null),
            platform: PlatformType.GITHUB,
        };
    }

    async listIssues(params: ListIssuesParams): Promise<CodeManagementIssue[]> {
        const { organizationAndTeamData, repository, filters = {} } = params;

        const page = Math.max(1, filters.page ?? 1);
        const perPage = Math.min(Math.max(1, filters.perPage ?? 30), 100);

        const octokit = await this.getAuthenticatedOctokit(
            organizationAndTeamData,
        );

        const response = await octokit.rest.issues.listForRepo({
            owner: repository.owner,
            repo: repository.name,
            state: filters.state,
            labels: filters.labels?.join(','),
            assignee: filters.assignee,
            since: filters.since,
            page,
            per_page: perPage,
        });

        // GitHub returns PRs in the issues list; keep only real issues.
        return response.data
            .filter((item) => !item.pull_request)
            .map((item) => this.mapGithubIssue(item));
    }

    async getIssue(
        params: GetIssueParams,
    ): Promise<CodeManagementIssue | null> {
        const {
            organizationAndTeamData,
            repository,
            issueNumber,
            includeArtifacts,
        } = params;

        const octokit = await this.getAuthenticatedOctokit(
            organizationAndTeamData,
        );

        try {
            const response = await octokit.rest.issues.get({
                owner: repository.owner,
                repo: repository.name,
                issue_number: issueNumber,
            });

            if ((response.data as { pull_request?: unknown }).pull_request) {
                return null;
            }

            return {
                ...this.mapGithubIssue(response.data),
                ...(await this.issueHierarchy(
                    octokit,
                    repository,
                    issueNumber,
                    response.data as {
                        parent_issue_url?: string | null;
                        sub_issues_summary?: { total?: number };
                    },
                )),
                ...(includeArtifacts
                    ? await this.issueArtifacts(
                          octokit,
                          repository,
                          issueNumber,
                      )
                    : {}),
            };
        } catch (error) {
            if ((error as { status?: number })?.status === 404) {
                return null;
            }
            throw error;
        }
    }

    /**
     * HTTP 429, or 403 with no quota left or a `retry-after` header (GitHub's
     * secondary rate limit). Structured fields only: message text is
     * attacker-influenced and never decides anything.
     */
    private isRateLimitError(error: unknown): boolean {
        const { status, response } = (error ?? {}) as {
            status?: unknown;
            response?: { headers?: Record<string, unknown> };
        };
        if (status === 429) {
            return true;
        }
        if (status !== 403) {
            return false;
        }
        const headers = response?.headers ?? {};
        return (
            String(headers['x-ratelimit-remaining']) === '0' ||
            headers['retry-after'] !== undefined
        );
    }

    /**
     * The artifacts GitHub attaches to an issue (public preview), from the
     * List endpoint alone: each item carries its name and current body. Read
     * through the issue's own repository only. What could not be read is named
     * in `unreadArtifacts`, so the review can say its Business Logic coverage
     * is incomplete. Skipped on GitHub Enterprise Server, where the endpoint
     * is not documented; a 404 on github.com means no artifacts. Only a rate
     * limit throws, as `getIssue` does for the
     * issue itself.
     */
    private async issueArtifacts(
        octokit: Awaited<ReturnType<typeof this.getAuthenticatedOctokit>>,
        repository: { owner: string; name: string },
        issueNumber: number,
    ): Promise<{
        artifacts?: NonNullable<CodeManagementIssue['artifacts']>;
        unreadArtifacts?: NonNullable<CodeManagementIssue['unreadArtifacts']>;
    }> {
        const API_VERSION = '2026-03-10';
        const PER_PAGE = 100;
        const TIMEOUT_MS = 10_000;
        if (this.graphqlBaseUrlOf(octokit) !== 'https://api.github.com') {
            // The artifacts endpoint is not documented on GitHub Enterprise
            // Server: do not call it there.
            return {};
        }
        let list: unknown;
        try {
            list = (
                await (
                    octokit.request as unknown as (
                        route: string,
                        params: Record<string, unknown>,
                    ) => Promise<{ data: unknown }>
                )('GET /repos/{owner}/{repo}/issues/{issue_number}/artifacts', {
                    owner: repository.owner,
                    repo: repository.name,
                    issue_number: issueNumber,
                    per_page: PER_PAGE,
                    headers: { 'X-GitHub-Api-Version': API_VERSION },
                    request: { signal: AbortSignal.timeout(TIMEOUT_MS) },
                })
            ).data;
        } catch (error) {
            const status = (error as { status?: unknown })?.status;
            if (this.isRateLimitError(error)) {
                // Not an artifact problem: the review cannot go on as if it were.
                throw error;
            }
            if (status === 404) {
                // On github.com a 404 on the list means the issue has no
                // artifacts.
                this.logger.debug({
                    message:
                        'GitHub issue has no artifacts (list returned 404)',
                    context: GithubService.name,
                    metadata: { issueNumber },
                });
                return {};
            }
            return {
                unreadArtifacts: [
                    {
                        reason: 'list_failed',
                        ...(typeof status === 'number' ? { status } : {}),
                    },
                ],
            };
        }
        if (!Array.isArray(list)) {
            return { unreadArtifacts: [{ reason: 'invalid_payload' }] };
        }

        const artifacts: NonNullable<CodeManagementIssue['artifacts']> = [];
        const unread: NonNullable<CodeManagementIssue['unreadArtifacts']> = [];
        for (const item of list as Array<Record<string, unknown>>) {
            const number = item?.number;
            const name = typeof item?.name === 'string' ? item.name : undefined;
            if (
                typeof number !== 'number' ||
                !Number.isInteger(number) ||
                number < 1 ||
                !name?.trim() ||
                typeof item.body !== 'string'
            ) {
                unread.push({
                    ...(typeof number === 'number' ? { number } : {}),
                    ...(name ? { name } : {}),
                    reason: 'invalid_payload',
                });
            } else if (!item.body.trim()) {
                // Read, with nothing in it: not unread coverage (#2724).
                continue;
            } else {
                artifacts.push({ number, name, content: item.body });
            }
        }
        if (list.length >= PER_PAGE) {
            // A full page: there may be more artifacts than were listed.
            unread.push({ reason: 'may_have_more' });
        }

        return {
            ...(artifacts.length ? { artifacts } : {}),
            ...(unread.length ? { unreadArtifacts: unread } : {}),
        };
    }

    /**
     * The parent and sub-issues GitHub links an issue to. The issue names
     * its parent by URL and only counts its sub-issues, so they are listed
     * only when there are some. Best effort: a failure leaves them out.
     */
    private async issueHierarchy(
        octokit: Awaited<ReturnType<typeof this.getAuthenticatedOctokit>>,
        repository: { owner: string; name: string },
        issueNumber: number,
        data: {
            parent_issue_url?: string | null;
            sub_issues_summary?: { total?: number };
        },
    ): Promise<Pick<CodeManagementIssue, 'parent' | 'subIssues'>> {
        const parent = /\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(
            data.parent_issue_url ?? '',
        );
        let subIssues: CodeManagementIssue['subIssues'];
        if ((data.sub_issues_summary?.total ?? 0) > 0) {
            subIssues = await octokit
                .request(
                    'GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues',
                    {
                        owner: repository.owner,
                        repo: repository.name,
                        issue_number: issueNumber,
                        per_page: 25,
                    },
                )
                .then(({ data: items }) =>
                    (
                        items as Array<{
                            number: number;
                            title: string;
                            state: string;
                        }>
                    ).map((item) => ({
                        number: item.number,
                        title: item.title,
                        state:
                            item.state === 'closed'
                                ? ('closed' as const)
                                : ('open' as const),
                    })),
                )
                .catch(() => undefined);
        }
        return {
            ...(parent
                ? {
                      parent: {
                          number: Number(parent[2]),
                          repository: parent[1],
                      },
                  }
                : {}),
            ...(subIssues?.length ? { subIssues } : {}),
        };
    }

    private mapGithubIssue(item: {
        id: number;
        number: number;
        title: string;
        body?: string | null;
        state: string;
        html_url: string;
        labels?: Array<string | { name?: string }>;
        assignees?: Array<{ login?: string }>;
        user?: { login: string; id: number } | null;
        created_at: string;
        updated_at: string;
        closed_at?: string | null;
    }): CodeManagementIssue {
        return {
            id: String(item.id),
            number: item.number,
            title: item.title,
            body: item.body ?? null,
            state: item.state === 'closed' ? 'closed' : 'open',
            url: item.html_url,
            labels: (item.labels ?? [])
                .map((label) =>
                    typeof label === 'string' ? label : label?.name,
                )
                .filter((name): name is string => Boolean(name)),
            assignees: (item.assignees ?? [])
                .map((assignee) => assignee?.login)
                .filter((login): login is string => Boolean(login)),
            author: item.user
                ? { username: item.user.login, id: String(item.user.id) }
                : null,
            createdAt: item.created_at,
            updatedAt: item.updated_at,
            closedAt: item.closed_at ?? null,
            platform: PlatformType.GITHUB,
        };
    }

    private async instanceOctokit(
        organizationAndTeamData: OrganizationAndTeamData,
        authDetails?: GithubAuthDetail,
    ): Promise<Octokit> {
        try {
            let githubAuthDetail: GithubAuthDetail = authDetails;

            if (!authDetails) {
                githubAuthDetail = await this.getGithubAuthDetails(
                    organizationAndTeamData,
                );
            }

            if (!githubAuthDetail) {
                throw new BadRequestException('Instalation not found');
            }

            const ns = `${organizationAndTeamData?.organizationId ?? 'no-org'}:${organizationAndTeamData?.teamId ?? 'no-team'}:${githubAuthDetail.integrationId ?? 'no-connection'}`;
            const store = this.makeTenantETagStore(ns);

            if (
                githubAuthDetail.authMode === AuthMode.OAUTH &&
                'installationId' in githubAuthDetail
            ) {
                const installationAuthentication =
                    await this.getInstallationAuthentication(
                        githubAuthDetail.installationId,
                    );

                const MyOctokit = Octokit.plugin(retry, throttling);
                const installationBaseUrl = this.getGithubApiBaseUrl(
                    githubAuthDetail.host,
                );

                const octokit = new MyOctokit({
                    auth: installationAuthentication.token,
                    ...(installationBaseUrl && {
                        baseUrl: installationBaseUrl,
                    }),
                    request: { retries: 2 },
                    retry: {
                        doNotRetry: [400, 401, 403, 404, 422, 451],
                    },
                    throttle: {
                        // The plugin's write queues (one write a second, one
                        // comment or review every three) are shared by every
                        // client with the same id. Without one, all
                        // organizations in the process queued behind each
                        // other; GitHub limits each installation on its own.
                        id: `installation:${githubAuthDetail.installationId}`,
                        onRateLimit: (
                            retryAfter,
                            options,
                            octokit,
                            retryCount,
                        ) => {
                            const attempts = retryCount;
                            const jitter = Math.floor(Math.random() * 1000);

                            const headers =
                                (options.request as any)?.response?.headers ??
                                {};
                            const rateLimit = headers['x-ratelimit-limit'];
                            const rateRemaining =
                                headers['x-ratelimit-remaining'];
                            const rateReset = headers['x-ratelimit-reset'];
                            const rateResource =
                                headers['x-ratelimit-resource'];

                            // Log do Octokit (mantém compatibilidade com plugin)
                            octokit.log.warn(
                                `RATE-LIMIT ${rateResource ?? 'core'}: ${options.method} ${options.url} — retryAfter=${retryAfter}s attempts=${attempts} limit=${rateLimit ?? '?'} remaining=${rateRemaining ?? '?'}`,
                            );

                            // Log do Pino (integração com sistema de logging)
                            this.logger.warn({
                                // Retries within octokit are intentionally
                                // disabled below: each retry would dorme
                                // for `retryAfter` (up to ~59 min on an
                                // exhausted installation bucket) while
                                // holding the worker slot. We instead let
                                // the request throw immediately and have
                                // the consumer error handler republish the
                                // job with a delay aligned to the bucket
                                // reset — that's what RateLimitError +
                                // RabbitMQErrorHandler do.
                                message: `RATE-LIMIT ${rateResource ?? 'core'}: ${options.method} ${options.url} — retryAfter=${retryAfter}s attempts=${attempts} limit=${rateLimit ?? '?'} remaining=${rateRemaining ?? '?'}`,
                                context: GithubService.name,
                                metadata: {
                                    method: options.method,
                                    url: options.url,
                                    retryAfter,
                                    attempts,
                                    rateLimit:
                                        rateLimit !== undefined
                                            ? Number(rateLimit)
                                            : undefined,
                                    rateRemaining:
                                        rateRemaining !== undefined
                                            ? Number(rateRemaining)
                                            : undefined,
                                    rateReset:
                                        rateReset !== undefined
                                            ? Number(rateReset)
                                            : undefined,
                                    rateResource,
                                    organizationId:
                                        organizationAndTeamData.organizationId,
                                    teamId: organizationAndTeamData.teamId,
                                },
                            });

                            // Zero in-octokit retries. Returning false
                            // here makes the throttling plugin re-throw
                            // the original 403 immediately, which the
                            // calling processor catches and converts to
                            // `RateLimitError(resetAt)`. The RabbitMQ
                            // error handler then republishes the job
                            // with a delay aligned to the bucket reset.
                            // The previous behavior (up to 2 retries
                            // dorme by `retryAfter` each = up to ~3h
                            // pinned inside a single octokit call) is
                            // strictly worse: the same wait happens, but
                            // the worker slot is held the entire time.
                            void jitter; // kept for log shape parity
                            return false;
                        },
                        onSecondaryRateLimit: (
                            retryAfter,
                            options,
                            octokit,
                            retryCount,
                        ) => {
                            octokit.log.error(
                                `SECONDARY-RATE-LIMIT: ${options.method} ${options.url} — wait=${retryAfter}s`,
                            );

                            this.logger.error({
                                message: `SECONDARY-RATE-LIMIT: ${options.method} ${options.url} — wait=${retryAfter}s`,
                                context: GithubService.name,
                                metadata: {
                                    method: options.method,
                                    url: options.url,
                                    retryAfter,
                                    retryCount,
                                    organizationId:
                                        organizationAndTeamData.organizationId,
                                    teamId: organizationAndTeamData.teamId,
                                },
                            });
                        },
                    },
                });

                attachETagHooksAllowlist(
                    octokit,
                    store,
                    ALLOWLIST_TREES_ONLY,
                    true,
                    24 * 60 * 60,
                );
                return octokit;
            } else if (
                githubAuthDetail.authMode === AuthMode.TOKEN &&
                githubAuthDetail?.authToken
            ) {
                // Decrypt the PAT before using it
                const decryptedPAT = decrypt(githubAuthDetail?.authToken);

                const octokit = this.createUserOctokitClient({
                    auth: decryptedPAT,
                    host: githubAuthDetail.host,
                    retries: 2,
                    retry: {
                        doNotRetry: [400, 401, 403, 404, 422, 451],
                    },
                    throttle: {
                        // One write queue per token, as on the App path: teams
                        // sharing a PAT share GitHub's per-user limit too.
                        id: `token:${createHash('sha256').update(decryptedPAT).digest('hex').slice(0, 16)}`,
                        // NEVER sleep inside the octokit call (mirrors the App
                        // path above). A primary-rate-limit retryAfter is the
                        // time until the hourly bucket resets — up to ~59 min.
                        // Returning `true` made octokit sleep that whole window
                        // holding the worker slot; the webhook job's own 9-min
                        // watchdog then killed it with ZERO user-facing signal,
                        // so the review just vanished. Return false → the 403
                        // throws immediately → the processor converts it to
                        // RateLimitError(resetAt) and the RabbitMQ error handler
                        // republishes the job aligned to the reset. A review
                        // that can't reach GitHub must surface a clear error,
                        // not hang silently.
                        onRateLimit: (
                            retryAfter,
                            options: { method: string; url: string },
                            octokit,
                        ) => {
                            octokit.log.warn(
                                `RATE-LIMIT: ${options.method} ${options.url} — retryAfter=${retryAfter}s (failing fast, not sleeping)`,
                            );
                            this.logger.warn({
                                message: `GitHub primary rate limit — failing fast (retryAfter=${retryAfter}s) so the review surfaces a clear error instead of hanging silently`,
                                context: GithubService.name,
                                serviceName: 'GithubService',
                                metadata: {
                                    method: options.method,
                                    url: options.url,
                                    retryAfter,
                                    organizationId:
                                        organizationAndTeamData?.organizationId,
                                    teamId: organizationAndTeamData?.teamId,
                                },
                            });
                            return false;
                        },
                        onSecondaryRateLimit: (
                            retryAfter,
                            options: { method: string; url: string },
                            octokit,
                        ) => {
                            octokit.log.warn(
                                `SECONDARY-RATE-LIMIT: ${options.method} ${options.url} — wait=${retryAfter}s (failing fast)`,
                            );
                            this.logger.warn({
                                message: `GitHub secondary rate limit — failing fast (wait=${retryAfter}s)`,
                                context: GithubService.name,
                                serviceName: 'GithubService',
                                metadata: {
                                    method: options.method,
                                    url: options.url,
                                    retryAfter,
                                    organizationId:
                                        organizationAndTeamData?.organizationId,
                                    teamId: organizationAndTeamData?.teamId,
                                },
                            });
                            return false;
                        },
                    },
                });

                attachETagHooksAllowlist(
                    octokit,
                    store,
                    ALLOWLIST_TREES_ONLY,
                    true,
                    24 * 60 * 60,
                );
                return octokit;
            } else {
                throw new BadRequestException('Unknown authentication type.');
            }
        } catch (err) {
            // Already logged once, when GitHub first answered it.
            if (!(err instanceof InstallationUnavailableError)) {
                this.logger.error({
                    message: 'Error instantiating instanceOctokit',
                    context: GithubService.name,
                    serviceName: 'GithubService',
                    error: err,
                    metadata: {
                        organizationAndTeamData,
                    },
                });
            }
            throw new BadRequestException(err);
        }
    }

    private async instanceGraphQL(
        organizationAndTeamData: OrganizationAndTeamData,
        authDetails?: GithubAuthDetail,
    ): Promise<typeof graphql> {
        try {
            let githubAuthDetail: GithubAuthDetail = authDetails;

            if (!authDetails) {
                githubAuthDetail = await this.getGithubAuthDetails(
                    organizationAndTeamData,
                );
            }

            if (!githubAuthDetail) {
                throw new BadRequestException('Installation not found');
            }

            if (
                githubAuthDetail.authMode === AuthMode.OAUTH &&
                'installationId' in githubAuthDetail
            ) {
                const installationAuthentication =
                    await this.getInstallationAuthentication(
                        githubAuthDetail.installationId,
                    );

                const installationGraphqlUrl = this.getGithubApiBaseUrl(
                    githubAuthDetail.host,
                );

                const graphqlClient = graphql.defaults({
                    ...(installationGraphqlUrl && {
                        baseUrl: installationGraphqlUrl,
                    }),
                    headers: {
                        authorization: `token ${installationAuthentication.token}`,
                    },
                });

                return graphqlClient;
            } else if (
                githubAuthDetail.authMode === AuthMode.TOKEN &&
                githubAuthDetail?.authToken
            ) {
                // Decrypt the PAT before using it
                const decryptedPAT = decrypt(githubAuthDetail?.authToken);
                // @octokit/graphql turns a GHES REST base (`<host>/api/v3`)
                // into `<host>/api/graphql` itself. Any other base gets
                // `/graphql` appended, so `<host>/api/graphql` became
                // `<host>/api/graphql/graphql` and every GraphQL call 404ed.
                const graphQlBaseUrl = this.getGithubApiBaseUrl(
                    githubAuthDetail.host,
                );

                const graphqlClient = graphql.defaults({
                    ...(graphQlBaseUrl && {
                        baseUrl: graphQlBaseUrl,
                        request: {
                            fetch: integrationGuardedFetch(
                                undefined,
                                'Git server',
                            ),
                        },
                    }),
                    headers: {
                        authorization: `token ${decryptedPAT}`,
                    },
                });

                return graphqlClient;
            } else {
                throw new BadRequestException('Unknown authentication type.');
            }
        } catch (err) {
            this.logger.error({
                message: 'Error instantiating instanceGraphQL',
                context: GithubService.name,
                serviceName: 'GithubService',
                error: err,
                metadata: {
                    organizationAndTeamData,
                },
            });
            throw new BadRequestException(err);
        }
    }

    public async accessToken(
        code: string,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<string | { isUserToken?: boolean }> {
        try {
            const appBaseUrl = this.getGithubApiBaseUrl(
                this.getGithubAppHost(),
            );
            const appOctokit = await new Octokit({
                ...(appBaseUrl && { baseUrl: appBaseUrl }),
                authStrategy: createAppAuth,
                auth: {
                    appId: this.configService.get<string>('API_GITHUB_APP_ID'),
                    privateKey: this.configService
                        .get<string>('API_GITHUB_PRIVATE_KEY')
                        .replace(/\\n/g, '\n'),
                    clientId: this.configService.get<string>(
                        'GLOBAL_GITHUB_CLIENT_ID',
                    ),
                    clientSecret: this.configService.get<string>(
                        'API_GITHUB_CLIENT_SECRET',
                    ),
                },
                request: { timeout: INTEGRATION_REQUEST_TIMEOUT_MS },
            });

            const installationAuthentication = await appOctokit.auth({
                type: 'installation',
                installationId: code,
            });

            const installLogin = await appOctokit.rest.apps.getInstallation({
                installation_id: parseInt(code),
            });

            // Removido bloqueio para contas pessoais - agora suportamos tanto organizações quanto contas pessoais
            const installationData =
                installLogin.data as GitHubInstallationData;

            const integration = await this.integrationService.findOne({
                organization: { uuid: organizationAndTeamData.organizationId },
                team: { uuid: organizationAndTeamData.teamId },
                ...connectionScope(organizationAndTeamData),
                platform: PlatformType.GITHUB,
            });

            const installationToken: string | undefined =
                // @ts-expect-error property not found in type
                installationAuthentication?.token;

            const authDetails = {
                // Encrypt at rest like the PAT path (authenticateWithToken):
                // the installation token is a live credential and must not be
                // persisted in clear. Every
                // reader already decrypt()s authToken.
                authToken: installationToken
                    ? encrypt(installationToken)
                    : null,
                installationId:
                    // @ts-expect-error property not found in type
                    installationAuthentication?.installationId || null,
                org: installationData.account.login || null,
                ...(this.getGithubAppHost() && {
                    host: this.getGithubAppHost(),
                }),
            };

            if (!integration) {
                await this.addAccessToken(organizationAndTeamData, authDetails);
            } else {
                await this.updateAuthIntegration({
                    organizationAndTeamData,
                    // @ts-expect-error property not found in type
                    accessToken: installationAuthentication?.token,
                    authIntegrationId: integration?.authIntegration?.uuid,
                    integrationId: integration?.uuid,
                    installationId:
                        // @ts-expect-error property not found in type
                        installationAuthentication?.installationId,
                    org: installationData.account.login,
                });
            }

            const githubStatus = await this.findOneByOrganizationId(
                organizationAndTeamData,
            );
            if (
                githubStatus?.installationStatus === InstallationStatus.PENDING
            ) {
                await this.updateInstallationItems(
                    { installationStatus: InstallationStatus.SUCCESS },
                    organizationAndTeamData,
                );
            }

            // @ts-expect-error property not found in type
            return `${installationAuthentication.tokenType} - ${installationAuthentication?.token}`;
        } catch (err) {
            throw new BadRequestException(err);
        }
    }

    async getApprovalTeamMembership(
        params: ApprovalTeamMembershipParams,
    ): Promise<ApprovalTeamMembership> {
        try {
            const auth = await this.getGithubAuthDetails(
                params.organizationAndTeamData,
            );
            if (!auth?.org || auth.accountType === 'user') return 'unavailable';
            const segments = params.team.replace(/^@/, '').split('/');
            const slug = segments.pop();
            if (
                !slug ||
                segments.length > 1 ||
                (segments.length === 1 &&
                    segments[0].toLowerCase() !== auth.org.toLowerCase())
            )
                return 'unavailable';
            const octokit = await this.instanceOctokit(
                params.organizationAndTeamData,
            );
            // Verify visibility before treating a membership 404 as a nonmember.
            await octokit.rest.teams.getByName({
                org: auth.org,
                team_slug: slug,
            });
            try {
                const { data } =
                    await octokit.rest.teams.getMembershipForUserInOrg({
                        org: auth.org,
                        team_slug: slug,
                        username: params.author,
                    });
                return data.state === 'active' ? 'member' : 'not-member';
            } catch (error) {
                return this.statusOf(error) === 404
                    ? 'not-member'
                    : 'unavailable';
            }
        } catch {
            return 'unavailable';
        }
    }

    async getAllMembersByOrg(organizationAndTeamData: OrganizationAndTeamData) {
        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            if (!githubAuthDetail) {
                return [];
            }

            const octokit = await this.instanceOctokit(organizationAndTeamData);

            if (githubAuthDetail.accountType === 'user') {
                return await this.getAccountOwnerAsMember(
                    octokit,
                    githubAuthDetail.org,
                );
            }

            try {
                return await octokit.paginate(octokit.rest.orgs.listMembers, {
                    org: githubAuthDetail?.org,
                    per_page: 100,
                });
            } catch (err) {
                // Integrations created before `accountType` was recorded have
                // no way to tell an org from a personal account, and personal
                // accounts 404 here. Anything else is a real failure.
                if (
                    githubAuthDetail.accountType ||
                    this.statusOf(err) !== 404
                ) {
                    throw err;
                }

                this.logger.log({
                    message:
                        'Legacy integration 404d as an organization - treating it as a personal account',
                    context: GithubService.name,
                    metadata: {
                        ...organizationAndTeamData,
                        org: githubAuthDetail?.org,
                    },
                });

                return await this.getAccountOwnerAsMember(
                    octokit,
                    githubAuthDetail.org,
                );
            }
        } catch (err) {
            throw new BadRequestException(err);
        }
    }

    /**
     * A personal account has no members, so the account owner is the whole
     * list. Resolved by login rather than via `users.getAuthenticated()`:
     * on cloud this octokit carries a GitHub App *installation* token, which
     * answers 403 on `GET /user`. `GET /users/{login}` is public data and
     * works under both an installation token and a PAT.
     */
    private async getAccountOwnerAsMember(octokit: Octokit, login: string) {
        const owner = await octokit.rest.users.getByUsername({
            username: login,
        });

        return [owner.data];
    }

    private statusOf(err: unknown): number | undefined {
        const candidate = err as {
            status?: number;
            response?: { status?: number };
        };

        return candidate?.status ?? candidate?.response?.status;
    }

    async getAllCommits(
        octokit,
        owner: string,
        repo: string,
        startDate?: string,
        endDate?: string,
        state: string = 'all',
    ): Promise<Commit[]> {
        try {
            const commits = await octokit.paginate(
                octokit.rest.repos.listCommits,
                {
                    owner,
                    repo,
                    since: startDate,
                    until: endDate,
                    per_page: 100,
                    state,
                    sort: 'created',
                    direction: 'desc',
                },
            );

            const commitsDetails = commits?.map((item) => ({
                sha: item?.id,
                commit: {
                    author: {
                        id: item?.author?.id,
                        name: item?.commit?.author?.name,
                        email: item?.commit?.author?.email,
                        date: item?.commit?.author?.date,
                    },
                    message: item?.commit?.message,
                },
            }));

            return commitsDetails;
        } catch (error) {
            console.error('Error fetching commits: ', error);
            return [];
        }
    }

    async getAllPrMessages(
        octokit,
        owner: string,
        repo: string,
        startDate?: string,
        endDate?: string,
        state: string = 'all',
        membersFilter?: { name: string; id: string | number }[],
    ): Promise<any[]> {
        let query = `repo:${owner}/${repo} type:pr`;

        const startDateOnly = startDate
            ? moment(startDate, 'YYYY-MM-DD HH:mm').format('YYYY-MM-DD')
            : null;
        const endDateOnly = endDate
            ? moment(endDate, 'YYYY-MM-DD HH:mm').format('YYYY-MM-DD')
            : null;

        if (startDateOnly && endDateOnly) {
            query += ` created:${startDateOnly}..${endDateOnly}`;
        } else if (startDateOnly) {
            query += ` created:>=${startDateOnly}`;
        } else if (endDateOnly) {
            query += ` created:<=${endDateOnly}`;
        }

        if (state && state !== 'all') {
            query += ` state:${state}`;
        }

        const pullRequests = await octokit.paginate(
            octokit.rest.search.issuesAndPullRequests,
            {
                q: query,
                sort: 'created',
                direction: 'desc',
                per_page: 100,
            },
            (response) => response.data,
        );

        const pullRequestsWithRepo = pullRequests.map((pr) => ({
            ...pr,
            repository: repo,
        }));

        if (membersFilter && membersFilter.length > 0) {
            return pullRequestsWithRepo.filter((pr) =>
                membersFilter.some(
                    (member) => pr.user && pr.user?.id === member.id,
                ),
            );
        }

        return pullRequestsWithRepo;
    }

    async getListPullRequests(
        organizationAndTeamData: OrganizationAndTeamData,
        filters?: any,
    ): Promise<any> {
        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            const repositories =
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                );

            if (!githubAuthDetail || !repositories) {
                return null;
            }

            const octokit = await this.instanceOctokit(organizationAndTeamData);

            const { startDate, endDate } = filters || {};

            // One request per repository record, under its own owner: two
            // repositories can share a name across owners. A few at a time,
            // and a failing repository costs only its own pull requests.
            const limit = pLimit(5);
            const promises = repositories.map((repository) =>
                limit(async () => {
                    const [repo] = extractRepoNames([repository]);
                    try {
                        return await this.getAllPrMessages(
                            octokit,
                            this.ownerOf(repository, githubAuthDetail),
                            repo,
                            startDate,
                            endDate,
                        );
                    } catch (error) {
                        // A rate limit is retryable: let it fail the listing
                        // instead of reporting the repository as empty.
                        const classified = classifyGitHubError(error);
                        if (isRateLimitError(classified)) {
                            throw classified;
                        }
                        this.logger.warn({
                            message: `Could not list the pull requests of ${repo}`,
                            context: GithubService.name,
                            error,
                            metadata: { organizationAndTeamData, repo },
                        });
                        return [];
                    }
                }),
            );

            const results = await Promise.all(promises);

            return (
                results.flat(Infinity).sort((a, b) => {
                    return (
                        new Date(b.created_at).getTime() -
                        new Date(a.created_at).getTime()
                    );
                }) || null
            );
        } catch (err) {
            if (isRateLimitError(err)) {
                throw err;
            }
            throw new BadRequestException(err);
        }
    }

    async getCommitsForTagName(
        octokit: any,
        owner: string,
        lastDeploy,
        secondLastDeploy,
    ): Promise<Commit[]> {
        return await this.getCommitsBetweenTags(
            octokit,
            owner,
            lastDeploy.repository,
            secondLastDeploy.tag_name,
            lastDeploy.tag_name,
        );
    }

    async getCommitsForPullRequest(
        octokit: any,
        owner: string,
        repo: string,
        pullNumber: number,
    ) {
        const commits = await octokit.paginate(octokit.pulls.listCommits, {
            owner,
            repo,
            pull_number: pullNumber,
        });

        return commits
            .map((commit) => ({
                sha: commit.sha,
                commit: {
                    author: commit.commit.author,
                    message: commit.commit.message,
                },
            }))
            .sort((a, b) => {
                return (
                    new Date(a.commit.author.date).getTime() -
                    new Date(b.commit.author.date).getTime()
                );
            });
    }

    async getCommitsBetweenTags(
        octokit,
        owner,
        repo,
        baseTag,
        headTag,
    ): Promise<Commit[]> {
        const listCommits = await octokit.paginate(
            octokit.rest.repos.compareCommitsWithBasehead,
            {
                owner,
                repo,
                basehead: `${baseTag}...${headTag}`,
            },
        );

        return listCommits
            .flatMap((response) =>
                response.commits.map((commit) => ({
                    sha: commit.sha,
                    commit: {
                        author: commit.commit.author,
                        message: commit.commit.message,
                    },
                })),
            )
            .sort((a, b) => {
                return (
                    new Date(a.commit.author.date).getTime() -
                    new Date(b.commit.author.date).getTime()
                );
            }) as Commit[];
    }

    async getPullRequestsWithFiles(
        params,
    ): Promise<PullRequestWithFiles[] | null> {
        if (!params?.organizationAndTeamData.organizationId) {
            return null;
        }

        const filters = params?.filters ?? {};
        const perRepoLimit = Math.min(Math.max(filters?.limit || 5, 1), 10);
        const useFastPath = Boolean(filters?.repositoryId || filters?.limit);
        const { startDate, endDate } = filters?.period || {};
        const prStatus = filters?.prStatus || 'all';

        const githubAuthDetail = await this.getGithubAuthDetails(
            params.organizationAndTeamData,
        );

        const repositories =
            (await this.findOneByOrganizationAndTeamDataAndConfigKey(
                params?.organizationAndTeamData,
                IntegrationConfigKey.REPOSITORIES,
            )) || [];

        if (!githubAuthDetail || !repositories) {
            return null;
        }

        const formatRepo = extractRepoNames(repositories);
        const repoFilter = filters?.repositoryId
            ? new Set([String(filters.repositoryId)])
            : null;

        const selectedRepos = formatRepo.filter((repo) => {
            if (!repoFilter) return true;
            const data = extractRepoData(repositories, repo, 'github');
            return (
                repoFilter.has(String(data?.id)) ||
                repoFilter.has(String(data?.name)) ||
                repoFilter.has(String(repo))
            );
        });

        const octokit = await this.instanceOctokit(
            params?.organizationAndTeamData,
        );

        const pullRequestsWithFiles: PullRequestWithFiles[] = [];

        for (const repo of selectedRepos) {
            const respositoryData = extractRepoData(
                repositories,
                repo,
                'github',
            );

            // Fast path: limited PRs for specific repo/limit (used in onboarding presets)
            if (useFastPath) {
                const pullRequests =
                    (
                        await octokit.pulls.list({
                            owner: this.ownerOf(
                                respositoryData,
                                githubAuthDetail,
                            ),
                            repo,
                            state: 'all',
                            sort: 'created',
                            direction: 'desc',
                            per_page: perRepoLimit,
                            page: 1,
                        })
                    )?.data ?? [];

                const pullRequestDetails = await Promise.all(
                    pullRequests.map(async (pullRequest) => {
                        const files = filters?.skipFiles
                            ? []
                            : await this.getPullRequestFiles(
                                  octokit,
                                  this.ownerOf(
                                      respositoryData,
                                      githubAuthDetail,
                                  ),
                                  repo,
                                  pullRequest?.number,
                              );
                        return {
                            id: pullRequest.id,
                            pull_number: pullRequest?.number,
                            state: pullRequest?.state as any,
                            title: pullRequest?.title,
                            repository: repo,
                            repositoryData: respositoryData,
                            pullRequestFiles: files,
                            created_at: pullRequest?.created_at,
                            updated_at: pullRequest?.updated_at,
                            closed_at: pullRequest?.closed_at,
                            merged_at: pullRequest?.merged_at,
                        };
                    }),
                );

                pullRequestsWithFiles.push(...pullRequestDetails);
                continue;
            }

            // Legacy path: full pagination for all configured repos
            const pullRequests = await this.getAllPrMessages(
                octokit,
                this.ownerOf(respositoryData, githubAuthDetail),
                repo,
                startDate,
                endDate,
                prStatus,
            );

            const pullRequestDetails = await Promise.all(
                pullRequests.map(async (pullRequest) => {
                    const files = await this.getPullRequestFiles(
                        octokit,
                        this.ownerOf(respositoryData, githubAuthDetail),
                        repo,
                        pullRequest?.number,
                    );
                    return {
                        id: pullRequest.id,
                        pull_number: pullRequest?.number,
                        state: pullRequest?.state as any,
                        title: pullRequest?.title,
                        repository: repo,
                        repositoryData: respositoryData,
                        pullRequestFiles: files,
                        created_at: pullRequest?.created_at,
                        updated_at: pullRequest?.updated_at,
                        closed_at: pullRequest?.closed_at,
                        merged_at: pullRequest?.merged_at,
                    };
                }),
            );

            pullRequestsWithFiles.push(...pullRequestDetails);
        }

        return pullRequestsWithFiles;
    }

    private async getPullRequestFiles(
        octokit: Octokit,
        owner: string,
        repo: string,
        pull_number: number,
    ): Promise<PullRequestFile[]> {
        const files = await octokit.paginate(octokit.pulls.listFiles, {
            owner,
            repo,
            pull_number,
        });

        return files.map((file) => ({
            additions: file.additions,
            changes: file.changes,
            deletions: file.deletions,
            status: file.status,
        }));
    }

    async getChangedFilesSinceLastCommit(params: any): Promise<any | null> {
        const {
            organizationAndTeamData,
            repository,
            prNumber,
            lastCommit,
            keepRemovedFiles,
            includeAllCompareHunks,
        } = params;

        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );

        const octokit = await this.instanceOctokit(organizationAndTeamData);

        // 1. Get the SHA of the last analyzed commit
        const baseSha = lastCommit?.sha;

        // 2. Get all commits in the PR and find the most recent one (head)
        const commits = await octokit.paginate(octokit.pulls.listCommits, {
            owner: this.ownerOf(repository, githubAuthDetail),
            repo: repository?.name,
            pull_number: prNumber,
        });

        const sortedCommits = [...commits].sort(
            (a, b) =>
                new Date(a?.commit?.author?.date).getTime() -
                new Date(b?.commit?.author?.date).getTime(),
        );

        const headSha = sortedCommits[sortedCommits?.length - 1]?.sha;

        if (!headSha || !baseSha || baseSha === headSha) {
            return [];
        }

        // 3. Compare the two commits to get only the new changes
        // This returns the diff between the last reviewed commit and the latest commit
        const { data: comparison } =
            await octokit.repos.compareCommitsWithBasehead({
                owner: this.ownerOf(repository, githubAuthDetail),
                repo: repository.name,
                basehead: `${baseSha}...${headSha}`,
            });

        const compareFiles = comparison.files || [];

        // Compare cannot page its files, and after the base branch is merged
        // in the PR's own files can sort past the cap (#2268).
        if (compareFiles.length >= GITHUB_COMPARE_MAX_FILES) {
            this.logger.warn({
                message: `Compare for PR#${prNumber} since ${baseSha} hit the ${GITHUB_COMPARE_MAX_FILES}-file cap`,
                context: GithubService.name,
                metadata: {
                    organizationId: organizationAndTeamData?.organizationId,
                    repository: repository?.name,
                    prNumber,
                    baseSha,
                    headSha,
                    reason: 'compare_file_cap',
                },
            });
            return null;
        }

        // 4. Get the PR files list to filter out files that came from merge commits
        // pulls.listFiles only returns files that belong to the PR (relative to base branch)
        const prFiles = await octokit.paginate(octokit.pulls.listFiles, {
            owner: this.ownerOf(repository, githubAuthDetail),
            repo: repository.name,
            pull_number: prNumber,
        });

        const prFileNames = new Set(prFiles.map((f) => f.filename));
        const prFilesByName = new Map(prFiles.map((f) => [f.filename, f]));

        // 5. Keep only files that exist in both compare AND PR file list.
        // A file the PR added and a later push deleted is in neither the base
        // nor the head, so the PR list no longer names it; a caller that asks
        // for removed files gets it too.
        //
        // 6. A file in both lists keeps only its own hunks. The compare from
        // the last reviewed commit also carries what a merge of the base
        // branch brought in, and a line comment there is rejected with 422;
        // `pulls.listFiles` holds the PR's diff against the current base, so
        // its hunks are the lines a comment can sit on (#2838). Inside those
        // hunks, a line the PR diff shows as context is not the PR's change
        // even when the base merge changed it since the review.
        //
        // A deletion is the PR's own when the PR diff makes it, or when it
        // reworks a line the PR had added at the reviewed commit, which the
        // PR diff at that commit shows.
        //
        // Implementation tracking reads the compare as it is: a push can
        // revert a reviewed change back to base, and that hunk is no longer
        // in the current PR diff (#2838).
        let patchesAtReview: Promise<Map<string, string>> | undefined;
        const files: Array<{
            filename: string;
            status: string;
            additions: number;
            deletions: number;
            changes: number;
            patch: string | undefined;
        }> = [];

        for (const file of compareFiles) {
            const inPr = prFileNames.has(file.filename);
            if (!inPr && !(keepRemovedFiles && file.status === 'removed')) {
                continue;
            }

            let patch = patchOf(file);
            if (inPr && patch && !includeAllCompareHunks) {
                const prPatch = patchOf(prFilesByName.get(file.filename) ?? {});
                const ranges = hunkNewRanges(prPatch);
                if (ranges.length) {
                    patchesAtReview ??= this.prPatchesAtCommit(octokit, {
                        owner: this.ownerOf(repository, githubAuthDetail),
                        repo: repository.name,
                        prNumber,
                        sha: baseSha,
                        organizationAndTeamData,
                    });
                    const patchAtReview = (await patchesAtReview).get(
                        file.filename,
                    );
                    const restricted = keepHunksWithin(
                        patch,
                        ranges,
                        prOwnedLines(prPatch, patchAtReview),
                    );
                    if (restricted === null) {
                        // Every hunk this compare reported came from the
                        // merge, so the file has no line the PR changed.
                        continue;
                    }
                    patch = restricted;
                }
            }

            files.push({
                filename: file.filename,
                status: file.status,
                additions: file.additions,
                deletions: file.deletions,
                changes: file.changes,
                patch,
            });
        }

        return files;
    }

    /**
     * The PR's patch per file as of `sha`, a commit already reviewed: the
     * diff from the base branch's merge base to it. A rate limit or a
     * GitHub outage is rethrown so the review is retried; any other failure
     * gives an empty map, so a deletion the current PR diff does not make is
     * dropped. Past the compare file cap, files beyond it have no patch and
     * the same fallback applies to them.
     */
    private async prPatchesAtCommit(
        octokit: any,
        params: {
            owner: string;
            repo: string;
            prNumber: number;
            sha: string;
            organizationAndTeamData: OrganizationAndTeamData;
        },
    ): Promise<Map<string, string>> {
        const { owner, repo, prNumber, sha, organizationAndTeamData } = params;
        try {
            const { data: pr } = await octokit.pulls.get({
                owner,
                repo,
                pull_number: prNumber,
            });
            const { data: comparison } =
                await octokit.repos.compareCommitsWithBasehead({
                    owner,
                    repo,
                    basehead: `${pr.base.ref}...${sha}`,
                });
            const reviewedFiles = comparison.files ?? [];
            if (reviewedFiles.length >= GITHUB_COMPARE_MAX_FILES) {
                this.logger.warn({
                    message: `PR#${prNumber} patch at reviewed commit ${sha} hit the ${GITHUB_COMPARE_MAX_FILES}-file cap`,
                    context: GithubService.name,
                    metadata: {
                        organizationId: organizationAndTeamData?.organizationId,
                        teamId: organizationAndTeamData?.teamId,
                        repository: repo,
                        prNumber,
                        sha,
                        reason: 'compare_file_cap',
                    },
                });
            }
            const patches = new Map<string, string>();
            for (const file of reviewedFiles) {
                if (file.patch) {
                    patches.set(file.filename, file.patch);
                }
            }
            return patches;
        } catch (error) {
            const status = (error as { status?: unknown })?.status;
            if (
                this.isRateLimitError(error) ||
                (typeof status === 'number' && status >= 500)
            ) {
                throw error;
            }
            this.logger.warn({
                message: `Could not read PR#${prNumber} patch at reviewed commit ${sha}`,
                context: GithubService.name,
                error,
                metadata: {
                    organizationId: organizationAndTeamData?.organizationId,
                    teamId: organizationAndTeamData?.teamId,
                    repository: repo,
                    prNumber,
                    sha,
                },
            });
            return new Map();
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
        const metadata = {
            organizationId: organizationAndTeamData?.organizationId,
            repository: repository?.name,
            prNumber,
            baseBranch,
            baseSha,
            headSha,
        };

        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );
            const octokit = await this.instanceOctokit(organizationAndTeamData);

            // Three dots: from the merge base, so only the PR's own changes.
            // The base the review saw, when known: a rewritten base branch
            // (a stacked PR's lower branch) no longer leads there (#2872).
            const { data } = await octokit.repos.compareCommitsWithBasehead({
                owner: this.ownerOf(repository, githubAuthDetail),
                repo: repository?.name,
                basehead: `${baseSha || baseBranch}...${headSha}`,
            });

            const files = data?.files ?? [];
            if (files.length >= GITHUB_COMPARE_MAX_FILES) {
                this.logger.warn({
                    message: `Compare for PR#${prNumber} at ${headSha} hit the ${GITHUB_COMPARE_MAX_FILES}-file cap`,
                    context: GithubService.name,
                    metadata: { ...metadata, reason: 'compare_file_cap' },
                });
                return null;
            }

            return files.map((file) => ({
                filename: file.filename,
                previous_filename: file.previous_filename,
                status: file.status,
                additions: file.additions,
                deletions: file.deletions,
                changes: file.changes,
                patch: patchOf(file),
            })) as FileChange[];
        } catch (error) {
            // A rate limit is not a missing diff: the caller must not answer it
            // with a full review.
            if (is429Error(error)) throw error;
            this.logger.warn({
                message: `Could not read the diff of PR#${prNumber} at ${headSha}`,
                context: GithubService.name,
                error,
                metadata: { ...metadata, reason: 'compare_failed' },
            });
            return null;
        }
    }

    async getPullRequestsForRTTM(
        params,
    ): Promise<PullRequestCodeReviewTime[] | null> {
        if (!params?.organizationAndTeamData.organizationId) {
            return null;
        }

        const filters = params?.filters ?? {};
        const { startDate, endDate } = filters?.period || {};

        const githubAuthDetail = await this.getGithubAuthDetails(
            params.organizationAndTeamData,
        );

        const repositories =
            await this.findOneByOrganizationAndTeamDataAndConfigKey(
                params?.organizationAndTeamData,
                IntegrationConfigKey.REPOSITORIES,
            );

        if (!githubAuthDetail || !repositories) {
            return null;
        }

        const octokit = await this.instanceOctokit(
            params?.organizationAndTeamData,
        );

        const pullRequestCodeReviewTime: PullRequestCodeReviewTime[] = [];

        // One request per repository record, under its own owner: two
        // repositories can share a name across owners.
        for (const repository of repositories) {
            const [repo] = extractRepoNames([repository]);
            const pullRequests = await this.getAllPrMessages(
                octokit,
                this.ownerOf(repository, githubAuthDetail),
                repo,
                startDate,
                endDate,
                'closed',
            );

            const pullRequestsFormatted = pullRequests?.map((pullRequest) => ({
                id: pullRequest.id,
                created_at: pullRequest.created_at,
                closed_at: pullRequest.closed_at,
            }));

            pullRequestCodeReviewTime.push(...pullRequestsFormatted);
        }

        return pullRequestCodeReviewTime;
    }

    async getPullRequestByNumber(params: any): Promise<any | null> {
        const { organizationAndTeamData, repository, prNumber } = params;

        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );

        const octokit = await this.instanceOctokit(organizationAndTeamData);

        const pullRequest = (await octokit.rest.pulls.get({
            owner: this.ownerOf(repository, githubAuthDetail),
            repo: repository?.name,
            pull_number: prNumber,
        })) as any;

        return pullRequest?.data ?? null;
    }

    async getFilesByPullRequestId(params: any): Promise<any[] | null> {
        const {
            organizationAndTeamData,
            repository,
            prNumber,
            headSha,
            baseSha,
        } = params;

        // A full PR diff belongs to both refs. Retargeting can change its file
        // list without a new head, so incomplete identities bypass the cache.
        // The pipeline calls this twice per job (PullRequestManagerService
        // `getChangedFiles` + `getChangedFilesMetadata`), and a paginated
        // PR can fan out into 5-15+ subrequests. Caching by (prNumber,
        // headSha) cuts the second call to a memory lookup.
        //
        // Callers that don't pass `headSha` (legacy paths, cron jobs that
        // don't have the head SHA handy) skip the cache and pay the
        // original cost — same behavior as before.
        const cacheKey =
            headSha && baseSha
                ? `gh:pr-files:v2:${organizationAndTeamData?.organizationId ?? 'no-org'}:${repository?.id ?? repository?.name}:${prNumber}:${headSha}:${baseSha}`
                : null;
        if (cacheKey) {
            const cached =
                await this.cacheService.getFromCache<any[]>(cacheKey);
            if (cached) return cached;
        }

        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );

        const octokit = await this.instanceOctokit(organizationAndTeamData);
        const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
            owner: this.ownerOf(repository, githubAuthDetail),
            repo: repository?.name,
            pull_number: prNumber,
            per_page: 100,
        });

        const result = files.map((file) => ({
            filename: file.filename,
            sha: file?.sha ?? null,
            status: file.status,
            additions: file.additions,
            deletions: file.deletions,
            changes: file.changes,
            patch: patchOf(file),
            previous_filename: file.previous_filename,
            blob_url: file.blob_url,
        }));

        if (cacheKey && result.length > 0) {
            await this.cacheService.addToCache(
                cacheKey,
                result,
                10 * 60 * 1000, // 10min — short enough that a stale read after
                // a fast force-push is unlikely, but long enough that the two
                // calls in the same pipeline always hit.
            );
        }
        return result;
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

    formatBodyForGitHub(
        lineComment: any,
        repository: any,
        translations: any,
        suggestionCopyPrompt: boolean,
        isCommittableSuggestion?: boolean,
    ) {
        const severityShield = lineComment?.suggestion
            ? getSeverityLevelShield(lineComment.suggestion.severity)
            : '';

        // Code shows in the comment only as a native committable suggestion;
        // otherwise the fix lives in the collapsed block below the body.
        const codeBlock = isCommittableSuggestion
            ? this.formatCodeBlock(
                  'suggestion',
                  lineComment.suggestion.validatedData.code,
              )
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
            copyPrompt: suggestionCopyPrompt,
            path: lineComment?.path,
            startLine: lineComment?.start_line,
            endLine: lineComment?.line,
            prompt: resolveAgentPrompt(lineComment?.suggestion),
            improvedCode: this.dedentCode(
                lineComment?.body?.improvedCode || '',
            ),
            language: lineComment?.suggestion?.language || repository?.language,
        });

        const experimentalWarning = isCommittableSuggestion
            ? `
<details>
<summary>Warning</summary>

This is an experimental feature that generates committable changes. Review the diff before applying. Results may be incorrect.
</details>
`
            : '';

        return [
            badges,
            suggestionContent,
            actionStatement,
            codeBlock,
            experimentalWarning,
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

        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );

        const octokit = await this.instanceOctokit(organizationAndTeamData);

        const translations = getTranslationsForLanguageByCategory(
            language as LanguageValue,
            TranslationsCategory.ReviewComment,
        );

        const { isCommittable, validatedData } = lineComment?.suggestion || {};

        const isCommittableSuggestion =
            isCommittable &&
            validatedData &&
            validatedData.code &&
            validatedData.lineStart !== undefined &&
            validatedData.lineEnd !== undefined;

        const startLine = isCommittableSuggestion
            ? validatedData.lineStart
            : lineComment.start_line;
        const endLine = isCommittableSuggestion
            ? validatedData.lineEnd
            : lineComment.line;

        const bodyFormatted = this.formatBodyForGitHub(
            lineComment,
            repository,
            translations,
            suggestionCopyPrompt,
            isCommittableSuggestion,
        );

        try {
            const comment = await octokit.pulls.createReviewComment({
                owner: this.ownerOf(repository, githubAuthDetail),
                repo: repository.name,
                pull_number: prNumber,
                body: bodyFormatted,
                commit_id: commit?.sha,
                path: lineComment.path,
                start_line: this.sanitizeLine(startLine),
                line: this.sanitizeLine(endLine),
                side: 'RIGHT',
                start_side: 'RIGHT',
            });

            this.logger.log({
                message: `Created line comment for PR#${prNumber}`,
                context: GithubService.name,
                metadata: { ...params },
            });

            if (githubAuthDetail?.authMode !== 'token') {
                await this.addThumbsReactions({
                    octokit,
                    owner: this.ownerOf(repository, githubAuthDetail),
                    repo: repository.name,
                    comment_id: comment.data.id,
                    prNumber,
                });
            }

            return {
                id: comment?.data?.id,
                pullRequestReviewId:
                    comment?.data?.pull_request_review_id?.toString(),
                body: comment?.data?.body,
                createdAt: comment?.data?.created_at,
                updatedAt: comment?.data?.updated_at,
            };
        } catch (error) {
            const isLineMismatch =
                error.message.includes('line must be part of the diff') ||
                error.message.includes(
                    'start_line must be part of the same hunk as the line',
                ) ||
                // Same failure class, third message shape GitHub uses for it
                // (prod: 81 occurrences / 25 orgs) — without this, the
                // retry-with-adjusted-line recovery in
                // createReviewCommentWithRetry never ran for this shape.
                error.message.includes('pull_request_review_thread.line');

            const errorType = isLineMismatch
                ? 'failed_lines_mismatch'
                : 'failed';

            this.logger.error({
                message: `Error creating line comment for PR#${prNumber}`,
                context: GithubService.name,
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

    async getPullRequestReviewComments(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<PullRequestReviewComment[] | null> {
        const { organizationAndTeamData, repository, prNumber } = params;

        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );

        const octokit = await this.instanceOctokit(organizationAndTeamData);

        try {
            const reviewComments = await octokit.pulls.listReviewComments({
                owner: this.ownerOf(repository, githubAuthDetail),
                repo: repository.name,
                pull_number: prNumber,
                per_page: 100,
                page: 1,
            });

            return reviewComments.data.map((comment) => ({
                id: comment.id,
                body: comment.body,
                created_at: comment.created_at,
                updated_at: comment.updated_at,
                author: {
                    id: comment.user.id,
                    name: comment.user?.name,
                    username: comment.user?.login,
                },
            }));
        } catch (error) {
            this.logger.error({
                message: `Error retrieving review comments for PR#${prNumber}`,
                context: GithubService.name,
                error: error,
                metadata: {
                    ...params,
                },
            });

            return null;
        }
    }

    async getPullRequestReviewThreads(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<PullRequestReviewComment[] | null> {
        const { organizationAndTeamData, repository, prNumber } = params;

        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );

        const graphql = await this.instanceGraphQL(organizationAndTeamData);

        const query = `
           query ($owner: String!, $name: String!, $number: Int!, $cursor: String) {
              repository(owner: $owner, name: $name) {
                pullRequest(number: $number) {
                  reviewThreads(first: 100, after: $cursor) {
                    nodes {
                      id
                      isResolved
                      isOutdated
                      comments(first: 100) {
                        nodes {
                          id
                          fullDatabaseId
                          body
                        }
                      }
                    }
                    pageInfo {
                      hasNextPage
                      endCursor
                    }
                  }
                }
              }
            }
        `;

        const variables = {
            owner: this.ownerOf(repository, githubAuthDetail),
            name: repository.name,
            number: prNumber,
            cursor: null, // Start with no cursor
        };

        const allReviewComments: PullRequestReviewComment[] = [];

        try {
            let hasNextPage = true;

            while (hasNextPage) {
                const response: any = await graphql(query, variables);
                const reviewThreads =
                    response.repository.pullRequest.reviewThreads.nodes;

                const reviewComments: PullRequestReviewComment[] = reviewThreads
                    .map((reviewThread) => {
                        const firstComment = reviewThread.comments.nodes[0];

                        // The same resource in graphQL API and REST API have different ids.
                        // So we need one of them to actually mark the thread as resolved and the other to match the id we saved in the database.
                        return firstComment
                            ? {
                                  id: firstComment.id, // Used to actually resolve the thread
                                  threadId: reviewThread.id,
                                  isResolved: reviewThread.isResolved,
                                  isOutdated: reviewThread.isOutdated,
                                  fullDatabaseId: firstComment.fullDatabaseId, // The REST API id, used to match comments saved in the database.
                                  body: firstComment.body,
                              }
                            : null;
                    })
                    .filter((comment) => comment !== null);

                allReviewComments.push(...reviewComments);

                // Check if there are more pages
                hasNextPage =
                    response.repository.pullRequest.reviewThreads.pageInfo
                        .hasNextPage;
                variables.cursor =
                    response.repository.pullRequest.reviewThreads.pageInfo.endCursor; // Update cursor for next request
            }

            return allReviewComments;
        } catch (error) {
            this.logger.error({
                message: `Error retrieving review comments for PR#${prNumber}`,
                context: GithubService.name,
                error: error,
                metadata: {
                    ...params,
                },
            });

            return null;
        }
    }

    /**
     * PR-level findings are issue comments on GitHub, which have no threads,
     * so only review threads are covered.
     */
    async getAnsweredReviewThreadRootIds(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<Set<string> | null> {
        const { organizationAndTeamData, repository, prNumber } = params;

        const query = `
           query ($owner: String!, $name: String!, $number: Int!, $cursor: String) {
              repository(owner: $owner, name: $name) {
                pullRequest(number: $number) {
                  reviewThreads(first: 100, after: $cursor) {
                    nodes {
                      comments(first: 1) {
                        totalCount
                        nodes {
                          fullDatabaseId
                        }
                      }
                    }
                    pageInfo {
                      hasNextPage
                      endCursor
                    }
                  }
                }
              }
            }
        `;

        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );
            const graphql = await this.instanceGraphQL(organizationAndTeamData);

            const variables = {
                owner: this.ownerOf(repository, githubAuthDetail),
                name: repository.name,
                number: prNumber,
                cursor: null as string | null,
            };

            const answered = new Set<string>();
            let hasNextPage = true;
            while (hasNextPage) {
                const response: any = await graphql(query, { ...variables });
                const reviewThreads =
                    response?.repository?.pullRequest?.reviewThreads;

                const threads = (reviewThreads?.nodes ?? []).map((thread) => ({
                    // fullDatabaseId is the REST id the posted comment is saved under.
                    rootIds: [thread?.comments?.nodes?.[0]?.fullDatabaseId],
                    replies:
                        (thread?.comments?.totalCount ?? 0) > 1 ? [{}] : [],
                }));
                answeredThreadRootIds(threads).forEach((id) =>
                    answered.add(id),
                );

                const endCursor = reviewThreads?.pageInfo?.endCursor ?? null;
                // Without a cursor the next request would read the first page again.
                hasNextPage =
                    !!reviewThreads?.pageInfo?.hasNextPage && !!endCursor;
                variables.cursor = endCursor;
            }

            return answered;
        } catch (error) {
            this.logger.warn({
                message: `Could not read answered review threads for PR#${prNumber}`,
                context: GithubService.name,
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

    async getPullRequestsWithChangesRequested(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
    }): Promise<PullRequestsWithChangesRequested[] | null> {
        const { organizationAndTeamData, repository } = params;

        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );

        const graphql = await this.instanceGraphQL(organizationAndTeamData);

        const query = `
           query ($owner: String!, $name: String!) {
                repository(owner: $owner, name: $name) {
                    pullRequests(first: 100, states: OPEN) {
                        nodes {
                            title
                            number
                            reviewDecision
                        }
                    }
                }
            }
        `;

        const variables = {
            owner: this.ownerOf(repository, githubAuthDetail),
            name: repository.name,
        };

        try {
            const response: any = await graphql(query, variables);

            const prs: PullRequestsWithChangesRequested[] =
                response.repository.pullRequests.nodes;

            const prsWithRequestedChanges = prs.filter(
                (pr) =>
                    pr.reviewDecision ===
                    PullRequestReviewState.CHANGES_REQUESTED,
            );

            return prsWithRequestedChanges;
        } catch (error) {
            this.logger.error({
                message: `Error retrieving open PRs with requested_change for repository: ${repository.name}}`,
                context: GithubService.name,
                error: error,
                metadata: {
                    ...params,
                },
            });

            return null;
        }
    }

    private sanitizeLine(line: string | number): number {
        return typeof line === 'string' ? parseInt(line, 10) : line;
    }

    async addThumbsReactions(params: {
        octokit: any;
        owner: string;
        repo: string;
        comment_id: number;
        prNumber: number;
    }): Promise<void> {
        try {
            await params.octokit.reactions.createForPullRequestReviewComment({
                owner: params.owner,
                repo: params.repo,
                comment_id: params.comment_id,
                content: GitHubReaction.THUMBS_UP,
            });

            await params.octokit.reactions.createForPullRequestReviewComment({
                owner: params.owner,
                repo: params.repo,
                comment_id: params.comment_id,
                content: GitHubReaction.THUMBS_DOWN,
            });

            this.logger.log({
                message: `Added reactions to comment ${params.comment_id} for PR#${params.prNumber}`,
                context: GithubService.name,
            });
        } catch (error) {
            this.logger.error({
                message: `Error adding reactions to comment ${params.comment_id} for PR#${params.prNumber}`,
                context: GithubService.name,
                error: error,
                metadata: params,
            });
        }
    }

    async addReactionToPR(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id?: string; name?: string };
        prNumber: number;
        reaction: Reaction;
    }): Promise<void> {
        try {
            if (!params.repository.name) {
                this.logger.warn({
                    message: 'Repository name is required for GitHub reactions',
                    context: GithubService.name,
                    metadata: params,
                });
                return;
            }

            const githubAuthDetail = await this.getGithubAuthDetails(
                params.organizationAndTeamData,
            );
            const octokit = await this.instanceOctokit(
                params.organizationAndTeamData,
            );

            await octokit.rest.reactions.createForIssue({
                owner: this.ownerOf(params.repository, githubAuthDetail),
                repo: params.repository.name,
                issue_number: params.prNumber,
                content: params.reaction as GitHubReaction,
            });

            this.logger.log({
                message: `Added reaction ${params.reaction} to PR#${params.prNumber}`,
                context: GithubService.name,
            });
        } catch (error) {
            this.logger.error({
                message: `Error adding reaction to PR#${params.prNumber}`,
                context: GithubService.name,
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
            if (!params.repository.name) {
                this.logger.warn({
                    message: 'Repository name is required for GitHub reactions',
                    context: GithubService.name,
                    metadata: params,
                });
                return;
            }

            const githubAuthDetail = await this.getGithubAuthDetails(
                params.organizationAndTeamData,
            );
            const octokit = await this.instanceOctokit(
                params.organizationAndTeamData,
            );

            try {
                await octokit.rest.reactions.createForIssueComment({
                    owner: this.ownerOf(params.repository, githubAuthDetail),
                    repo: params.repository.name,
                    comment_id: params.commentId,
                    content: params.reaction as GitHubReaction,
                });

                this.logger.log({
                    message: `Added reaction ${params.reaction} to issue comment ${params.commentId}`,
                    context: GithubService.name,
                });
            } catch (issueCommentError) {
                if (issueCommentError.status === 404) {
                    await octokit.rest.reactions.createForPullRequestReviewComment(
                        {
                            owner: this.ownerOf(
                                params.repository,
                                githubAuthDetail,
                            ),
                            repo: params.repository.name,
                            comment_id: params.commentId,
                            content: params.reaction as GitHubReaction,
                        },
                    );

                    this.logger.log({
                        message: `Added reaction ${params.reaction} to review comment ${params.commentId}`,
                        context: GithubService.name,
                    });
                } else {
                    throw issueCommentError;
                }
            }
        } catch (error) {
            this.logger.error({
                message: `Error adding reaction to comment ${params.commentId}`,
                context: GithubService.name,
                error: error,
                metadata: params,
            });
            throw error;
        }
    }

    async removeReactionsFromPR(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id?: string; name?: string };
        prNumber: number;
        reactions: Reaction[];
    }): Promise<void> {
        try {
            if (!params.repository.name) {
                this.logger.warn({
                    message: 'Repository name is required for GitHub reactions',
                    context: GithubService.name,
                    metadata: params,
                });
                return;
            }

            const githubAuthDetail = await this.getGithubAuthDetails(
                params.organizationAndTeamData,
            );
            const octokit = await this.instanceOctokit(
                params.organizationAndTeamData,
            );

            const existingReactions = await octokit.rest.reactions.listForIssue(
                {
                    owner: this.ownerOf(params.repository, githubAuthDetail),
                    repo: params.repository.name,
                    issue_number: params.prNumber,
                },
            );

            const reactionsToRemove = existingReactions.data.filter((r: any) =>
                params.reactions.includes(r.content as GitHubReaction),
            );

            await Promise.all(
                reactionsToRemove.map((reaction) =>
                    octokit.rest.reactions.deleteForIssue({
                        owner: this.ownerOf(
                            params.repository,
                            githubAuthDetail,
                        ),
                        repo: params.repository.name,
                        issue_number: params.prNumber,
                        reaction_id: reaction.id,
                    }),
                ),
            );

            this.logger.log({
                message: `Removed reactions from PR#${params.prNumber}`,
                context: GithubService.name,
                metadata: { reactionsRemoved: reactionsToRemove.length },
            });
        } catch (error) {
            this.logger.error({
                message: `Error removing reactions from PR#${params.prNumber}`,
                context: GithubService.name,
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
            if (!params.repository.name) {
                this.logger.warn({
                    message: 'Repository name is required for GitHub reactions',
                    context: GithubService.name,
                    metadata: params,
                });
                return;
            }

            const githubAuthDetail = await this.getGithubAuthDetails(
                params.organizationAndTeamData,
            );
            const octokit = await this.instanceOctokit(
                params.organizationAndTeamData,
            );

            let existingReactions;
            let isReviewComment = false;

            try {
                existingReactions =
                    await octokit.rest.reactions.listForIssueComment({
                        owner: this.ownerOf(
                            params.repository,
                            githubAuthDetail,
                        ),
                        repo: params.repository.name,
                        comment_id: params.commentId,
                    });
            } catch (listError) {
                if (listError.status === 404) {
                    existingReactions =
                        await octokit.rest.reactions.listForPullRequestReviewComment(
                            {
                                owner: this.ownerOf(
                                    params.repository,
                                    githubAuthDetail,
                                ),
                                repo: params.repository.name,
                                comment_id: params.commentId,
                            },
                        );
                    isReviewComment = true;
                } else {
                    throw listError;
                }
            }

            const reactionsToRemove = existingReactions.data.filter((r: any) =>
                params.reactions.includes(r.content as GitHubReaction),
            );

            if (isReviewComment) {
                await Promise.all(
                    reactionsToRemove.map((reaction) =>
                        octokit.request(
                            'DELETE /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions/{reaction_id}',
                            {
                                owner: this.ownerOf(
                                    params.repository,
                                    githubAuthDetail,
                                ),
                                repo: params.repository.name,
                                comment_id: params.commentId,
                                reaction_id: reaction.id,
                            },
                        ),
                    ),
                );
            } else {
                await Promise.all(
                    reactionsToRemove.map((reaction) =>
                        octokit.rest.reactions.deleteForIssueComment({
                            owner: this.ownerOf(
                                params.repository,
                                githubAuthDetail,
                            ),
                            repo: params.repository.name,
                            comment_id: params.commentId,
                            reaction_id: reaction.id,
                        }),
                    ),
                );
            }

            this.logger.log({
                message: `Removed reactions from ${isReviewComment ? 'review' : 'issue'} comment ${params.commentId}`,
                context: GithubService.name,
                metadata: { reactionsRemoved: reactionsToRemove.length },
            });
        } catch (error) {
            this.logger.error({
                message: `Error removing reactions from comment ${params.commentId}`,
                context: GithubService.name,
                error: error,
                metadata: params,
            });
            throw error;
        }
    }

    async updateDescriptionInPullRequest(params: any): Promise<any | null> {
        const { organizationAndTeamData, repository, prNumber, summary } =
            params;

        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );

        const octokit = await this.instanceOctokit(organizationAndTeamData);

        const response = await octokit.rest.pulls.update({
            owner: this.ownerOf(repository, githubAuthDetail),
            repo: repository.name,
            pull_number: prNumber,
            body: fitPRDescription(summary, PlatformType.GITHUB),
        });

        return response;
    }

    async createCommentInPullRequest(params: any): Promise<any | null> {
        const {
            organizationAndTeamData,
            repository,
            prNumber,
            overallComment,
        } = params;

        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );

        const octokit = await this.instanceOctokit(organizationAndTeamData);

        const response = (await octokit.rest.pulls.createReview({
            owner: this.ownerOf(repository, githubAuthDetail),
            repo: repository?.name,
            pull_number: prNumber,
            body: overallComment,
            event: 'COMMENT',
        })) as any;

        return response;
    }

    async getRepositoryContentFile(params: any): Promise<any | null> {
        // Set once the credential is known; the outer catch records a rate
        // limit only for a read that got that far.
        let rateLimitKey: string | undefined;
        try {
            const { organizationAndTeamData, repository, file, pullRequest } =
                params;

            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );
            rateLimitKey = contentRateLimitKey(
                organizationAndTeamData,
                githubAuthDetail,
            );

            // Cache by BLOB sha (not branch+path) so the entry invalidates
            // automatically when the file content changes — pushing a new
            // commit that modifies app.ts produces a new blob sha and a
            // fresh cache miss, instead of serving stale content for the
            // 5-min TTL window. Files unchanged across commits share the
            // cache entry (PR with 200 files where 5 changed = 195 hits
            // on the second pass).
            //
            // Defensive: skip cache entirely when sha is missing/empty —
            // better a fresh fetch than a wrong-cached value.
            const cacheKey = file?.sha
                ? `gh:contents:${githubAuthDetail?.org}/${repository.name}:${file.sha}:${file.filename}`
                : undefined;
            const readCached = () =>
                cacheKey
                    ? this.cacheService.getFromCache<any>(cacheKey)
                    : Promise.resolve(undefined);

            // GitHub already said this credential's bucket is exhausted: any
            // read until the reset fails with the same 403 and ends in the
            // same `undefined` below. A cache hit still answers; otherwise
            // skip the call, its two logs, and building the client.
            const blockedForMs =
                contentRateLimitGate.blockedForMs(rateLimitKey);
            if (blockedForMs > 0) {
                const cached = await readCached();
                if (cached) return cached;
                if (contentRateLimitGate.firstSkipInWindow(rateLimitKey)) {
                    this.logger.warn({
                        message:
                            'GitHub rate limit open for this installation — skipping per-file content reads until it resets',
                        context: GithubService.name,
                        metadata: {
                            organizationId:
                                organizationAndTeamData?.organizationId,
                            teamId: organizationAndTeamData?.teamId,
                            repositoryName: repository?.name,
                            prNumber: pullRequest?.number,
                            resumeInSeconds: Math.ceil(blockedForMs / 1000),
                        },
                    });
                }
                if (params.throwOnReadError) {
                    throw Object.assign(
                        new Error(
                            'GitHub rate limit open for this installation',
                        ),
                        { status: 429 },
                    );
                }
                return undefined;
            }

            // Same order as before outside the window: client, then cache.
            // The auth detail is already loaded; passing it saves a re-read.
            const octokit = await this.instanceOctokit(
                organizationAndTeamData,
                githubAuthDetail,
            );
            const cached = await readCached();
            if (cached) return cached;

            try {
                // First, try to fetch from the head branch of the PR
                const lines = (await octokit.repos.getContent({
                    owner: this.ownerOf(repository, githubAuthDetail),
                    repo: repository.name,
                    path: file.filename,
                    ref: pullRequest.head.ref,
                })) as any;

                if (cacheKey && lines) {
                    // 24h TTL. The cache key includes the blob sha, and
                    // a blob's content is immutable in Git by design —
                    // the same sha always resolves to the same bytes
                    // forever — so there is no stale-cache risk. Long
                    // TTL maximizes cross-PR hits when reviews touch
                    // overlapping unchanged files (cross-file context,
                    // documentation manifests, retried/duplicated
                    // webhooks, manual reruns).
                    await this.cacheService.addToCache(
                        cacheKey,
                        lines,
                        24 * 60 * 60 * 1000,
                    );
                }
                return lines;
            } catch (error) {
                const status =
                    (error as any)?.status ?? (error as any)?.response?.status;
                const refDeleted =
                    status === 404 &&
                    /No commit found for the ref/i.test(
                        (error as any)?.message ?? '',
                    );
                if (!(params.suppressNotFoundLogs && status === 404)) {
                    this.logger.warn({
                        message: refDeleted
                            ? 'PR head ref missing — falling back to base ref'
                            : 'Error getting file content from pull request',
                        context: GithubService.name,
                        error,
                        metadata: {
                            ...params,
                            prHeadMissing: refDeleted,
                            httpStatus: status,
                        },
                    });
                }

                // Same branch: the base read would repeat the identical call.
                if (pullRequest.base?.ref === pullRequest.head?.ref) {
                    throw error;
                }

                // A rate limit on the head read arms the gate here, so the
                // next files wait even when the base read below recovers.
                contentRateLimitGate.record(rateLimitKey, error);

                // Primary bucket empty: the base read hits the same exhausted
                // bucket. A secondary (burst) limit still tries the base for
                // this one file, as before.
                if (contentRateLimitGate.isBucketExhausted(error)) {
                    throw error;
                }

                // If it fails, try to fetch from the base branch
                const lines = (await octokit.repos.getContent({
                    owner: this.ownerOf(repository, githubAuthDetail),
                    repo: repository.name,
                    path: file.filename,
                    ref: pullRequest.base.ref,
                })) as any;

                return lines;
            }
        } catch (error) {
            contentRateLimitGate.record(rateLimitKey, error);
            const status =
                (error as any)?.status ?? (error as any)?.response?.status;
            if (status === 404) {
                // Missing on both refs: a normal answer, not a failure.
                if (!params.suppressNotFoundLogs) {
                    this.logger.warn({
                        message: 'File not found on PR head or base branch',
                        context: GithubService.name,
                        metadata: { ...params },
                    });
                }
            } else {
                this.logger.error({
                    message: 'Error getting file content to branch base',
                    context: GithubService.name,
                    error,
                    metadata: { ...params },
                });
                if (
                    params.throwOnReadError &&
                    isTransientProviderError(error)
                ) {
                    throw error;
                }
            }
        }
    }

    // Fetch many file contents in a single GraphQL request, keyed by blob
    // SHA. Each PR file from `pulls.listFiles` already carries its blob
    // sha, so we can resolve N files in 1 GraphQL point instead of N REST
    // points (~5000/h on the installation bucket). Cache key shape is
    // identical to `getRepositoryContentFile`, so warm entries from
    // either path are reused.
    //
    // Falls back to per-file REST for: missing/invalid sha, binary
    // blobs, blobs over ~1 MB (GraphQL returns text=null in both cases),
    // and any GraphQL-side error (whole-batch fallback).
    public async getRepositoryContentBatch(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: any };
        files: Array<{ filename: string; sha?: string; [key: string]: any }>;
        pullRequest?: any;
    }): Promise<Map<string, any>> {
        const { organizationAndTeamData, repository, files, pullRequest } =
            params;
        const result = new Map<string, any>();

        if (!files?.length) return result;

        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );
        if (!githubAuthDetail) return result;

        const makeCacheKey = (file: { filename: string; sha?: string }) =>
            file?.sha
                ? `gh:contents:${githubAuthDetail?.org}/${repository.name}:${file.sha}:${file.filename}`
                : undefined;

        // 1. Cache lookup — collect hits, queue misses
        const misses: Array<{ file: any; cacheKey?: string }> = [];
        for (const file of files) {
            const cacheKey = makeCacheKey(file);
            if (cacheKey) {
                const cached =
                    await this.cacheService.getFromCache<any>(cacheKey);
                if (cached) {
                    result.set(file.filename, cached);
                    continue;
                }
            }
            misses.push({ file, cacheKey });
        }

        if (misses.length === 0) return result;

        // 2. Split: batchable (valid 40-hex blob sha) vs REST-only
        const SHA_RE = /^[a-f0-9]{40}$/i;
        const batchable: Array<{ file: any; cacheKey?: string }> = [];
        const restOnly: Array<{ file: any; cacheKey?: string }> = [];
        for (const m of misses) {
            if (SHA_RE.test(m.file?.sha || '')) batchable.push(m);
            else restOnly.push(m);
        }

        // 3. GraphQL batch fetch (size 50 — conservative; GitHub accepts
        //    up to ~100 aliases but 50 keeps payloads small and limits
        //    blast radius on transient errors)
        if (batchable.length > 0) {
            const graphqlClient = await this.instanceGraphQL(
                organizationAndTeamData,
            );
            const BATCH_SIZE = 50;

            for (let i = 0; i < batchable.length; i += BATCH_SIZE) {
                const batch = batchable.slice(i, i + BATCH_SIZE);
                const varDefs = ['$owner: String!', '$repo: String!'];
                const fields: string[] = [];
                const variables: Record<string, any> = {
                    owner: this.ownerOf(repository, githubAuthDetail),
                    repo: repository.name,
                };

                batch.forEach(({ file }, idx) => {
                    varDefs.push(`$sha${idx}: GitObjectID!`);
                    fields.push(
                        `f${idx}: object(oid: $sha${idx}) { ... on Blob { text isBinary byteSize } }`,
                    );
                    variables[`sha${idx}`] = file.sha;
                });

                const query = `
                    query(${varDefs.join(', ')}) {
                        repository(owner: $owner, name: $repo) {
                            ${fields.join('\n                            ')}
                        }
                        rateLimit {
                            cost
                            remaining
                            limit
                            resetAt
                        }
                    }
                `;

                try {
                    const response: any = await graphqlClient(query, variables);
                    const repoNode = response?.repository;

                    // Temporary instrumentation: log the actual GraphQL
                    // cost reported by GitHub for this batch. Distinct
                    // tag for easy `docker logs ... | grep` lookup.
                    // Remove once we've validated the cost model.
                    const rl = response?.rateLimit;
                    if (rl) {
                        this.logger.log({
                            message: `[GRAPHQL_BATCH_COST] files=${batch.length} cost=${rl.cost} remaining=${rl.remaining} limit=${rl.limit} resetAt=${rl.resetAt}`,
                            context: GithubService.name,
                            metadata: {
                                instrumentation: 'graphql_batch_content_cost',
                                batchSize: batch.length,
                                cost: rl.cost,
                                remaining: rl.remaining,
                                limit: rl.limit,
                                resetAt: rl.resetAt,
                                organizationAndTeamData,
                                repositoryName: repository?.name,
                            },
                        });
                    }

                    for (let j = 0; j < batch.length; j++) {
                        const { file, cacheKey } = batch[j];
                        const blob = repoNode?.[`f${j}`];

                        if (
                            blob &&
                            blob.isBinary === false &&
                            typeof blob.text === 'string'
                        ) {
                            // Shape mirrors octokit's `repos.getContent`
                            // response so `enrichFilesWithContent` reads
                            // it transparently. Encoding `utf-8` skips
                            // the base64 decode path on the caller.
                            const fileContent = {
                                data: {
                                    content: blob.text,
                                    encoding: 'utf-8',
                                },
                            };
                            result.set(file.filename, fileContent);
                            if (cacheKey) {
                                // 24h TTL — see `getRepositoryContentFile`
                                // for the immutability argument. Same
                                // cache key shape, same safety guarantees.
                                await this.cacheService.addToCache(
                                    cacheKey,
                                    fileContent,
                                    24 * 60 * 60 * 1000,
                                );
                            }
                        } else {
                            // Binary, oversize, or missing — fall back
                            // to REST single-file (which handles both
                            // base64 binary returns and the head→base
                            // ref fallback). Skip silently if we don't
                            // have the PR refs available.
                            if (pullRequest) {
                                try {
                                    const fallback =
                                        await this.getRepositoryContentFile({
                                            organizationAndTeamData,
                                            repository,
                                            file,
                                            pullRequest,
                                        });
                                    if (fallback)
                                        result.set(file.filename, fallback);
                                } catch {
                                    /* keep result without this file */
                                }
                            }
                        }
                    }
                } catch (err) {
                    this.logger.warn({
                        message:
                            'GraphQL batch content fetch failed — falling back to REST per-file for the batch',
                        context: GithubService.name,
                        error: err,
                        metadata: {
                            organizationAndTeamData,
                            repositoryName: repository?.name,
                            batchSize: batch.length,
                        },
                    });
                    if (pullRequest) {
                        // Concurrent fallback with pLimit — sequential
                        // would 50× a single GraphQL hiccup into a
                        // 15s+ stall on the FetchChangedFiles stage.
                        // Same concurrency cap as the original
                        // pullRequestManager `enrichFilesWithContent`.
                        // allSettled lets individual file failures
                        // reject without aborting the rest of the batch.
                        const limit = pLimit(30);
                        await Promise.allSettled(
                            batch.map(({ file }) =>
                                limit(async () => {
                                    const fallback =
                                        await this.getRepositoryContentFile({
                                            organizationAndTeamData,
                                            repository,
                                            file,
                                            pullRequest,
                                        });
                                    if (fallback)
                                        result.set(file.filename, fallback);
                                }),
                            ),
                        );
                    }
                }
            }
        }

        // 4. Files without usable blob sha — REST fallback only.
        //    Concurrent with pLimit, same rationale as the in-batch
        //    catch above: avoid serializing N round-trips when GraphQL
        //    isn't usable for these entries. allSettled keeps a
        //    single-file failure from aborting the rest.
        if (pullRequest && restOnly.length > 0) {
            const limit = pLimit(30);
            await Promise.allSettled(
                restOnly.map(({ file }) =>
                    limit(async () => {
                        const fallback = await this.getRepositoryContentFile({
                            organizationAndTeamData,
                            repository,
                            file,
                            pullRequest,
                        });
                        if (fallback) result.set(file.filename, fallback);
                    }),
                ),
            );
        }

        return result;
    }

    async getCommitsForPullRequestForCodeReview(
        params: any,
    ): Promise<any[] | null> {
        const { organizationAndTeamData, repository, prNumber, headSha } =
            params;

        // Cache: the commit list of a PR at a given HEAD SHA is immutable.
        // Two callers in the same job hit this — PullRequestManagerService
        // `getNewCommitsSinceLastExecution` and CommentManagerService
        // (during comment threading) — so caching by (prNumber, headSha)
        // halves the calls for the common path. Callers without a SHA
        // (legacy/cron) skip the cache, same behavior as before.
        const cacheKey = headSha
            ? `gh:pr-commits:${organizationAndTeamData?.organizationId ?? 'no-org'}:${repository?.id ?? repository?.name}:${prNumber}:${headSha}`
            : null;
        if (cacheKey) {
            const cached =
                await this.cacheService.getFromCache<any[]>(cacheKey);
            if (cached) return cached;
        }

        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );

        const octokit = await this.instanceOctokit(organizationAndTeamData);

        const commits = await octokit.paginate(octokit.pulls.listCommits, {
            owner: this.ownerOf(repository, githubAuthDetail),
            repo: repository?.name,
            sort: 'created',
            direction: 'asc',
            pull_number: prNumber,
        });

        const result = commits
            ?.map((commit) => ({
                sha: commit?.sha,
                created_at: commit?.commit?.author?.date,
                message: commit?.commit?.message,
                author: {
                    id: commit?.author?.id,
                    ...commit?.commit?.author,
                    username: commit?.author?.login,
                },
                parents:
                    commit?.parents
                        ?.map((p) => ({ sha: p?.sha ?? '' }))
                        ?.filter((p) => p.sha) ?? [],
            }))
            ?.sort((a, b) => {
                return (
                    new Date(a?.author?.date).getTime() -
                    new Date(b?.author?.date).getTime()
                );
            });

        if (cacheKey && result && result.length > 0) {
            await this.cacheService.addToCache(
                cacheKey,
                result,
                10 * 60 * 1000, // 10min, same rationale as getFilesByPullRequestId.
            );
        }
        return result;
    }

    async createIssueComment(params: any): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository, prNumber, body } =
                params;

            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            const octokit = await this.instanceOctokit(organizationAndTeamData);

            // Defensive: extract repo name in case fullName (owner/name) is passed
            const repoName = extractRepoName(repository.name);
            const owner = this.ownerOf(repository, githubAuthDetail);

            // A finding that names a file but no line (#2420) goes on that
            // file: a conversation comment has no reply thread, so @kody could
            // not be asked about it. GitHub refusing it keeps the old comment.
            const file = params.suggestion?.relevantFile;
            if (file) {
                const fileComment = await this.createFileLevelComment({
                    octokit,
                    owner,
                    repo: repoName,
                    prNumber,
                    path: file,
                    body,
                });
                if (fileComment) {
                    return fileComment;
                }
            }

            const response = await octokit.issues.createComment({
                owner: this.ownerOf(repository, githubAuthDetail),
                repo: repoName,
                issue_number: prNumber,
                body,
            });

            return response.data;
        } catch (error) {
            // A caller that tells a refused permission apart (the Runtime's PR comment) gets it as its own error, never retried.
            if (
                params.refusal === 'throw' &&
                isCommentPermissionRefusal(error)
            ) {
                this.logger.warn({
                    message:
                        'Comment not created: the token connected to Kodus cannot write comments on this repository',
                    context: GithubService.name,
                    serviceName: 'GithubService createIssueComment',
                    metadata: {
                        organizationId:
                            params.organizationAndTeamData?.organizationId,
                        repository: params.repository?.name,
                        prNumber: params.prNumber,
                    },
                });
                throw new CommentPermissionRefusedError();
            }
            this.logger.error({
                message: 'Error creating the comment:',
                context: GithubService.name,
                serviceName: 'GithubService createIssueComment',
                error: error,
                metadata: {
                    ...params,
                },
            });
            return null;
        }
    }

    /**
     * A review comment on a whole file. Null sends the finding to the
     * conversation: when the PR head cannot be read (nothing was written) or
     * GitHub refuses the comment. A transient failure of the write throws
     * instead, since the comment may exist and a fallback would duplicate it.
     */
    private async createFileLevelComment(params: {
        octokit: Octokit;
        owner: string;
        repo: string;
        prNumber: number;
        path: string;
        body: string;
    }): Promise<any | null> {
        const { octokit, owner, repo, prNumber, path, body } = params;
        const metadata = { repo, prNumber, path };

        let headSha: string;
        try {
            const { data: pullRequest } = await octokit.pulls.get({
                owner,
                repo,
                pull_number: prNumber,
            });
            headSha = pullRequest.head.sha;
        } catch (error) {
            this.logger.warn({
                message: `Could not read the head of PR#${prNumber} for a file-level comment on ${path}; posting it in the conversation`,
                context: GithubService.name,
                error,
                metadata: { ...metadata, status: error?.status },
            });
            return null;
        }

        try {
            const { data } = await octokit.pulls.createReviewComment({
                owner,
                repo,
                pull_number: prNumber,
                commit_id: headSha,
                path: path.replace(/^\/+/, ''),
                subject_type: 'file',
                body,
            });
            return data;
        } catch (error) {
            if (isTransientProviderError(error)) {
                throw error;
            }
            this.logger.warn({
                message: `GitHub refused a file-level comment on ${path} for PR#${prNumber}; posting it in the conversation`,
                context: GithubService.name,
                error,
                metadata: { ...metadata, status: error?.status },
            });
            return null;
        }
    }

    async updateIssueComment(params: any): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository, commentId, body } =
                params;

            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            const octokit = await this.instanceOctokit(organizationAndTeamData);

            const owner = await this.ownerFor(
                repository,
                githubAuthDetail,
                octokit,
            );

            // Defensive: extract repo name in case fullName (owner/name) is passed
            const repoName = extractRepoName(repository?.name);

            await octokit.issues.updateComment({
                owner,
                repo: repoName,
                comment_id: commentId,
                body,
            });
        } catch (error) {
            this.logger.error({
                message: 'Error editing the comment:',
                context: GithubService.name,
                serviceName: 'GithubService updateIssueComment',
                error: error,
                metadata: {
                    ...params,
                },
            });
            throw error;
        }
    }

    async minimizeComment(params: {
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
        try {
            const {
                organizationAndTeamData,
                commentId,
                reason = 'OUTDATED',
            } = params;

            const graphql = await this.instanceGraphQL(organizationAndTeamData);

            const mutation = `
            mutation MinimizeComment($input: MinimizeCommentInput!) {
                minimizeComment(input: $input) {
                    clientMutationId
                    minimizedComment {
                        isMinimized
                        minimizedReason
                        viewerCanMinimize
                    }
                }
            }
        `;

            const response = await graphql(mutation, {
                input: {
                    subjectId: commentId,
                    classifier: reason,
                },
            });

            this.logger.log({
                message: `Successfully minimized comment ${commentId}`,
                context: GithubService.name,
                metadata: {
                    commentId,
                    reason,
                    organizationId: organizationAndTeamData.organizationId,
                    teamId: organizationAndTeamData.teamId,
                },
            });

            return response;
        } catch (error) {
            this.logger.error({
                message: `Error minimizing comment ${params.commentId}:`,
                context: GithubService.name,
                serviceName: 'GithubService minimizeComment',
                error: error,
                metadata: {
                    ...params,
                },
            });
            throw error;
        }
    }

    async markReviewCommentAsResolved(params: any): Promise<any | null> {
        const { organizationAndTeamData, commentId } = params;
        const graphql = await this.instanceGraphQL(organizationAndTeamData);

        const mutation = `
            mutation ResolveReviewThread($input: ResolveReviewThreadInput!) {
                resolveReviewThread(input: $input) {
                    clientMutationId
                    thread {
                        id
                        isResolved
                    }
                }
            }
        `;

        try {
            const response = await graphql(mutation, {
                input: {
                    threadId: commentId,
                },
            });

            return response || null;
        } catch (error) {
            this.logger.error({
                message: 'Error resolving review thread',
                context: GithubService.name,
                serviceName: 'GithubService',
                error: error,
                metadata: {
                    organizationAndTeamData,
                    commentId,
                },
            });
            throw new BadRequestException('Failed to resolve review thread.');
        }
    }

    async findTeamAndOrganizationIdByConfigKey(
        params: any,
    ): Promise<IntegrationConfigEntity | null> {
        try {
            if (!params?.repository) {
                return null;
            }

            // GitHub Enterprise Server numbers repositories per server: with
            // the sending host, only a config on that server takes the event.
            if (params?.host) {
                const repositoryId = String(params.repository.id ?? '');
                const configs =
                    await this.integrationConfigService.findIntegrationConfigWithTeams(
                        IntegrationConfigKey.REPOSITORIES,
                        repositoryId,
                        PlatformType.GITHUB,
                    );
                return (
                    webhookConfigsOfInstance(PlatformType.GITHUB, configs, {
                        host: params.host,
                        repositoryId,
                        repositoryFullName: params.repositoryFullName,
                    })[0] ?? null
                );
            }

            const integrationConfig =
                await this.integrationConfigService.findOne({
                    configKey: IntegrationConfigKey.REPOSITORIES,
                    configValue: [{ id: params?.repository?.id?.toString() }],
                    integration: {
                        status: true,
                        platform: PlatformType.GITHUB,
                    },
                });

            return integrationConfig &&
                integrationConfig?.configValue?.length > 0
                ? integrationConfig
                : null;
        } catch (err) {
            throw new BadRequestException(err);
        }
    }

    async getDefaultBranch(params: any): Promise<string> {
        const { organizationAndTeamData, repository } = params;

        // Cache: default branch changes very rarely (renaming main/master
        // is a manual operation done once per repo lifecycle). Each ECS
        // worker keeps the result for 1h; this kills the ~500+ rate-limit
        // hits/48h we observed on `GET /repos/{owner}/{repo}` while a
        // single worker serves many PRs from the same repo. Memory store,
        // so caches are independent per container — that's fine here, the
        // worst case is each container does one fetch per repo per hour.
        const cacheKey = `gh:default-branch:${connectionCacheScope(organizationAndTeamData)}:${repository?.id ?? repository?.name ?? 'no-repo'}`;
        const cached = await this.cacheService.getFromCache<string>(cacheKey);
        if (cached) {
            return cached;
        }

        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );

        const octokit = await this.instanceOctokit(organizationAndTeamData);

        const response = await octokit.repos.get({
            owner: this.ownerOf(repository, githubAuthDetail),
            repo: repository?.name,
        });

        const defaultBranch = response?.data?.default_branch;
        if (defaultBranch) {
            await this.cacheService.addToCache(
                cacheKey,
                defaultBranch,
                60 * 60 * 1000, // 1h
            );
        }
        return defaultBranch;
    }

    async getPullRequestReviewComment(params: any): Promise<any[]> {
        const { organizationAndTeamData, filters } = params;

        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );

        const octokit = await this.instanceOctokit(organizationAndTeamData);

        const comments = await octokit.paginate(
            octokit.pulls.listReviewComments,
            {
                ...(params.signal && { request: { signal: params.signal } }),
                owner: this.ownerOf(filters?.repository, githubAuthDetail),
                repo: filters?.repository?.name ?? filters?.repository,
                pull_number: filters?.pullRequestNumber,
                per_page: 200,
            },
        );

        return comments;
    }

    async createResponseToComment(params: any): Promise<any | null> {
        const {
            organizationAndTeamData,
            prNumber,
            inReplyToId,
            body,
            repository,
        } = params;

        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );

        const octokit = await this.instanceOctokit(organizationAndTeamData);

        const response = await octokit.pulls.createReplyForReviewComment({
            owner: this.ownerOf(repository, githubAuthDetail),
            repo: repository?.name,
            pull_number: prNumber,
            comment_id: inReplyToId,
            body: body,
        });

        return response.data;
    }

    async updateResponseToComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        commentId: string;
        body: string;
    }): Promise<
        | RestEndpointMethodTypes['pulls']['updateReviewComment']['response']
        | null
    > {
        const {
            organizationAndTeamData,
            repository,
            prNumber,
            commentId,
            body,
        } = params;

        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            const octokit = await this.instanceOctokit(organizationAndTeamData);

            const owner = await this.ownerFor(
                repository,
                githubAuthDetail,
                octokit,
            );

            const updated = await octokit.pulls.updateReviewComment({
                owner,
                repo: repository?.name,
                comment_id: Number(commentId),
                body,
            });

            return updated;
        } catch (error) {
            this.logger.error({
                message: `Error updating review comment for PR#${prNumber}`,
                context: GithubService.name,
                error: error,
                metadata: {
                    ...params,
                },
            });

            return null;
        }
    }

    async getPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<PullRequest | null> {
        const { organizationAndTeamData, repository, prNumber } = params;

        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            const octokit = await this.instanceOctokit(organizationAndTeamData);

            const response = await octokit.pulls.get({
                owner: this.ownerOf(repository, githubAuthDetail), // Name of the organization or user
                repo: repository.name, // Repository name
                pull_number: prNumber, // Pull Request ID
            });

            if (!response || !response.data) {
                return null;
            }

            return this.transformPullRequest(
                response.data,
                organizationAndTeamData,
            );
        } catch (error) {
            this.logger.error({
                message: `Error retrieving pull request details for PR#${prNumber}`,
                context: GithubService.name,
                error,
                metadata: {
                    ...params,
                },
            });

            return null;
        }
    }

    /**
     * Makes sure every selected repository has the Kodus hook (token mode;
     * the GitHub App delivers through its app-level hook) and records the
     * repositories that could not get one.
     */
    async createPullRequestWebhook(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        integrationId?: string;
    }) {
        const { organizationAndTeamData } = params;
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

        if (result.managedByApp) {
            return;
        }

        const integrationId =
            params.integrationId ??
            (
                await this.integrationService.findOne({
                    organization: {
                        uuid: organizationAndTeamData.organizationId,
                    },
                    team: { uuid: organizationAndTeamData.teamId },
                    ...connectionScope(organizationAndTeamData),
                    platform: PlatformType.GITHUB,
                })
            )?.uuid;

        if (integrationId) {
            await recordWebhookSetupOutcome(this.integrationConfigService, {
                organizationAndTeamData,
                integrationId,
                startedAt,
                result,
            });
        }

        // Every selected repository's hook now carries its secret, so
        // unsigned deliveries for this integration can be refused.
        if (integrationId && webhookSetupReachedEveryRepository(result)) {
            await this.authIntegrationService.markWebhooksSigned(integrationId);
        }
    }

    async ensureRepositoryWebhooks(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositories: Repositories[];
    }): Promise<WebhookSetupResult> {
        const { organizationAndTeamData, repositories = [] } = params;
        const labels = {
            provider: 'GitHub',
            permissionHint:
                'The token needs read and write access to repository webhooks (admin:repo_hook, or "Webhooks: Read and write" on a fine-grained token).',
        };

        if (!repositories.length) {
            return { configured: [], failed: {}, notAttempted: [] };
        }

        let octokit: any;
        let webhookUrl: string | undefined;
        let host: string | undefined;
        let signExisting = false;

        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            if (githubAuthDetail?.authMode !== AuthMode.TOKEN) {
                return {
                    configured: repositories.map((repo) => String(repo.id)),
                    failed: {},
                    notAttempted: [],
                    managedByApp: true,
                };
            }

            host = githubAuthDetail?.host;
            signExisting = signsExistingWebhooks(githubAuthDetail);
            webhookUrl = this.getGithubWebhookUrl();

            if (!webhookUrl) {
                throw new Error(
                    'The GitHub webhook URL is not configured (API_GITHUB_CODE_MANAGEMENT_WEBHOOK)',
                );
            }

            octokit = await this.instanceOctokit(organizationAndTeamData);
        } catch (error) {
            this.logger.error({
                message: 'Could not start GitHub webhook setup',
                context: GithubService.name,
                error,
                metadata: {
                    organizationAndTeamData,
                    repositoryCount: repositories.length,
                },
            });
            return failWebhookSetupForAll(repositories, error, labels);
        }

        let fallbackOwner: string | undefined;
        const ownerOf = async (repo: Repositories): Promise<string> => {
            // The hook lives under the REPO's namespace, not the integration
            // account's: a personal token's own login 404s on every
            // repository the account only collaborates on.
            const recorded = GithubService.recordedOwnerOf(repo);
            if (recorded) {
                return recorded;
            }
            fallbackOwner ??= await this.getCorrectOwner(
                await this.getGithubAuthDetails(organizationAndTeamData),
                octokit,
            );
            return fallbackOwner;
        };

        const events = [
            'push',
            'pull_request',
            'issue_comment',
            'pull_request_review_comment',
            'pull_request_review',
        ];

        let unsigned = 0;
        const setup = await runWebhookSetup(
            repositories,
            async (repo) => {
                const owner = await ownerOf(repo);
                const { data: webhooks } = await octokit.repos.listWebhooks({
                    owner,
                    repo: repo.name,
                });

                const existing = (webhooks ?? []).find(
                    (webhook: any) => webhook?.config?.url === webhookUrl,
                );

                const secret = deriveWebhookSecret({
                    platformType: PlatformType.GITHUB,
                    host,
                    repositoryId: repo.id,
                });

                if (existing) {
                    if (signExisting) {
                        // GitHub never returns a hook's secret, so a hook that
                        // may predate it is updated rather than compared
                        // first. GitHub replaces the whole config, so what
                        // the hook already had is kept.
                        await octokit.repos.updateWebhook({
                            owner,
                            repo: repo.name,
                            hook_id: existing.id,
                            config: {
                                url: webhookUrl,
                                content_type:
                                    existing.config?.content_type ?? 'json',
                                insecure_ssl:
                                    existing.config?.insecure_ssl ?? '0',
                                secret,
                            },
                            events: [
                                ...new Set([
                                    ...events,
                                    ...(existing.events ?? []),
                                ]),
                            ],
                            active: true,
                        });
                        return;
                    }

                    unsigned += 1;
                    const missingEvents = Array.isArray(existing.events)
                        ? events.filter((e) => !existing.events.includes(e))
                        : [];

                    if (existing.active === false || missingEvents.length) {
                        await octokit.repos.updateWebhook({
                            owner,
                            repo: repo.name,
                            hook_id: existing.id,
                            events,
                            active: true,
                        });
                    }
                    return;
                }

                const response = await octokit.repos.createWebhook({
                    owner,
                    repo: repo.name,
                    config: {
                        url: webhookUrl,
                        content_type: 'json',
                        insecure_ssl: '0',
                        secret,
                    },
                    events,
                    active: true,
                });

                this.logger.log({
                    message: 'GitHub webhook created',
                    context: GithubService.name,
                    metadata: {
                        organizationAndTeamData,
                        owner,
                        repositoryId: repo.id,
                        webhookId: response?.data?.id,
                    },
                });
            },
            labels,
        );

        const result = unsigned ? { ...setup, unsigned } : setup;

        this.logger.log({
            message: 'GitHub webhook setup finished',
            context: GithubService.name,
            metadata: {
                organizationAndTeamData,
                configured: result.configured.length,
                failed: Object.keys(result.failed).length,
                notAttempted: result.notAttempted.length,
            },
        });

        return result;
    }

    private getGithubWebhookUrl(): string | undefined {
        return this.configService.get<string>(
            'API_GITHUB_CODE_MANAGEMENT_WEBHOOK',
        );
    }

    async countReactions(params: any) {
        const { comments, pr } = params;
        const githubAuthDetail = await this.getGithubAuthDetails(
            params.organizationAndTeamData,
        );
        // addThumbsReactions seeds review comments only, never issue comments.
        const seeded =
            !params.prLevel && githubAuthDetail?.authMode === 'oauth';

        return comments
            .filter((comment) => {
                if (params.prLevel)
                    return (
                        Number.isInteger(comment.reactions?.['+1']) &&
                        Number.isInteger(comment.reactions?.['-1'])
                    );
                if (!seeded) return comment.reactions.total_count > 0;

                const adjustedThumbsUp =
                    comment.reactions[GitHubReaction.THUMBS_UP] - 1;
                const adjustedThumbsDown =
                    comment.reactions[GitHubReaction.THUMBS_DOWN] - 1;
                return adjustedThumbsUp > 0 || adjustedThumbsDown > 0;
            })
            .map((comment) => ({
                reactions: {
                    thumbsUp: seeded
                        ? Math.max(
                              0,
                              comment.reactions[GitHubReaction.THUMBS_UP] - 1,
                          )
                        : comment.reactions[GitHubReaction.THUMBS_UP],
                    thumbsDown: seeded
                        ? Math.max(
                              0,
                              comment.reactions[GitHubReaction.THUMBS_DOWN] - 1,
                          )
                        : comment.reactions[GitHubReaction.THUMBS_DOWN],
                },
                comment: {
                    id: comment.id,
                    body: comment.body,
                    pull_request_review_id: comment.pull_request_review_id,
                },
                pullRequest: {
                    id: pr.id,
                    number: pr.pull_number,
                    repository: {
                        id: pr.repository_id,
                        fullName:
                            typeof pr.repository === 'string'
                                ? pr.repository
                                : (pr.repository?.fullName ??
                                  pr.repository?.name),
                    },
                },
            }));
    }

    async getRepositoryAllFiles(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: {
            id: string;
            name: string;
        };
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
                repository,
                organizationAndTeamData,
                filters = {},
            } = params;

            if (!repository?.name) {
                this.logger.warn({
                    message: 'Repository name is required.',
                    context: GithubService.name,
                    metadata: params,
                });

                return listingFailed(
                    params.throwOnError,
                    'Repository name is required',
                );
            }

            const authDetails = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            if (!authDetails) {
                this.logger.warn({
                    message: 'GitHub authentication details not found.',
                    context: GithubService.name,
                    metadata: params,
                });

                return listingFailed(
                    params.throwOnError,
                    'GitHub authentication details not found',
                );
            }

            const octokit = await this.instanceOctokit(organizationAndTeamData);
            const owner = await this.ownerFor(repository, authDetails, octokit);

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
                        message: 'Default branch not found.',
                        context: GithubService.name,
                        metadata: params,
                    });

                    return listingFailed(
                        params.throwOnError,
                        'Default branch not found',
                    );
                }
            }

            const { data: tree } = await octokit.rest.git.getTree({
                owner,
                repo: repository.name,
                tree_sha: branch,
                recursive: 'true',
            });

            if (!tree.tree) {
                this.logger.warn({
                    message: 'No files found in the repository tree.',
                    context: GithubService.name,
                    metadata: params,
                });

                return [];
            }

            if (tree.truncated) {
                this.logger.warn({
                    message:
                        'GitHub cut the repository tree; the listing is incomplete',
                    context: GithubService.name,
                    metadata: {
                        organizationId: organizationAndTeamData?.organizationId,
                        teamId: organizationAndTeamData?.teamId,
                        repositoryId: repository.id,
                        branch,
                        entries: tree.tree.length,
                    },
                });
            }

            const files = tree.tree
                .filter((item) => item.type === 'blob')
                .map((item) => this.transformRepositoryFile(item));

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
                context: GithubService.name,
                metadata: {
                    organizationAndTeamData,
                    repository: repository.name,
                    branch,
                    filePatterns,
                    excludePatterns,
                    maxFiles,
                },
            });

            return filteredFiles;
        } catch (error) {
            this.logger.error({
                message: 'Failed to get repository files',
                context: 'GithubService',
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

    async getRepositoryAllFilesWithContent(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: {
            id: string;
            name: string;
        };
        filters?: {
            branch?: string;
            filePatterns?: string[];
            excludePatterns?: string[];
            maxFiles?: number;
        };
    }): Promise<RepositoryFileWithContent[]> {
        try {
            const {
                organizationAndTeamData,
                repository,
                filters = {},
            } = params;

            if (!repository?.name) {
                this.logger.warn({
                    message: 'Repository name is required.',
                    context: GithubService.name,
                    metadata: params,
                });

                return [];
            }

            const authDetails = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            if (!authDetails) {
                this.logger.warn({
                    message: 'GitHub authentication details not found.',
                    context: GithubService.name,
                    metadata: params,
                });

                return [];
            }

            const octokit = await this.instanceOctokit(organizationAndTeamData);
            const owner = await this.ownerFor(repository, authDetails, octokit);

            let { branch } = filters ?? {};

            if (!branch || branch.length === 0) {
                branch = await this.getDefaultBranch({
                    organizationAndTeamData,
                    repository,
                });

                if (!branch) {
                    this.logger.warn({
                        message: 'Default branch not found.',
                        context: GithubService.name,
                        metadata: params,
                    });

                    return [];
                }
            }

            const files = await this.getRepositoryAllFiles({
                ...params,
                filters: { ...filters, branch },
            });

            if (!files || files.length === 0) {
                this.logger.warn({
                    message: 'No files found in the repository.',
                    context: GithubService.name,
                    metadata: params,
                });

                return [];
            }

            const promises = files.map((file) =>
                this.getFileWithContent({
                    file,
                    octokit,
                    owner,
                    repo: repository.name,
                    branch,
                }),
            );

            const filesWithContent = await Promise.all(promises);

            return filesWithContent;
        } catch (error) {
            this.logger.error({
                message: 'Failed to get repository files with content',
                context: 'GithubService',
                error: error.message,
                metadata: params,
            });

            return [];
        }
    }

    private async getFileWithContent(params: {
        file: RepositoryFile;
        octokit: Octokit;
        owner: string;
        repo: string;
        branch: string;
    }): Promise<RepositoryFileWithContent> {
        const { file, octokit, owner, repo, branch } = params;

        const fileWithContent = {
            ...file,
            content: null as string | null,
        };

        const cacheKey = `gh:contents:${owner}/${repo}@${branch}:${file.path}`;
        const cached = await this.cacheService.getFromCache<string | null>(
            cacheKey,
        );
        if (cached !== undefined && cached !== null) {
            fileWithContent.content = cached;
            return fileWithContent;
        }

        try {
            const { data } = await octokit.rest.repos.getContent({
                owner,
                repo,
                path: file.path,
                ref: branch,
            });

            if ('content' in data) {
                fileWithContent.content = Buffer.from(
                    data.content,
                    'base64',
                ).toString('utf-8');
                await this.cacheService.addToCache(
                    cacheKey,
                    fileWithContent.content,
                    5 * 60 * 1000,
                );
            }
        } catch (error) {
            this.logger.error({
                message: `Failed to get content for file ${file.path}`,
                context: GithubService.name,
                error: error.message,
                metadata: { file, owner, repo, branch },
            });
        }

        return fileWithContent;
    }

    async mergePullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        prNumber: number;
        repository: { id: string; name: string };
    }) {
        try {
            const { organizationAndTeamData, prNumber, repository } = params;

            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            const octokit = await this.instanceOctokit(organizationAndTeamData);

            await octokit.rest.pulls.merge({
                owner: this.ownerOf(repository, githubAuthDetail),
                repo: repository.name,
                pull_number: prNumber,
            });

            this.logger.log({
                message: `Merged pull request #${prNumber}`,
                context: GithubService.name,
                serviceName: 'GithubService mergePullRequest',
                metadata: params,
            });
        } catch (error) {
            this.logger.error({
                message: `Error to merge pull request #${params.prNumber}`,
                context: GithubService.name,
                serviceName: 'GithubService mergePullRequest',
                error: error.message,
                metadata: params,
            });
            throw error;
        }
    }

    async updateHumanReviewLabel(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        name: string;
        add: boolean;
        evaluatedAt?: Date;
    }): Promise<void | 'dismissed'> {
        const auth = await this.getGithubAuthDetails(
            params.organizationAndTeamData,
        );
        const client = await this.instanceOctokit(
            params.organizationAndTeamData,
            auth,
        );
        const issue = {
            owner: this.ownerOf(params.repository, auth),
            repo: params.repository.name,
            issue_number: params.prNumber,
        };
        if (!params.add || params.evaluatedAt) {
            const events = await client.paginate(
                client.rest.issues.listEventsForTimeline,
                { ...issue, per_page: 100 },
            );
            const last = events
                .reverse()
                .find(
                    (event) =>
                        (event.event === 'labeled' ||
                            event.event === 'unlabeled') &&
                        'label' in event &&
                        event.label?.name?.toLowerCase() ===
                            params.name.toLowerCase(),
                );
            if (
                params.add &&
                last?.event === 'unlabeled' &&
                'created_at' in last &&
                new Date(last.created_at).getTime() >=
                    Math.floor(params.evaluatedAt.getTime() / 1000) * 1000
            ) {
                if (!('actor' in last) || !last.actor)
                    throw new Error('Label attribution unavailable');
                if (
                    !this.isViewer(
                        await this.getViewer(
                            params.organizationAndTeamData,
                            auth,
                        ),
                        last.actor,
                    )
                )
                    return 'dismissed';
            }
            if (!params.add) {
                if (
                    !last ||
                    last.event !== 'labeled' ||
                    !('actor' in last) ||
                    !last.actor
                )
                    throw new Error('Label attribution unavailable');
                const viewer = await this.getViewer(
                    params.organizationAndTeamData,
                    auth,
                );
                if (!this.isViewer(viewer, last.actor)) return;
            }
        }
        if (params.add) {
            const definition = {
                owner: issue.owner,
                repo: issue.repo,
                name: params.name,
            };
            try {
                await client.rest.issues.getLabel(definition);
            } catch (error) {
                if (error?.status !== 404) throw error;
                try {
                    await client.rest.issues.createLabel({
                        ...definition,
                        color: 'd4c5f9',
                    });
                } catch (creationError) {
                    // Another PR in the repository can create this label concurrently.
                    if (creationError?.status !== 422) throw creationError;
                    await client.rest.issues.getLabel(definition);
                }
            }
            await client.rest.issues.addLabels({
                ...issue,
                labels: [params.name],
            });
        } else {
            // A reservation predates the GitHub write. The timeline distinguishes
            // our addition from a person who added the same label in that gap.
            await client.rest.issues.removeLabel({
                ...issue,
                name: params.name,
            });
        }
    }

    async getReviewStatusByPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<PullRequestReviewState | null> {
        const { organizationAndTeamData, repository, prNumber } = params;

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
                context: GithubService.name,
                serviceName: 'GithubService getReviewStatusByPullRequest',
                metadata: {
                    repository: params.repository,
                    prNumber: params.prNumber,
                },
            });
            return null;
        }

        const githubAuth = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );

        const octokit = await this.instanceOctokit(
            organizationAndTeamData,
            githubAuth,
        );

        const viewer = await this.getViewer(
            organizationAndTeamData,
            githubAuth,
        );

        const allReviews = await octokit.paginate(
            octokit.rest.pulls.listReviews,
            {
                owner: this.ownerOf(repository, githubAuth),
                repo: repository.name,
                pull_number: prNumber,
                per_page: 100,
            },
        );

        if (!allReviews?.length) {
            return PullRequestReviewState.NONE;
        }

        const myReviews = allReviews
            ?.filter((review) => this.isViewer(viewer, review?.user))
            ?.sort(
                (a, b) =>
                    new Date(a.submitted_at).getTime() -
                    new Date(b.submitted_at).getTime(),
            );

        if (!myReviews?.length) {
            return PullRequestReviewState.NONE;
        }

        // A comment review does not undo an approval on GitHub, so Kody's
        // state is its latest approval, change request or dismissal.
        const lastReview =
            myReviews
                .filter((review) =>
                    ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(
                        review.state,
                    ),
                )
                .at(-1) ?? myReviews.at(-1);

        switch (lastReview?.state) {
            case 'APPROVED':
                return PullRequestReviewState.APPROVED;
            case 'CHANGES_REQUESTED':
                return PullRequestReviewState.CHANGES_REQUESTED;
            case 'COMMENTED':
                return PullRequestReviewState.COMMENTED;
            case 'DISMISSED':
                return PullRequestReviewState.DISMISSED;
            case 'PENDING':
                return PullRequestReviewState.PENDING;
            default:
                return null;
        }
    }

    /** Whether GitHub took Kody's approval away on its own (#3101). */
    async getOwnApprovalState(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<OwnApprovalState | null> {
        const { organizationAndTeamData, repository, prNumber } = params;
        if (!repository?.name || !repository.id || !prNumber) return null;
        try {
            const githubAuth = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );
            const octokit = await this.instanceOctokit(
                organizationAndTeamData,
                githubAuth,
            );
            const viewer = await this.getViewer(
                organizationAndTeamData,
                githubAuth,
            );
            const target = {
                owner: this.ownerOf(repository, githubAuth),
                repo: repository.name,
            };
            const reviews = await octokit.paginate(
                octokit.rest.pulls.listReviews,
                { ...target, pull_number: prNumber, per_page: 100 },
            );
            return await githubOwnApprovalState({
                ownReviews: reviews.filter((review) =>
                    this.isViewer(viewer, review.user),
                ),
                loadDismissals: () =>
                    octokit.paginate(
                        octokit.rest.issues.listEventsForTimeline,
                        { ...target, issue_number: prNumber, per_page: 100 },
                    ) as Promise<any[]>,
            });
        } catch (error) {
            this.logger.warn({
                message: `Could not read Kody's approval history on PR#${prNumber}`,
                context: GithubService.name,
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

    async dismissOwnPullRequestApprovals(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        reason: string;
    }): Promise<number> {
        return this.dismissOwnReviews(
            params,
            'APPROVED',
            'Kody held automatic approval after a new review.',
        );
    }

    async isOwnAccount(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        account: HostAccount;
    }): Promise<boolean> {
        const githubAuth = await this.getGithubAuthDetails(
            params.organizationAndTeamData,
        );
        // Installed as an App, Kody is a bot account: a person is never it,
        // and telling so must not cost a GitHub call per review request.
        if (
            githubAuth?.authMode === AuthMode.OAUTH &&
            githubAuth.installationId &&
            params.account.type !== 'Bot'
        ) {
            return false;
        }
        return this.isViewer(
            await this.getViewer(params.organizationAndTeamData, githubAuth),
            params.account,
        );
    }

    /** The account Kody acts as with this integration's credentials. */
    private async getViewer(
        organizationAndTeamData: OrganizationAndTeamData,
        githubAuth?: GithubAuthDetail,
    ): Promise<{ login: string; id: string }> {
        const graphQLWithAuth = await this.instanceGraphQL(
            organizationAndTeamData,
            githubAuth,
        );
        const identity: { viewer: { login: string; id: string } } =
            await graphQLWithAuth('query { viewer { login id } }');
        return identity.viewer;
    }

    /** Login and node id together: a login alone can be another account. */
    private isViewer(
        viewer: { login: string; id: string },
        account?: { login?: string; node_id?: string } | null,
    ): boolean {
        return (
            !!account &&
            account.login === viewer?.login &&
            account.node_id === viewer?.id
        );
    }

    async dismissOwnPullRequestChangeRequests(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        reason: string;
    }): Promise<number> {
        return this.dismissOwnReviews(
            params,
            'CHANGES_REQUESTED',
            params.reason,
        );
    }

    /**
     * Dismisses the reviews Kody itself left in `state`. A dismissed review
     * reads back as `DISMISSED`, so a second call finds nothing to do.
     */
    private async dismissOwnReviews(
        params: {
            organizationAndTeamData: OrganizationAndTeamData;
            repository: Partial<Repository>;
            prNumber: number;
        },
        state: 'APPROVED' | 'CHANGES_REQUESTED',
        message: string,
    ): Promise<number> {
        const { organizationAndTeamData, repository, prNumber } = params;
        const label = state === 'APPROVED' ? 'approval' : 'change request';
        if (!repository?.name || !repository.id || !prNumber) {
            throw new Error(
                `Repository and PR number are required to dismiss ${label}`,
            );
        }
        const githubAuth = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );
        const octokit = await this.instanceOctokit(
            organizationAndTeamData,
            githubAuth,
        );
        const viewer = await this.getViewer(
            organizationAndTeamData,
            githubAuth,
        );
        const reviews = await octokit.paginate(octokit.rest.pulls.listReviews, {
            owner: this.ownerOf(repository, githubAuth),
            repo: repository.name,
            pull_number: prNumber,
            per_page: 100,
        });
        const ownReviews = reviews.filter(
            (review) =>
                review.state === state && this.isViewer(viewer, review.user),
        );
        for (const review of ownReviews) {
            const reviewId = review.id;
            const timeoutMs = 15_000;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            try {
                await runWithBoundedTimeout(
                    octokit.rest.pulls.dismissReview({
                        owner: this.ownerOf(repository, githubAuth),
                        repo: repository.name,
                        pull_number: prNumber,
                        review_id: reviewId,
                        message,
                        request: { signal: controller.signal },
                    }),
                    timeoutMs,
                    `GitHub ${label} dismissal review=${reviewId}`,
                );
            } catch (error) {
                this.logger.warn({
                    message: `GitHub ${label} dismissal failed; review state is unverified`,
                    context: GithubService.name,
                    error,
                    metadata: {
                        organizationId: organizationAndTeamData.organizationId,
                        teamId: organizationAndTeamData.teamId,
                        repositoryId: repository.id,
                        prNumber,
                        reviewId,
                        state,
                        timeoutMs,
                    },
                });
                throw error;
            } finally {
                clearTimeout(timer);
            }
        }
        return ownReviews.length;
    }

    async checkIfPullRequestShouldBeApproved(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        prNumber: number;
        repository: { id: string; name: string };
    }): Promise<any | null> {
        const { organizationAndTeamData, prNumber, repository } = params;

        const reviewStatus = await this.getReviewStatusByPullRequest({
            organizationAndTeamData,
            repository,
            prNumber,
        });

        if (reviewStatus === PullRequestReviewState.APPROVED) {
            this.logger.log({
                message: `PR#${prNumber} already approved`,
                context: GithubService.name,
                serviceName:
                    'GithubService - checkIfPullRequestShouldBeApproved',
                metadata: {
                    organizationAndTeamData,
                    prNumber,
                    repository: {
                        name: repository.name,
                        id: repository.id,
                    },
                },
            });

            return;
        }

        this.logger.log({
            message: `Approving PR#${prNumber}`,
            context: GithubService.name,
            serviceName: 'GithubService - approvePullRequest',
            metadata: {
                organizationAndTeamData,
                prNumber,
                repository: {
                    name: repository.name,
                    id: repository.id,
                },
            },
        });

        await this.approvePullRequest({
            organizationAndTeamData,
            prNumber,
            repository,
        });
    }

    async approvePullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        prNumber: number;
        repository: { id: string; name: string };
        headSha?: string;
    }) {
        try {
            const { organizationAndTeamData, prNumber, repository } = params;

            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            const octokit = await this.instanceOctokit(organizationAndTeamData);

            await octokit.rest.pulls.createReview({
                owner: this.ownerOf(repository, githubAuthDetail),
                repo: repository.name,
                pull_number: prNumber,
                event: 'APPROVE',
                ...(params.headSha ? { commit_id: params.headSha } : {}),
            });

            this.logger.log({
                message: `Approved pull request #${prNumber}`,
                context: GithubService.name,
                serviceName: 'GithubService approvePullRequest',
                metadata: params,
            });
        } catch (error) {
            this.logger.error({
                message: `Error to approve pull request #${params.prNumber}`,
                context: GithubService.name,
                serviceName: 'GithubService approvePullRequest',
                error: error.message,
                metadata: params,
            });
            throw error;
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
            const githubAuthDetail: any = await this.getGithubAuthDetails(
                params.organizationAndTeamData,
            );

            // getGithubAuthDetails always returns a truthy object (it spreads
            // the lookup and defaults authMode), so a plain `!githubAuthDetail`
            // check never fires for an org with no GitHub integration. Assert
            // on the auth material instead: without it we would build a
            // github.com URL with an empty token and let the caller clone from
            // the wrong host (#1541).
            if (
                !githubAuthDetail?.authToken &&
                !githubAuthDetail?.installationId
            ) {
                throw new BadRequestException('Instalation not found');
            }

            let installationAuthentication: GitHubAuthResponse;

            if (
                githubAuthDetail.authMode === AuthMode.OAUTH &&
                'installationId' in githubAuthDetail
            ) {
                installationAuthentication =
                    await this.getInstallationAuthentication(
                        githubAuthDetail.installationId,
                    );
            }

            const fullGithubUrl = `${this.getGithubWebBaseUrl(githubAuthDetail.host)}/${params?.repository?.fullName}`;

            return {
                organizationId: params?.organizationAndTeamData?.organizationId,
                repositoryId: params?.repository?.id,
                repositoryName: params?.repository?.name,
                url: fullGithubUrl,
                branch: params?.repository?.defaultBranch,
                provider: PlatformType.GITHUB,
                auth: {
                    type: githubAuthDetail.authMode,
                    org: githubAuthDetail.org,
                    token: installationAuthentication
                        ? installationAuthentication.token
                        : decrypt(githubAuthDetail.authToken),
                },
            };
        } catch (error) {
            this.logger.error({
                message: `Failed to clone repository ${params?.repository?.fullName} from Github`,
                context: 'GithubService',
                error: error.message,
                metadata: params,
            });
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

            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            const octokit = await this.instanceOctokit(organizationAndTeamData);

            const listOfCriticalIssues = this.getListOfCriticalIssues({
                criticalComments,
                orgName: this.ownerOf(repository, githubAuthDetail),
                repository,
                prNumber,
                githubHost: githubAuthDetail.host,
            });

            const requestChangeBodyTitle =
                '# Found critical issues please review the requested changes';

            const formattedBody = withChangeRequestExitNote(
                `${requestChangeBodyTitle}\n\n${listOfCriticalIssues}`,
            );

            await octokit.rest.pulls.createReview({
                owner: this.ownerOf(repository, githubAuthDetail),
                repo: repository.name,
                pull_number: prNumber,
                event: 'REQUEST_CHANGES',
                body: formattedBody,
            });

            this.logger.log({
                message: `Changed status to requested changes on pull request #${prNumber}`,
                context: GithubService.name,
                serviceName: 'GithubService requestChangesPullRequest',
                metadata: params,
            });
        } catch (error) {
            this.logger.error({
                message: `Error to change status to request changes on pull request #${params.prNumber}`,
                context: GithubService.name,
                serviceName: 'GithubService requestChangesPullRequest',
                error: error.message,
                metadata: params,
            });
            throw error;
        }
    }

    getListOfCriticalIssues(params: {
        criticalComments: CommentResult[];
        orgName: string;
        repository: Partial<IRepository>;
        prNumber: number;
        githubHost?: string;
    }): string {
        const { criticalComments, orgName, prNumber, repository, githubHost } =
            params;

        const criticalIssuesSummaryArray =
            this.getCriticalIssuesSummaryArray(criticalComments);

        const listOfCriticalIssues = criticalIssuesSummaryArray
            .map((criticalIssue) => {
                const commentId = criticalIssue.id;
                const summary = criticalIssue.oneSentenceSummary;

                const link =
                    !orgName || !repository?.name || !prNumber || !commentId
                        ? ''
                        : `${this.getGithubWebBaseUrl(githubHost)}/${orgName}/${repository.name}/pull/${prNumber}#discussion_r${commentId}`;

                const formattedItem = commentId
                    ? `- [${summary}](${link})`
                    : `- ${summary}`;

                return formattedItem.trim();
            })
            .join('\n');

        return listOfCriticalIssues;
    }

    getCriticalIssuesSummaryArray(
        criticalComments: CommentResult[],
    ): OneSentenceSummaryItem[] {
        const criticalIssuesSummaryArray: OneSentenceSummaryItem[] =
            criticalComments.map((comment) => {
                return {
                    // Both `codeReviewFeedbackData` and `suggestion` are
                    // declared optional on their own types (a comment whose
                    // GitHub post failed has no feedback data yet), and
                    // OneSentenceSummaryItem.id is itself optional — the
                    // caller (getListOfCriticalIssues) already renders a
                    // linkless bullet when id is missing. Accessing these
                    // without `?.` crashed the whole "request changes"
                    // stage instead of degrading to that existing fallback
                    // (prod, 2026-09-17: 10 occurrences).
                    id: comment.codeReviewFeedbackData?.commentId,
                    oneSentenceSummary:
                        comment.comment.suggestion?.oneSentenceSummary ?? '',
                };
            });

        return criticalIssuesSummaryArray;
    }

    async getAllCommentsInPullRequest(params: {
        signal?: AbortSignal;
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
        failOnError?: boolean;
    }) {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;

            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            const octokit = await this.instanceOctokit(organizationAndTeamData);

            const comments = await octokit.paginate(
                octokit.issues.listComments,
                {
                    ...(params.signal && {
                        request: { signal: params.signal },
                    }),
                    owner: this.ownerOf(repository, githubAuthDetail),
                    repo: repository.name,
                    issue_number: prNumber,
                },
            );

            return comments;
        } catch (error) {
            this.logger.error({
                message: 'Error to get all comments in pull request',
                context: GithubService.name,
                serviceName: 'GithubService getAllCommentsInPullRequest',
                error: error.message,
                metadata: params,
            });
            if (params.failOnError) throw error;
            return [];
        }
    }
    async getUserByUsername(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        username: string;
    }): Promise<any> {
        const { organizationAndTeamData, username } = params;

        const cacheKey = `gh:user:${connectionCacheScope(organizationAndTeamData)}:${username.toLowerCase()}`;
        const cached = await this.cacheService.getFromCache<any | null>(
            cacheKey,
        );
        if (cached !== null && cached !== undefined) {
            return cached;
        }

        try {
            const octokit = await this.instanceOctokit(organizationAndTeamData);

            const userResponse = await octokit.rest.users.getByUsername({
                username: username,
            });

            const userData = userResponse.data;

            // 24h TTL. User identity (login, name, email) changes rarely
            // — and when it does, our save flow doesn't depend on
            // realtime freshness. A long TTL lets follow-up saves of
            // the same PR (webhook handler + pipeline-internal save)
            // hit cache instead of refetching 4× per review.
            await this.cacheService.addToCache(
                cacheKey,
                userData,
                24 * 60 * 60 * 1000,
            );

            return userData;
        } catch (error) {
            if (error?.response?.status === 404) {
                // 24h null-cache: a deleted/nonexistent GitHub user
                // doesn't reappear within a working day, and a cached
                // null saves the round-trip when a stale reviewer is
                // referenced repeatedly across saves.
                await this.cacheService.addToCache(
                    cacheKey,
                    null,
                    24 * 60 * 60 * 1000,
                );
                this.logger.warn({
                    message: `Github user not found: ${username}`,
                    context: GithubService.name,
                    metadata: { username, organizationAndTeamData },
                });
                return null;
            }

            this.logger.error({
                message: `Error fetching user data for username: ${params.username}`,
                context: GithubService.name,
                serviceName: 'GithubService getUserByUsername',
                error: error.message,
                metadata: params,
            });
            throw error;
        }
    }

    // Batch-fetch many users in a single GraphQL request using login
    // aliases. Reads from the same Redis cache as `getUserByUsername`
    // (key `gh:user:{orgId}:{connection}:{login}`), so an entry warmed by either
    // path is reused by both. Designed to be called as a pre-flight
    // before extractUser/extractUsers fans out per-user, eliminating
    // the N parallel REST round-trips during PR saves.
    //
    // Failure mode is opportunistic: on any GraphQL error this method
    // logs and returns whatever it has so far. Callers proceed to
    // their per-user REST path; uncached users pay the original cost.
    public async getUsersByUsername(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        usernames: string[];
    }): Promise<Map<string, any>> {
        const { organizationAndTeamData, usernames } = params;
        const result = new Map<string, any>();

        if (!usernames?.length) return result;

        // Dedupe & normalize. GitHub usernames are case-insensitive.
        const normalized = Array.from(
            new Set(
                usernames
                    .filter((u) => typeof u === 'string' && u.length > 0)
                    .map((u) => u.toLowerCase()),
            ),
        );

        const makeCacheKey = (login: string) =>
            `gh:user:${connectionCacheScope(organizationAndTeamData)}:${login}`;

        // 1. Cache lookup. Matches existing getUserByUsername semantics:
        //    cached null falls through to refetch (the function reads
        //    it as "absent"), so we re-batch nulls. With the 24h TTL
        //    that's still much cheaper than the original 10min churn.
        const misses: string[] = [];
        for (const login of normalized) {
            const cached = await this.cacheService.getFromCache<any | null>(
                makeCacheKey(login),
            );
            if (cached !== null && cached !== undefined) {
                result.set(login, cached);
            } else {
                misses.push(login);
            }
        }

        if (misses.length === 0) return result;

        // 2. GraphQL batch fetch. Aliases u0..uN; GitHub allows up to
        //    ~100 in one query but we cap at 50 to stay consistent with
        //    the file-content batch (smaller payload, less blast radius
        //    on transient errors).
        const BATCH_SIZE = 50;
        let graphqlClient: any;
        try {
            graphqlClient = await this.instanceGraphQL(organizationAndTeamData);
        } catch (err) {
            this.logger.warn({
                message:
                    'instanceGraphQL failed for getUsersByUsername — skipping batch (caller falls back to per-user REST)',
                context: GithubService.name,
                error: err,
                metadata: { organizationAndTeamData },
            });
            return result;
        }

        for (let i = 0; i < misses.length; i += BATCH_SIZE) {
            const batch = misses.slice(i, i + BATCH_SIZE);
            const varDefs: string[] = [];
            const fields: string[] = [];
            const variables: Record<string, any> = {};

            batch.forEach((login, idx) => {
                varDefs.push(`$u${idx}: String!`);
                fields.push(
                    `u${idx}: user(login: $u${idx}) { login databaseId name email }`,
                );
                variables[`u${idx}`] = login;
            });

            const query = `
                query(${varDefs.join(', ')}) {
                    ${fields.join('\n                    ')}
                }
            `;

            try {
                const response: any = await graphqlClient(query, variables);

                for (let j = 0; j < batch.length; j++) {
                    const login = batch[j];
                    const gqlUser = response?.[`u${j}`];
                    const cacheKey = makeCacheKey(login);

                    if (gqlUser) {
                        // Map GraphQL shape → REST-like minimal shape
                        // so downstream consumers (`extractUser` reads
                        // `.email`, `.name`, `.id`) see what they
                        // expect from `getUserByUsername`.
                        const userData = {
                            login: gqlUser.login,
                            id: gqlUser.databaseId,
                            name: gqlUser.name,
                            email: gqlUser.email,
                            type: 'User',
                        };
                        result.set(login, userData);
                        await this.cacheService.addToCache(
                            cacheKey,
                            userData,
                            24 * 60 * 60 * 1000,
                        );
                    } else {
                        // Null result = user not found. Cache the null
                        // with the same 24h TTL as getUserByUsername's
                        // 404 path so future per-user lookups also
                        // short-circuit (matching shape).
                        await this.cacheService.addToCache(
                            cacheKey,
                            null,
                            24 * 60 * 60 * 1000,
                        );
                    }
                }
            } catch (err) {
                this.logger.warn({
                    message:
                        'GraphQL batch user fetch failed — partial results returned; caller falls back to per-user REST for the rest',
                    context: GithubService.name,
                    error: err,
                    metadata: {
                        organizationAndTeamData,
                        batchSize: batch.length,
                    },
                });
                // Don't process more batches if one fails — they're
                // independent but a single GraphQL error usually
                // indicates auth/quota issue that won't recover within
                // the same request.
                break;
            }
        }

        return result;
    }

    getUserByEmailOrName(_params: {
        organizationAndTeamData: OrganizationAndTeamData;
        email: string;
        userName: string;
    }): Promise<any> {
        throw new Error('Method not implemented.');
    }

    async getCurrentUser(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<any | null> {
        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                params.organizationAndTeamData,
            );

            if (!githubAuthDetail?.authToken) {
                return null;
            }

            const token = decrypt(githubAuthDetail.authToken);
            const userOctokit = this.createUserOctokitClient({
                auth: token,
                host: githubAuthDetail.host,
            });
            const { data } = await userOctokit.rest.users.getAuthenticated();

            return data || null;
        } catch (error) {
            this.logger.error({
                message: 'Error retrieving current GitHub user',
                context: GithubService.name,
                serviceName: 'GithubService getCurrentUser',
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
    }): Promise<PullRequest[]> {
        try {
            const { organizationAndTeamData, repository, filters } = params;

            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            const octokit = await this.instanceOctokit(organizationAndTeamData);

            const startTime = filters?.startDate
                ? new Date(filters.startDate).getTime()
                : null;
            const endTime = filters?.endDate
                ? new Date(filters.endDate).getTime()
                : null;

            const dateField =
                filters?.dateField === 'updated' ? 'updated_at' : 'created_at';
            let collected = 0;
            // The list comes back sorted by the selected date desc, so once we hit a PR
            // older than startDate every remaining page is older too — stop
            // paginating instead of pulling the whole repo history into memory
            // (dozens of useless pages on large repos) just to filter by date.
            const pullRequests = await octokit.paginate(
                octokit.pulls.list,
                {
                    owner: this.ownerOf(repository, githubAuthDetail),
                    repo: repository.name,
                    state: 'all',
                    sort:
                        filters?.dateField === 'updated'
                            ? 'updated'
                            : 'created',
                    direction: 'desc',
                    per_page: 100,
                },
                (response, done) => {
                    const inWindow: typeof response.data = [];
                    for (const pr of response.data) {
                        const prTime = new Date(pr[dateField]).getTime();
                        if (startTime !== null && prTime < startTime) {
                            done();
                            break;
                        }
                        if (endTime !== null && prTime > endTime) {
                            continue;
                        }
                        inWindow.push(pr);
                        collected += 1;
                        if (
                            filters?.maxResults &&
                            collected >= filters.maxResults
                        ) {
                            done();
                            break;
                        }
                    }
                    return inWindow;
                },
            );

            return pullRequests.map((pr) =>
                this.transformPullRequest(pr, organizationAndTeamData),
            );
        } catch (error) {
            this.logger.error({
                message: 'Error to get pull requests by repository',
                context: GithubService.name,
                serviceName: 'GithubService getPullRequestsByRepository',
                error: error.message,
                metadata: params,
            });
            return null;
        }
    }

    /**
     * Recent review + conversation comments for a whole repository, newest
     * first, grouped by pull request.
     *
     * Answers the question rule generation actually asks -- "what have
     * reviewers been saying in this repo lately" -- with two paginated
     * listings, instead of walking every PR in the window and issuing three
     * calls each.
     *
     * The old shape cost 3 requests per PR, uncapped, to produce a list the
     * consumer then truncated to 100 comments. On a repo with 816 PRs in the
     * window that was ~2450 requests out of GitHub's 5000/hour, spent to
     * throw almost all of it away -- see issue #1686. Here the cap lives at
     * the source: we stop paginating once enough substantive comments are in
     * hand.
     *
     * It also fixes what those 100 comments WERE. The per-PR loop filled the
     * quota in PR order, so the surviving comments came from the OLDEST pull
     * requests in the window -- rules were being learned from the least
     * current conventions in the repo. Sorting by recency is the point, not a
     * side effect.
     */
    async getRecentRepositoryComments(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: {
            id: string;
            name: string;
        };
        filters?: {
            startDate?: string;
            endDate?: string;
        };
        limit?: number;
    }): Promise<Array<{
        pr: { pull_number: number };
        generalComments: any[];
        reviewComments: any[];
        files: { filename: string }[];
    }> | null> {
        try {
            const { organizationAndTeamData, repository, filters } = params;
            // Oversampled against the ~100 the consumer keeps: bot authors,
            // Kody's own past comments and denylisted reviewers are all
            // dropped downstream, so collecting exactly 100 here would leave
            // fewer than that after filtering.
            const limit = params.limit ?? 300;

            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );
            const octokit = await this.instanceOctokit(organizationAndTeamData);

            const startTime = filters?.startDate
                ? new Date(filters.startDate).getTime()
                : null;
            const endTime = filters?.endDate
                ? new Date(filters.endDate).getTime()
                : null;

            // Mirrors the consumer's own filter (commentAnalysis.service:
            // `body.length > 100`). Applying it while paginating means the
            // budget counts comments that can actually become a rule, not
            // "LGTM" and ":+1:".
            const substantive = (body?: string): boolean =>
                (body ?? '').length > 100;

            const budget = { kept: 0 };

            // Shared across both listings: the two endpoints feed one sample,
            // so they must not each spend the full budget.
            const collectPage = <
                T extends { created_at: string; body?: string },
            >(
                page: T[],
                done: () => void,
            ): T[] => {
                const inWindow: T[] = [];
                for (const comment of page) {
                    const t = new Date(comment.created_at).getTime();
                    // Sorted newest first, so the first one older than the
                    // window means every remaining page is older too.
                    if (startTime !== null && t < startTime) {
                        done();
                        break;
                    }
                    if (endTime !== null && t > endTime) {
                        continue;
                    }
                    inWindow.push(comment);
                    if (substantive(comment.body)) {
                        budget.kept++;
                        if (budget.kept >= limit) {
                            done();
                            break;
                        }
                    }
                }
                return inWindow;
            };

            const listParams = {
                owner: this.ownerOf(repository, githubAuthDetail),
                repo: repository.name,
                sort: 'created' as const,
                direction: 'desc' as const,
                per_page: 100,
                ...(filters?.startDate && { since: filters.startDate }),
            };

            // Sequential on purpose, NOT a missed Promise.all. Both listings
            // draw from one budget, and running them in order gives review
            // comments first claim on it -- they carry the `path` they were
            // left on, which is what replaces the per-PR files call. In
            // parallel the split between the two sources would depend on
            // which pages return first, making the sample that feeds rule
            // generation nondeterministic. The cost is one extra round trip
            // on a background job nobody is waiting for.
            const reviewComments = await octokit.paginate(
                octokit.pulls.listReviewCommentsForRepo,
                listParams,
                (response, done) => collectPage(response.data, done),
            );

            const issueComments = await octokit.paginate(
                octokit.issues.listCommentsForRepo,
                listParams,
                (response, done) => collectPage(response.data, done),
            );

            // /issues/comments covers issues AND pull requests -- on GitHub a
            // PR is an issue -- so the sample is filtered and grouped by
            // github-comment-sample.ts, where that logic is unit-tested.
            return groupCommentsByPullRequest(
                reviewComments as any[],
                issueComments as any[],
            );
        } catch (error) {
            this.logger.error({
                message: 'Error to get recent repository comments',
                context: GithubService.name,
                serviceName: 'GithubService getRecentRepositoryComments',
                error: error.message,
                metadata: params,
            });
            // null (not []) so the caller can tell "this provider path
            // failed, fall back to the per-PR walk" from "this repo genuinely
            // has no recent comments".
            return null;
        }
    }

    async hasCurrentApproval(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; fullName?: string };
        prNumber: number;
        reviewNodeId: string;
        headSha: string;
    }): Promise<boolean | null> {
        try {
            const graphql = await this.instanceGraphQL(
                params.organizationAndTeamData,
            );
            const result = await graphql<{
                node?: {
                    state?: string;
                    authorAssociation?: string;
                    author?: { __typename: string; login?: string };
                    commit?: { oid: string };
                    pullRequest?: {
                        number: number;
                        headRefOid: string;
                        repository: {
                            databaseId: number;
                            name?: string;
                            owner?: { login?: string };
                        };
                    };
                };
            }>(
                `
                    query RuntimeApproval($id: ID!) {
                        node(id: $id) {
                            ... on PullRequestReview {
                                state
                                authorAssociation
                                author {
                                    __typename
                                    login
                                }
                                commit {
                                    oid
                                }
                                pullRequest {
                                    number
                                    headRefOid
                                    repository {
                                        databaseId
                                        name
                                        owner {
                                            login
                                        }
                                    }
                                }
                            }
                        }
                    }
                `,
                { id: params.reviewNodeId },
            );
            const review = result.node;
            const pr = review?.pullRequest;
            const current =
                review?.state === 'APPROVED' &&
                review.author?.__typename === 'User' &&
                ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(
                    review.authorAssociation ?? '',
                ) &&
                review.commit?.oid === params.headSha &&
                pr?.number === params.prNumber &&
                pr.headRefOid === params.headSha &&
                String(pr.repository.databaseId) === params.repository.id;
            if (!current) return false;
            // The association comes with read access too (see userCanWrite),
            // and what an approval starts is what a writer starts by hand. The
            // repository asked about is the one GitHub names for the review.
            const canWrite = await this.userCanWrite({
                organizationAndTeamData: params.organizationAndTeamData,
                repository: {
                    id: params.repository.id,
                    name: pr.repository.name,
                    owner: pr.repository.owner?.login,
                },
                login: review.author.login,
            });
            return canWrite ?? null;
        } catch (error) {
            const classified = classifyGitHubError(error);
            if (isRateLimitError(classified) || this.isRateLimitError(error))
                throw classified;
            this.logger.warn({
                message: 'Could not verify the GitHub review',
                context: GithubService.name,
                metadata: {
                    prNumber: params.prNumber,
                    reason: error instanceof Error ? error.name : 'unknown',
                },
            });
            return null;
        }
    }

    async getListOfValidReviews(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<any[] | null> {
        const { organizationAndTeamData, repository, prNumber } = params;

        const githubAuthDetail = await this.getGithubAuthDetails(
            organizationAndTeamData,
        );

        const graphql = await this.instanceGraphQL(organizationAndTeamData);

        const query = `
           query ($owner: String!, $name: String!, $number: Int!) {
                repository(owner: $owner, name: $name) {
                    pullRequest(number: $number) {
                    reviews(first: 100) {
                        nodes {
                        state
                        id
                        comments(first: 100) {
                            nodes {
                            id
                            body
                            outdated
                            isMinimized
                            }
                        }
                        }
                    }
                    reviewThreads(first: 100) {
                        nodes {
                        id
                        isResolved
                        isOutdated
                        comments(first: 10) {
                            nodes {
                            id
                            body
                            }
                        }
                        }
                    }
                    state
                    reviewDecision
                    }
                }
                }
        `;

        const variables = {
            owner: this.ownerOf(repository, githubAuthDetail),
            name: repository.name,
            number: prNumber,
        };

        try {
            const response: any = await graphql(query, variables);

            const reviews = response.repository.pullRequest.reviews.nodes;
            const reviewThreads =
                response.repository.pullRequest.reviewThreads.nodes;

            const reviewThreadComments: PullRequestReviewComment[] =
                reviewThreads
                    .map((reviewThread) => {
                        const firstComment = reviewThread.comments.nodes[0];

                        // The same resource in graphQL API and REST API have different ids.
                        // So we need one of them to actually mark the thread as resolved and the other to match the id we saved in the database.
                        return firstComment
                            ? {
                                  id: firstComment.id, // Used to actually resolve the thread
                                  threadId: reviewThread.id,
                                  isResolved: reviewThread.isResolved,
                                  isOutdated: reviewThread.isOutdated,
                                  fullDatabaseId: firstComment.fullDatabaseId, // The REST API id, used to match comments saved in the database.
                                  body: firstComment.body,
                              }
                            : null;
                    })
                    .filter((comment) => comment !== null);

            const reviewsThatRequestedChanges = reviews.filter(
                (review) =>
                    review.state === PullRequestReviewState.CHANGES_REQUESTED,
            );

            if (reviewsThatRequestedChanges.length < 1) {
                return [];
            }

            const reviewsComments: any[] = reviewsThatRequestedChanges
                .map((review) => {
                    const firstComment = review?.comments?.nodes[0];

                    if (!firstComment) {
                        return {
                            reviewId: review.id,
                        };
                    }
                    // The same resource in graphQL API and REST API have different ids.
                    // So we need one of them to actually mark the thread as resolved and the other to match the id we saved in the database.
                    return firstComment
                        ? {
                              id: firstComment.id, // Used to actually resolve the thread
                              reviewId: review.id,
                              fullDatabaseId: firstComment.fullDatabaseId, // The REST API id, used to match comments saved in the database.
                              body: firstComment.body,
                          }
                        : null;
                })
                .filter((comment) => comment !== null);

            const validReviews = reviewsComments
                .map((reviewComment) => {
                    const matchingThreadComment = reviewThreadComments.find(
                        (threadComment) =>
                            threadComment.id === reviewComment.id,
                    );

                    if (matchingThreadComment) {
                        return {
                            ...reviewComment,
                            isResolved: matchingThreadComment?.isResolved,
                            isOutdated: matchingThreadComment?.isOutdated,
                        };
                    }

                    return null;
                })
                .filter((comment) => comment !== null);
            return validReviews;
        } catch (error) {
            this.logger.error({
                message: `Error retrieving list of valid reviews for PR#${prNumber}`,
                context: GithubService.name,
                error: error,
                metadata: {
                    ...params,
                },
            });

            return null;
        }
    }

    async isWebhookActive(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
    }): Promise<boolean> {
        const { organizationAndTeamData, repositoryId } = params;

        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                organizationAndTeamData,
            );

            if (!githubAuthDetail) {
                return false;
            }

            const octokit = await this.instanceOctokit(organizationAndTeamData);

            const repositories =
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                );

            if (!repositories?.length) {
                return false;
            }

            const repository = repositories.find(
                (repo: Repositories) =>
                    repo.id?.toString() === repositoryId.toString(),
            );

            if (!repository) {
                return false;
            }

            const owner = await this.ownerFor(
                repository,
                githubAuthDetail,
                octokit,
            );

            const { data: webhooks } = await octokit.repos.listWebhooks({
                owner,
                repo: repository.name,
            });

            const webhookUrl = this.configService.get<string>(
                'API_GITHUB_CODE_MANAGEMENT_WEBHOOK',
            );

            if (!webhookUrl) {
                return false;
            }

            return webhooks.some(
                (hook) => hook?.config?.url === webhookUrl && hook?.active,
            );
        } catch (error) {
            this.logger.error({
                message: 'Error verifying GitHub webhook status',
                context: GithubService.name,
                serviceName: 'GithubService isWebhookActive',
                error: error,
                metadata: {
                    organizationAndTeamData,
                    repositoryId,
                },
            });

            return false;
        }
    }

    async readComment(
        params: ReadCommentParams,
    ): Promise<StoredComment | null | undefined> {
        const commentId = Number(params.commentId);
        if (!Number.isSafeInteger(commentId) || !params.repository.name) {
            return undefined;
        }
        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                params.organizationAndTeamData,
            );
            const octokit = await this.instanceOctokit(
                params.organizationAndTeamData,
                githubAuthDetail,
            );
            const owner =
                params.repository.owner ||
                (await this.ownerFor(
                    params.repository,
                    githubAuthDetail,
                    octokit,
                ));
            const request = {
                owner,
                repo: params.repository.name,
                comment_id: commentId,
            };
            const readDiff = async () => {
                const { data } =
                    await octokit.rest.pulls.getReviewComment(request);
                return { data, url: data.pull_request_url };
            };
            const readConversation = async () => {
                const { data } = await octokit.rest.issues.getComment(request);
                return { data, url: data.issue_url };
            };
            // Not knowing where the comment is (the Runtime's event does not
            // say), the conversation is read first, then the diff.
            const { data, url } =
                params.onDiff === true
                    ? await readDiff()
                    : params.onDiff === false
                      ? await readConversation()
                      : await readConversation().catch((error) => {
                            if (
                                (error as { status?: number })?.status === 404
                            ) {
                                return readDiff();
                            }
                            throw error;
                        });
            const pullRequestNumber = Number(url?.match(/\/(\d+)$/)?.[1]);
            return {
                login: data.user?.login ?? '',
                authorId:
                    data.user?.id === undefined || data.user?.id === null
                        ? undefined
                        : String(data.user.id),
                body: data.body ?? '',
                pullRequestNumber: Number.isSafeInteger(pullRequestNumber)
                    ? pullRequestNumber
                    : undefined,
            };
        } catch (error) {
            if ((error as { status?: number })?.status === 404) {
                return null;
            }
            this.logger.warn({
                message: 'Could not read a pull request comment',
                context: GithubService.name,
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
     * Write or admin on the repository. A comment's `author_association`
     * can't tell: COLLABORATOR and MEMBER come with read access too. GitHub
     * folds maintain and custom roles into write, triage into read.
     */
    async userCanWrite(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name?: string; owner?: string };
        login?: string;
    }): Promise<boolean | undefined> {
        if (!params.login || !params.repository.name) {
            return undefined;
        }
        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                params.organizationAndTeamData,
            );
            const octokit = await this.instanceOctokit(
                params.organizationAndTeamData,
                githubAuthDetail,
            );
            const owner =
                params.repository.owner ||
                (await this.ownerFor(
                    params.repository,
                    githubAuthDetail,
                    octokit,
                ));
            const { data } =
                await octokit.rest.repos.getCollaboratorPermissionLevel({
                    owner,
                    repo: params.repository.name,
                    username: params.login,
                });
            return data.permission === 'admin' || data.permission === 'write';
        } catch (error) {
            // Someone who isn't a collaborator answers 200 with `none`; an
            // error is the credential that couldn't look, not a no.
            this.logger.warn({
                message: "Could not read a user's permission on the repository",
                context: GithubService.name,
                error,
                metadata: {
                    organizationId:
                        params.organizationAndTeamData.organizationId,
                    teamId: params.organizationAndTeamData.teamId,
                    repositoryId: params.repository.id,
                    login: params.login,
                    reason: summarizeProviderError(error),
                },
            });
            return undefined;
        }
    }

    /**
     * The default branch and the SHA at its head, straight from the API (no
     * cache: the Runtime setup boots exactly this commit). Null on 404.
     */
    async getDefaultBranchHead(params: {
        branch?: string;
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; owner?: string };
    }): Promise<{ branch: string; sha: string } | null> {
        const githubAuthDetail = await this.getGithubAuthDetails(
            params.organizationAndTeamData,
        );
        const octokit = await this.instanceOctokit(
            params.organizationAndTeamData,
            githubAuthDetail,
        );
        const owner = await this.ownerFor(
            params.repository,
            githubAuthDetail,
            octokit,
        );
        const repo = params.repository.name;
        try {
            const branch =
                params.branch ??
                (await octokit.rest.repos.get({ owner, repo })).data
                    ?.default_branch;
            if (!branch) return null;
            const { data } = await octokit.rest.repos.getBranch({
                owner,
                repo,
                branch,
            });
            const sha = data?.commit?.sha;
            return sha ? { branch, sha } : null;
        } catch (error) {
            if ((error as { status?: number })?.status === 404) return null;
            throw error;
        }
    }

    /**
     * How `head` stands against `base` by the compare API (`base...head`): the true merge base of the two, and how many commits
     * `base` has that `head` does not (`behind_by`). One call, one commit listed: the count and the merge base are the answer, the
     * commit list is never read. Null when the commits are not there or the answer names no merge base.
     */
    async compareCommits(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; owner?: string };
        base: string;
        head: string;
    }): Promise<{ mergeBase: string; behindBy: number } | null> {
        const githubAuthDetail = await this.getGithubAuthDetails(
            params.organizationAndTeamData,
        );
        const octokit = await this.instanceOctokit(
            params.organizationAndTeamData,
            githubAuthDetail,
        );
        const owner = await this.ownerFor(
            params.repository,
            githubAuthDetail,
            octokit,
        );
        try {
            const { data } =
                await octokit.rest.repos.compareCommitsWithBasehead({
                    owner,
                    repo: params.repository.name,
                    basehead: `${params.base}...${params.head}`,
                    per_page: 1,
                });
            const mergeBase = data?.merge_base_commit?.sha;
            if (!mergeBase) return null;
            const behind = Number(data.behind_by);
            return {
                mergeBase,
                behindBy: Number.isFinite(behind) && behind > 0 ? behind : 0,
            };
        } catch (error) {
            if ((error as { status?: number })?.status === 404) return null;
            throw error;
        }
    }

    /** The last commits that changed `path`, newest first, up to `ref`: one call. Null when the commit or the repository cannot be seen (404): that is not a file with no history. */
    async listFileCommits(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; owner?: string };
        path: string;
        ref: string;
        limit: number;
    }): Promise<Array<{ sha: string; date?: string; message: string }> | null> {
        const githubAuthDetail = await this.getGithubAuthDetails(
            params.organizationAndTeamData,
        );
        const octokit = await this.instanceOctokit(
            params.organizationAndTeamData,
            githubAuthDetail,
        );
        const owner = await this.ownerFor(
            params.repository,
            githubAuthDetail,
            octokit,
        );
        try {
            const { data } = await octokit.rest.repos.listCommits({
                owner,
                repo: params.repository.name,
                sha: params.ref,
                path: params.path,
                per_page: params.limit,
            });
            return data.map((c) => ({
                sha: c.sha,
                ...(c.commit?.committer?.date
                    ? { date: c.commit.committer.date }
                    : {}),
                message: c.commit?.message ?? '',
            }));
        } catch (error) {
            if ((error as { status?: number })?.status === 404) return null;
            throw error;
        }
    }

    /** One file at an exact commit (no fallback to another ref). Null on 404 or a directory. */
    /**
     * The commit a submodule's gitlink pins at `path` in `ref`: the contents
     * API answers a gitlink as `type: "submodule"` with the pinned sha. Null
     * when the path is missing or is not a submodule at that commit.
     */
    async getSubmoduleAtRef(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: {
            id: string;
            name: string;
            owner?: string;
            fullName?: string;
        };
        path: string;
        ref: string;
    }): Promise<{ sha: string } | null> {
        const githubAuthDetail = await this.getGithubAuthDetails(
            params.organizationAndTeamData,
        );
        const octokit = await this.instanceOctokit(
            params.organizationAndTeamData,
            githubAuthDetail,
        );
        const owner = await this.ownerFor(
            params.repository,
            githubAuthDetail,
            octokit,
        );
        let data: any;
        try {
            ({ data } = await octokit.rest.repos.getContent({
                owner,
                repo: params.repository.name,
                path: params.path,
                ref: params.ref,
            }));
        } catch (error) {
            if ((error as { status?: number })?.status === 404) return null;
            throw error;
        }
        if (!data || Array.isArray(data) || data.type !== 'submodule')
            return null;
        return typeof data.sha === 'string' && /^[0-9a-f]{40}$/.test(data.sha)
            ? { sha: data.sha }
            : null;
    }

    async getFileContentAtRef(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: {
            id: string;
            name: string;
            owner?: string;
            fullName?: string;
        };
        path: string;
        ref: string;
        maxBytes: number;
    }): Promise<string | null> {
        const githubAuthDetail = await this.getGithubAuthDetails(
            params.organizationAndTeamData,
        );
        const octokit = await this.instanceOctokit(
            params.organizationAndTeamData,
            githubAuthDetail,
        );
        const owner = await this.ownerFor(
            params.repository,
            githubAuthDetail,
            octokit,
        );
        let data: any;
        try {
            ({ data } = await octokit.rest.repos.getContent({
                owner,
                repo: params.repository.name,
                path: params.path,
                ref: params.ref,
            }));
        } catch (error) {
            if ((error as { status?: number })?.status === 404) return null;
            throw error;
        }
        if (!data || Array.isArray(data) || data.type !== 'file') return null;
        if (typeof data.size === 'number' && data.size > params.maxBytes) {
            throw new Error(
                `${params.path} is ${data.size} bytes, more than ${params.maxBytes}`,
            );
        }
        // The Contents API omits the bytes of large files. Use the immutable
        // blob identified by that response, even if a branch moved meanwhile.
        const size = data.size;
        if (data.encoding === 'none') {
            if (!data.sha || !Number.isSafeInteger(size) || size < 0) {
                throw new Error(
                    `Incomplete GitHub metadata for ${params.path}`,
                );
            }
            const { data: blob } = await octokit.rest.git.getBlob({
                owner,
                repo: params.repository.name,
                file_sha: data.sha,
            });
            if (blob.sha !== data.sha || blob.encoding !== 'base64') {
                throw new Error(`Incomplete GitHub blob for ${params.path}`);
            }
            data = blob;
        }
        const bytes = Buffer.from(
            String(data.content ?? ''),
            data.encoding === 'base64' ? 'base64' : 'utf8',
        );
        if (typeof size === 'number' && bytes.length !== size) {
            throw new Error(`Incomplete GitHub content for ${params.path}`);
        }
        const text = bytes.toString('utf8');
        if (Buffer.byteLength(text) > params.maxBytes) {
            throw new Error(
                `${params.path} is larger than ${params.maxBytes} bytes`,
            );
        }
        return text;
    }

    /**
     * Several files at an exact commit in GraphQL queries (up to
     * `GITHUB_BLOB_BATCH` blobs each) instead of one REST `getContent` per
     * file. A path is answered only when the batch settles it exactly as
     * `getFileContentAtRef` would: its text, or null for a missing path or a
     * directory. A binary, truncated or over-`maxBytes` blob, and every path
     * of a query that failed, is left out of the result, so the caller reads it
     * through `getFileContentAtRef` (same error, same size rule).
     */
    async getFilesContentAtRef(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; owner?: string };
        paths: string[];
        ref: string;
        maxBytes: number;
    }): Promise<Map<string, string | null>> {
        const settled = new Map<string, string | null>();
        const paths = [...new Set(params.paths)];
        if (paths.length === 0) return settled;
        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                params.organizationAndTeamData,
            );
            const octokit = await this.instanceOctokit(
                params.organizationAndTeamData,
                githubAuthDetail,
            );
            const owner = await this.ownerFor(
                params.repository,
                githubAuthDetail,
                octokit,
            );
            const graphql = await this.instanceGraphQL(
                params.organizationAndTeamData,
                githubAuthDetail,
            );
            for (let i = 0; i < paths.length; i += GITHUB_BLOB_BATCH) {
                const chunk = paths.slice(i, i + GITHUB_BLOB_BATCH);
                const declared = chunk
                    .map((_, j) => `, $e${j}: String!`)
                    .join('');
                const fields = chunk
                    .map(
                        (_, j) =>
                            `f${j}: object(expression: $e${j}) { ... on Blob { byteSize isTruncated isBinary text } }`,
                    )
                    .join('\n');
                const query = `query ($owner: String!, $name: String!${declared}) { repository(owner: $owner, name: $name) { ${fields} } }`;
                const variables: Record<string, string> = {
                    owner,
                    name: params.repository.name,
                };
                chunk.forEach((path, j) => {
                    variables[`e${j}`] = `${params.ref}:${path}`;
                });
                let response: any;
                try {
                    response = await graphql(query, variables);
                } catch (error) {
                    this.logger.warn({
                        message:
                            'Batched blob read failed; the files are read one by one',
                        context: GithubService.name,
                        error,
                        metadata: { files: chunk.length },
                    });
                    continue;
                }
                const repo = response?.repository;
                if (!repo) continue;
                chunk.forEach((path, j) => {
                    const blob = repo[`f${j}`];
                    if (blob === null) {
                        settled.set(path, null);
                        return;
                    }
                    // Not a blob (a directory, a submodule): REST answers null too.
                    if (
                        blob &&
                        typeof blob === 'object' &&
                        !('byteSize' in blob)
                    ) {
                        settled.set(path, null);
                        return;
                    }
                    if (
                        !blob ||
                        blob.isBinary ||
                        blob.isTruncated ||
                        typeof blob.text !== 'string' ||
                        typeof blob.byteSize !== 'number' ||
                        blob.byteSize > params.maxBytes ||
                        Buffer.byteLength(blob.text) > params.maxBytes
                    )
                        return;
                    settled.set(path, blob.text);
                });
            }
        } catch (error) {
            this.logger.warn({
                message:
                    'Batched blob read unavailable; the files are read one by one',
                context: GithubService.name,
                error,
            });
        }
        return settled;
    }

    async diagnoseRepositoryAccess(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; fullName?: string };
    }): Promise<RepositoryAccessDiagnosis> {
        const result: RepositoryAccessDiagnosis = {
            ...UNKNOWN_REPOSITORY_ACCESS,
        };

        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                params.organizationAndTeamData,
            );
            const octokit = await this.instanceOctokit(
                params.organizationAndTeamData,
                githubAuthDetail,
            );
            // The repo's own owner, not the integration account's:
            // getCorrectOwner resolves a personal PAT to the token user's
            // login, which 404s on every repo the account only collaborates
            // on (same reason as createPullRequestWebhook). That 404 would
            // read as "cannot read" and a false NOT RUNNING.
            const owner =
                params.repository.fullName?.split('/')[0] ||
                (await this.ownerFor(
                    params.repository,
                    githubAuthDetail,
                    octokit,
                ));
            const repo = params.repository.name;
            const isApp = githubAuthDetail.authMode === AuthMode.OAUTH;

            try {
                await octokit.rest.repos.listCommits({
                    owner,
                    repo,
                    per_page: 1,
                });
                result.read = 'ok';
            } catch (error) {
                result.read = isDeniedStatus(error) ? 'denied' : 'unknown';
                result.error = summarizeProviderError(error);
            }

            try {
                const { data, headers } = await octokit.rest.repos.get({
                    owner,
                    repo,
                });
                // Anyone who can read a repository can comment on its PRs,
                // so the role says nothing; the token's scopes do. Only a
                // classic PAT reports them (`x-oauth-scopes`). Fine-grained
                // PATs and App installs stay `unknown` rather than guessed.
                const scopesHeader = headers?.['x-oauth-scopes'];
                if (typeof scopesHeader === 'string') {
                    const scopes = scopesHeader
                        .split(',')
                        .map((scope) => scope.trim());
                    result.write =
                        scopes.includes('repo') ||
                        (scopes.includes('public_repo') && !data?.private)
                            ? 'ok'
                            : 'denied';
                }
            } catch (error) {
                result.error ??= summarizeProviderError(error);
            }

            // An App install's token carries the permissions the org granted.
            if (isApp && 'installationId' in githubAuthDetail) {
                try {
                    const installation =
                        await this.getInstallationAuthentication(
                            githubAuthDetail.installationId,
                        );
                    const pullRequests =
                        installation?.permissions?.pull_requests;
                    if (pullRequests === 'write') {
                        result.write = 'ok';
                    } else if (pullRequests) {
                        result.write = 'denied';
                    }
                } catch (error) {
                    result.error ??= summarizeProviderError(error);
                }
            }

            const webhookUrl = this.configService.get<string>(
                'API_GITHUB_CODE_MANAGEMENT_WEBHOOK',
            );
            if (isApp) {
                result.hook = 'app-level';
            } else if (webhookUrl) {
                // Unset URL: nothing to match, so the hook stays unknown
                // (the doctor reports the missing URL itself).
                try {
                    const { data: hooks } = await octokit.repos.listWebhooks({
                        owner,
                        repo,
                    });
                    result.hook = hooks.some(
                        (hook) =>
                            hook?.config?.url === webhookUrl && hook?.active,
                    )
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
            // building the client) still means the token cannot read. So does
            // an App GitHub said is uninstalled or suspended (instanceOctokit
            // wraps that answer in a BadRequestException).
            if (isDeniedStatus(error) || isInstallationUnavailable(error)) {
                result.read = 'denied';
            }
            result.error = summarizeProviderError(error);
        }

        return result;
    }

    /**
     * Active credentials, other than `authIntegrationId`, on the same
     * installation: same id, linked on the App's server.
     */
    private async otherLinksOfInstallation(
        installationId: string | number,
        authIntegrationId: string,
    ): Promise<string[]> {
        const linked = (
            await Promise.all(
                [Number(installationId), String(installationId)].map((id) =>
                    this.authIntegrationService.find({
                        authDetails: { installationId: id },
                        status: true,
                    }),
                ),
            )
        )
            .flat()
            .filter(
                (auth) =>
                    !this.appInstallationLinkedElsewhere(auth?.authDetails),
            );
        return [
            ...new Set(
                linked
                    .map((auth) => auth?.uuid)
                    .filter((uuid) => uuid && uuid !== authIntegrationId),
            ),
        ];
    }

    async deleteWebhook(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositories?: Repositories[];
    }): Promise<void> {
        const integration = await this.integrationService.findOne({
            organization: {
                uuid: params.organizationAndTeamData.organizationId,
            },
            team: { uuid: params.organizationAndTeamData.teamId },
            ...connectionScope(params.organizationAndTeamData),
            platform: PlatformType.GITHUB,
        });

        if (!integration?.authIntegration?.authDetails) {
            return;
        }

        const { authMode } = integration.authIntegration.authDetails;

        if (authMode === AuthMode.OAUTH) {
            const installationId =
                integration.authIntegration.authDetails.installationId;
            const sharedWithAuthIntegrationIds = installationId
                ? await this.otherLinksOfInstallation(
                      installationId,
                      integration.authIntegration.uuid,
                  )
                : [];
            const linkedElsewhere =
                installationId &&
                this.appInstallationLinkedElsewhere(
                    integration.authIntegration.authDetails,
                );
            if (sharedWithAuthIntegrationIds.length) {
                // Another connection reviews through the same installation:
                // uninstalling the App would cut it off too.
                this.logger.log({
                    message:
                        'GitHub App kept installed: another connection uses the installation',
                    context: GithubService.name,
                    metadata: {
                        organizationAndTeamData: params.organizationAndTeamData,
                        installationId,
                        sharedWithAuthIntegrationIds,
                    },
                });
            } else if (linkedElsewhere) {
                // Its id names an unrelated installation on the App's server:
                // uninstalling would remove someone else's.
                this.logger.warn({
                    message:
                        'GitHub App kept installed: the connection was made on another server than API_GITHUB_APP_HOST',
                    context: GithubService.name,
                    metadata: {
                        organizationAndTeamData: params.organizationAndTeamData,
                        installationId,
                        ...linkedElsewhere,
                    },
                });
            } else if (installationId) {
                try {
                    const appOctokit = this.createOctokitInstance();
                    await appOctokit.apps.deleteInstallation({
                        installation_id:
                            integration.authIntegration.authDetails
                                .installationId,
                    });
                } catch (error) {
                    this.logger.error({
                        message: 'Error deleting GitHub installation',
                        context: this.deleteWebhook.name,
                        error: error,
                        metadata: {
                            organizationAndTeamData:
                                params.organizationAndTeamData,
                        },
                    });
                }
            }
        } else if (authMode === AuthMode.TOKEN) {
            try {
                const authDetails = await this.getGithubAuthDetails(
                    params.organizationAndTeamData,
                );

                const octokit = await this.instanceOctokit(
                    params.organizationAndTeamData,
                );

                const repositories =
                    params.repositories ??
                    (await this.findOneByOrganizationAndTeamDataAndConfigKey(
                        params.organizationAndTeamData,
                        IntegrationConfigKey.REPOSITORIES,
                    ));

                if (repositories) {
                    // Records of the selection (saved or being removed): the
                    // hook lives under each repository's own owner.
                    const fallbackOwner = await this.getCorrectOwner(
                        authDetails,
                        octokit,
                    );

                    // The hook URL is shared: a repository another
                    // connection still lists keeps it.
                    const listedElsewhere =
                        await this.integrationConfigService.repositoryIdsListedByOtherConnections(
                            params.organizationAndTeamData.organizationId,
                            integration.uuid,
                        );

                    for (const repo of repositories.filter(
                        (r) => !listedElsewhere.has(String(r?.id)),
                    )) {
                        const owner =
                            GithubService.recordedOwnerOf(repo) ||
                            this.trustedOwnerOf(repo, authDetails) ||
                            fallbackOwner;
                        try {
                            const { data: webhooks } =
                                await octokit.repos.listWebhooks({
                                    owner: owner,
                                    repo: repo.name,
                                });

                            const webhookUrl = this.configService.get<string>(
                                'API_GITHUB_CODE_MANAGEMENT_WEBHOOK',
                            );

                            const webhookToDelete = webhooks.find(
                                (webhook) =>
                                    webhook.config &&
                                    webhook.config.url === webhookUrl,
                            );

                            if (webhookToDelete) {
                                await octokit.repos.deleteWebhook({
                                    owner: owner,
                                    repo: repo.name,
                                    hook_id: webhookToDelete.id,
                                });
                            }
                        } catch (error) {
                            this.logger.error({
                                message: `Error deleting webhook for repository ${repo.name}`,
                                context: this.deleteWebhook.name,
                                error: error,
                                metadata: {
                                    organizationAndTeamData:
                                        params.organizationAndTeamData,
                                    repoId: repo.id,
                                    owner,
                                },
                            });
                        }
                    }
                }
            } catch (error) {
                this.logger.error({
                    message:
                        'Error authenticating for webhook deletion in TOKEN mode',
                    context: this.deleteWebhook.name,
                    error: error,
                    metadata: {
                        organizationAndTeamData: params.organizationAndTeamData,
                    },
                });
            }
        }
    }

    //#region Get Repository Tree
    async getRepositoryTree(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
    }): Promise<TreeItem[]> {
        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                params.organizationAndTeamData,
            );

            if (!githubAuthDetail) {
                return [];
            }

            const octokit = await this.instanceOctokit(
                params.organizationAndTeamData,
            );

            // Get repositories to find the repository name by ID
            const repositories =
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    params.organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                );

            if (!repositories) {
                return [];
            }

            // Find the repository by ID
            const repository = repositories.find(
                (repo: any) => repo.id.toString() === params.repositoryId,
            );

            if (!repository) {
                return [];
            }

            const owner = await this.ownerFor(
                repository,
                githubAuthDetail,
                octokit,
            );

            // Get repository info to find the default branch
            const repoResponse = await octokit.rest.repos.get({
                owner,
                repo: repository.name,
            });

            // HYBRID APPROACH: Try fast recursive first, fallback to safe manual
            try {
                // Try recursive with timeout
                const recursiveResult = await Promise.race([
                    octokit.rest.git.getTree({
                        owner,
                        repo: repository.name,
                        tree_sha: repoResponse.data.default_branch,
                        recursive: 'true',
                    }),
                    new Promise((_, reject) =>
                        setTimeout(() => reject(new Error('TIMEOUT')), 10000),
                    ),
                ]);

                // Check if truncated
                if ((recursiveResult as any).data.truncated) {
                    throw new Error('TRUNCATED');
                }

                // Success with recursive
                return (recursiveResult as any).data.tree.map((item) => ({
                    path: item.path,
                    type: item.type === 'tree' ? 'directory' : 'file',
                    sha: item.sha,
                    size: item.size,
                    url: item.url,
                }));
            } catch {
                // Fallback to safe manual approach
                return await this.getRepositoryTreeByLevelSafe({
                    owner,
                    repo: repository.name,
                    octokit,
                    rootTreeSha: repoResponse.data.default_branch,
                });
            }
        } catch (error) {
            this.logger.error({
                message: 'Error getting repository tree from GitHub',
                context: GithubService.name,
                error: error,
                metadata: {
                    organizationAndTeamData: params.organizationAndTeamData,
                    repositoryId: params.repositoryId,
                },
            });
            return [];
        }
    }

    private async getRepositoryTreeByLevelSafe(params: {
        owner: string;
        repo: string;
        octokit: any;
        rootTreeSha: string;
    }): Promise<TreeItem[]> {
        const { owner, repo, octokit, rootTreeSha } = params;
        const allItems = [];
        const limit = pLimit(3);
        let rateLimitRemaining = 5000;

        let directoriesToProcess = [{ sha: rootTreeSha, path: '' }];

        while (directoriesToProcess.length > 0) {
            // Adjust concurrency based on rate limit
            const currentLimit = rateLimitRemaining < 100 ? pLimit(1) : limit;

            const promises = directoriesToProcess.map((dir) =>
                currentLimit(async () => {
                    try {
                        // Add timeout to individual requests
                        const result = await Promise.race([
                            octokit.rest.git.getTree({
                                owner,
                                repo,
                                tree_sha: dir.sha,
                            }),
                            new Promise((_, reject) =>
                                setTimeout(
                                    () => reject(new Error('REQUEST_TIMEOUT')),
                                    30000,
                                ),
                            ),
                        ]);

                        // Update rate limit info
                        if (result.headers?.['x-ratelimit-remaining']) {
                            rateLimitRemaining = parseInt(
                                result.headers['x-ratelimit-remaining'],
                            );
                        }

                        return { parentPath: dir.path, tree: result.data.tree };
                    } catch (error) {
                        // Handle rate limiting
                        if (error.status === 403) {
                            await new Promise((resolve) =>
                                setTimeout(resolve, 60000),
                            );
                            throw error;
                        }
                        throw error;
                    }
                }),
            );

            const settledResults = await Promise.allSettled(promises);
            const nextLevelDirectories = [];

            for (const result of settledResults) {
                if (result.status === 'rejected') {
                    this.logger.error({
                        message:
                            'Error fetching tree level from GitHub (safe mode)',
                        context: GithubService.name,
                        error: result.reason,
                        metadata: { owner, repo, rateLimitRemaining },
                    });
                    continue;
                }

                const { parentPath, tree } = result.value;

                for (const item of tree) {
                    const fullPath = parentPath
                        ? `${parentPath}/${item.path}`
                        : item.path;

                    if (!item.type || !item.sha || !item.path) continue;

                    const baseItem = {
                        path: fullPath,
                        sha: item.sha,
                        size: item.size,
                        url: item.url,
                    };

                    if (item.type === 'blob') {
                        allItems.push({ ...baseItem, type: 'file' });
                    } else if (item.type === 'tree') {
                        allItems.push({ ...baseItem, type: 'directory' });
                        nextLevelDirectories.push({
                            sha: item.sha,
                            path: fullPath,
                        });
                    }
                }
            }

            directoriesToProcess = nextLevelDirectories;
        }

        return allItems;
    }

    async getRepositoryTreeByDirectory(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
        directoryPath?: string;
    }): Promise<TreeItem[]> {
        try {
            const githubAuthDetail = await this.getGithubAuthDetails(
                params.organizationAndTeamData,
            );
            if (!githubAuthDetail) {
                return [];
            }

            const octokit = await this.instanceOctokit(
                params.organizationAndTeamData,
            );

            const repositories =
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    params.organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                );
            if (!repositories) {
                return [];
            }

            const repository = repositories.find(
                (repo: any) => repo.id.toString() === params.repositoryId,
            );
            if (!repository) return [];

            const owner = await this.ownerFor(
                repository,
                githubAuthDetail,
                octokit,
            );

            const repoResponse = await octokit.rest.repos.get({
                owner,
                repo: repository.name,
            });
            const branch = repoResponse.data.default_branch;

            const head = await octokit.rest.repos.getBranch({
                owner,
                repo: repository.name,
                branch,
            });
            const commitSha = head.data.commit.sha;

            const commit = await octokit.rest.git.getCommit({
                owner,
                repo: repository.name,
                commit_sha: commitSha,
            });
            let currentTreeSha = commit.data.tree.sha;

            if (params.directoryPath) {
                const parts = params.directoryPath.split('/').filter(Boolean);
                for (const segment of parts) {
                    const treeResp = await octokit.rest.git.getTree({
                        owner,
                        repo: repository.name,
                        tree_sha: currentTreeSha,
                    });
                    const next = treeResp.data.tree.find(
                        (i: any) => i.path === segment && i.type === 'tree',
                    );
                    if (!next) {
                        this.logger.warn({
                            message: 'Directory segment not found',
                            context: GithubService.name,
                            metadata: {
                                segment,
                                directoryPath: params.directoryPath,
                            },
                        });
                        return [];
                    }
                    currentTreeSha = next.sha;
                }
            }

            const levelResp = await octokit.rest.git.getTree({
                owner,
                repo: repository.name,
                tree_sha: currentTreeSha,
            });

            const onlyDirs = levelResp.data.tree.filter(
                (i: any) => i.type === 'tree',
            );

            const result: TreeItem[] = [];
            for (const dir of onlyDirs) {
                const childTree = await octokit.rest.git.getTree({
                    owner,
                    repo: repository.name,
                    tree_sha: dir.sha,
                });

                const hasSubdir = childTree.data.tree.some(
                    (e: any) => e.type === 'tree',
                );

                const fullPath = params.directoryPath
                    ? `${params.directoryPath}/${dir.path}`
                    : dir.path;

                result.push({
                    path: fullPath,
                    type: 'directory',
                    sha: dir.sha,
                    url: dir.url,
                    hasChildren: hasSubdir,
                } as any);
            }

            return result;
        } catch (error) {
            this.logger.error({
                message:
                    'Error getting repository tree by directory from GitHub',
                context: GithubService.name,
                error,
                metadata: {
                    organizationAndTeamData: params.organizationAndTeamData,
                    repositoryId: params.repositoryId,
                    directoryPath: params.directoryPath,
                },
            });
            return [];
        }
    }
    //#endregion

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
            includeHeader = true,
            includeFooter = true,
            language,
            suggestionCopyPrompt = true,
        } = params;

        let commentBody = '';

        // HEADER - Badges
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
            commentBody +=
                this.formatSub(translations.feedback) +
                '<!-- kody-codereview -->&#8203;\n&#8203;';
        }

        return Promise.resolve(commentBody.trim());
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
                message: 'Error checking if pull request is draft',
                context: GithubService.name,
                serviceName: 'GithubService isDraftPullRequest',
                error: error.message,
                metadata: params,
            });
            return false;
        }
    }

    //#region Transformers

    /**
     * Transforms a raw commit object from the Github API into the standard Commit interface.
     * @param rawCommit - The raw commit data from the Github API.
     * @returns A Commit object.
     */
    private transformCommit(
        rawCommit:
            | RestEndpointMethodTypes['repos']['getCommit']['response']['data']
            | RestEndpointMethodTypes['repos']['listCommits']['response']['data'][number],
    ): Commit {
        return {
            sha: rawCommit.sha ?? '',
            commit: {
                author: {
                    id:
                        rawCommit.author?.id?.toString() ??
                        rawCommit.committer?.id?.toString() ??
                        '',
                    date: rawCommit.commit?.author?.date ?? '',
                    email: rawCommit.commit?.author?.email ?? '',
                    name: rawCommit.commit?.author?.name ?? '',
                },
                message: rawCommit.commit?.message ?? '',
            },
            parents:
                rawCommit.parents
                    ?.map((parent) => ({
                        sha: parent?.sha ?? '',
                    }))
                    .filter((parent) => parent.sha) ?? [],
        };
    }

    private readonly _prStateMap = new Map<
        RestEndpointMethodTypes['pulls']['get']['response']['data']['state'],
        PullRequestState
    >([
        ['open', PullRequestState.OPENED],
        ['closed', PullRequestState.CLOSED],
    ]);

    private readonly _prStateMapReverse = new Map<
        PullRequestState,
        RestEndpointMethodTypes['pulls']['list']['parameters']['state']
    >([
        [PullRequestState.OPENED, 'open'],
        [PullRequestState.MERGED, 'closed'], // GitHub does not have a separate 'merged' state, so we map it to 'closed'
        [PullRequestState.CLOSED, 'closed'],
        [PullRequestState.ALL, 'all'],
    ]);

    /**
     * Transforms a raw pull request object from the Github API into the standard PullRequest interface.
     * @param pullRequest - The raw pull request data from the Github API.
     * @param organizationAndTeamData - The organization and team context.
     * @returns A PullRequest object.
     */
    private transformPullRequest(
        pullRequest:
            | RestEndpointMethodTypes['pulls']['get']['response']['data']
            | RestEndpointMethodTypes['pulls']['list']['response']['data'][number],
        organizationAndTeamData: OrganizationAndTeamData,
    ): PullRequest {
        return {
            id: pullRequest?.id?.toString() ?? '',
            number: pullRequest?.number ?? -1,
            pull_number: pullRequest?.number ?? -1, // TODO: remove, legacy, use number
            organizationId: organizationAndTeamData?.organizationId ?? '',
            title: pullRequest?.title ?? '',
            body: pullRequest?.body ?? '',
            ...('mergeable' in pullRequest &&
            pullRequest.mergeable === true &&
            pullRequest.merge_commit_sha
                ? { testMergeSha: pullRequest.merge_commit_sha }
                : {}),
            ...('mergeable' in pullRequest && pullRequest.mergeable === null
                ? { mergePending: true }
                : {}),
            ...('changed_files' in pullRequest &&
            typeof pullRequest.changed_files === 'number'
                ? { changedFilesCount: pullRequest.changed_files }
                : {}),
            labels: (pullRequest?.labels ?? [])
                .map((label) =>
                    typeof label === 'string' ? label : label?.name,
                )
                .filter((label): label is string => !!label),
            state:
                this._prStateMap.get(
                    pullRequest?.state as RestEndpointMethodTypes['pulls']['get']['response']['data']['state'],
                ) ?? PullRequestState.ALL,
            prURL: pullRequest?.html_url ?? '',
            repository:
                pullRequest?.base?.repo?.full_name ??
                pullRequest?.base?.repo?.name ??
                '', // TODO: remove, legacy, use repositoryData
            repositoryId: pullRequest?.base?.repo?.id?.toString() ?? '', // TODO: remove, legacy, use repositoryData
            repositoryData: {
                id: pullRequest?.base?.repo?.id?.toString() ?? '',
                name:
                    pullRequest?.base?.repo?.full_name ??
                    pullRequest?.base?.repo?.name ??
                    '',
            },
            message: pullRequest?.title ?? '',
            created_at: pullRequest?.created_at ?? '',
            closed_at: pullRequest?.closed_at ?? '',
            updated_at: pullRequest?.updated_at ?? '',
            merged_at: pullRequest?.merged_at ?? '',
            participants: [
                {
                    id: pullRequest?.user?.id?.toString() ?? '',
                },
            ],
            reviewers:
                pullRequest?.requested_reviewers?.map((r) => ({
                    id: r?.id?.toString() ?? '',
                })) ?? [],
            sourceRefName: pullRequest?.head?.ref ?? '', // TODO: remove, legacy, use head.ref
            head: {
                ref: pullRequest?.head?.ref ?? '',
                sha: pullRequest?.head?.sha ?? '',
                repo: {
                    id: pullRequest?.head?.repo?.id?.toString() ?? '',
                    name: pullRequest?.head?.repo?.name ?? '',
                    defaultBranch:
                        pullRequest?.head?.repo?.default_branch ?? '',
                    fullName: pullRequest?.head?.repo?.full_name ?? '',
                },
            },
            targetRefName: pullRequest?.base?.ref ?? '', // TODO: remove, legacy, use base.ref
            base: {
                ref: pullRequest?.base?.ref ?? '',
                sha: pullRequest?.base?.sha ?? '',
                repo: {
                    id: pullRequest?.base?.repo?.id?.toString() ?? '',
                    name: pullRequest?.base?.repo?.name ?? '',
                    defaultBranch:
                        pullRequest?.base?.repo?.default_branch ?? '',
                    fullName: pullRequest?.base?.repo?.full_name ?? '',
                },
            },
            user: {
                login: pullRequest?.user?.login ?? '',
                name: pullRequest?.user?.name ?? '',
                id: pullRequest?.user?.id?.toString() ?? '',
            },
            isDraft: pullRequest?.draft ?? false,
        };
    }

    private transformRepositoryFile(
        file: RestEndpointMethodTypes['git']['getTree']['response']['data']['tree'][number],
    ): RepositoryFile {
        return {
            filename: file?.path?.split('/').pop() ?? '',
            sha: file?.sha ?? '',
            size: file?.size ?? -1,
            path: file?.path ?? '',
            type: file?.type ?? 'blob',
        };
    }
}
