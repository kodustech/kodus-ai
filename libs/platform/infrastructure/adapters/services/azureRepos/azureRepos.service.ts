import { AzureLabelReadError } from '@libs/core/infrastructure/http/azure-label-read.error';
import {
    azureOwnApprovalState,
    type OwnApprovalState,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/own-approval-state';
import { codeHostCredentialRefusal } from '../code-host-credential-refusal';
import { isTransientProviderError } from '../transient-provider-error';
import { withChangeRequestExitNote } from '@libs/common/utils/codeManagement/changeRequestNote';
import { answeredReviewThreads } from '@libs/common/utils/codeManagement/answered-review-threads';
import { isKodyAuthoredBody } from '@libs/common/utils/kody-identifiers';
import { connectionScope } from '@libs/integrations/domain/integrations/utils/connection-scope';
import type {
    ApprovalTeamMembership,
    ApprovalTeamMembershipParams,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/approvalTeamMembership.type';
import {
    is429Error,
    isTransientFetchError,
} from '@libs/core/infrastructure/http/rate-limit-retry';
import {
    BadRequestException,
    ConflictException,
    Inject,
    NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import pLimit from 'p-limit';
import { v4 } from 'uuid';

import {
    CreateAuthIntegrationResult,
    CreateAuthIntegrationStatus,
    IntegrationCategory,
    IntegrationConfigKey,
    LanguageValue,
    PlatformType,
    PullRequestState,
} from '@libs/core/domain/enums';
import {
    Comment,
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
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import {
    IIntegrationService,
    INTEGRATION_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrations/contracts/integration.service.contracts';
import { ICodeManagementService } from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';
import type {
    ReadCommentParams,
    StoredComment,
} from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';

import {
    CheckEvidence,
    CheckEvidenceConclusion,
    GetCheckEvidenceParams,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/checkEvidence.type';
import { GitCloneParams } from '@libs/platform/domain/platformIntegrations/types/codeManagement/gitCloneParams.type';
import {
    OneSentenceSummaryItem,
    PullRequest,
    PullRequestAuthor,
    PullRequestReviewComment,
    PullRequestReviewState,
    PullRequestWithFiles,
    ReactionsInComments,
    ReviewThreadPerson,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';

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
import { decrypt, encrypt } from '@libs/common/utils/crypto';
import { IntegrationServiceDecorator } from '@libs/common/utils/decorators/integration-service.decorator';
import {
    isFileMatchingGlob,
    isFileMatchingGlobCaseInsensitive,
} from '@libs/common/utils/glob-utils';
import {
    getTranslationsForLanguageByCategory,
    TranslationsCategory,
} from '@libs/common/utils/translations/translations';
import {
    azureWebhookToken,
    signsExistingWebhooks,
    webhookSecretUpgradePolicy,
} from '@libs/common/utils/webhooks/webhookSignature';
import {
    assertAzureOrganizationName,
    isAzureOrganizationName,
} from './azure-organization-name';
import {
    generateWebhookToken,
    validateWebhookToken,
} from '@libs/common/utils/webhooks/webhookTokenCrypto';
import { AzureReposAuthDetail } from '@libs/integrations/domain/authIntegrations/types/azure-repos-auth-detail';
import { IntegrationConfigEntity } from '@libs/integrations/domain/integrationConfigs/entities/integration-config.entity';
import { IntegrationEntity } from '@libs/integrations/domain/integrations/entities/integration.entity';
import { MCPManagerService } from '@libs/mcp-server/services/mcp-manager.service';
import {
    AzurePullRequestVote,
    AzureRepoCommit,
    AzureRepoFileItem,
    AzureRepoPRComment,
    AzureRepoPRThread,
    AzureRepoSubscription,
    EventConfig,
} from '@libs/platform/domain/azure/entities/azureRepoExtras.type';
import {
    AzurePRStatus,
    AzureRepoIdentity,
    AzureRepoPullRequest,
} from '@libs/platform/domain/azure/entities/azureRepoPullRequest.type';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';
import {
    CodeManagementConnectionStatus,
    PullRequestFileChange,
} from '@libs/platform/domain/platformIntegrations/interfaces/code-management.interface';
import { Repositories } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositories.type';
import {
    isDeniedStatus,
    providerErrorStatus,
    RepositoryAccessDiagnosis,
    summarizeProviderError,
    UNKNOWN_REPOSITORY_ACCESS,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositoryAccessDiagnosis.type';
import { RepositoryFile } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositoryFile.type';
import axios, { AxiosInstance } from 'axios';
import {
    buildDefaultSourceBranchName,
    DEFAULT_COMMIT_MESSAGE,
    DEFAULT_PR_TITLE,
    EMPTY_REPO_DEFAULT_BRANCH,
    EMPTY_REPO_SEED_COMMIT_MESSAGE,
    EMPTY_REPO_SEED_CONTENT,
    EMPTY_REPO_SEED_PATH,
} from '../code-management-defaults.constants';
import {
    AZURE_DEVOPS_AUTH_HEADERS,
    AzureReposRequestHelper,
} from './azure-repos-request-helper';
import {
    azureArchiveUrl,
    azureBranchRefUrl,
    azureItemAtCommitUrl,
    azureRepositoryUrl,
    azureRuntimeSourceOf,
    type AzureRuntimeSource,
} from './azure-repos-runtime-source';
import type {
    RepositoryArchiveAnswer,
    RepositoryArchiveRequest,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/repository-archive.type';
import {
    COMMIT_SHA_PATTERN,
    RepositoryDownloadTokenError,
} from '../github/repository-download-token';
import { integrationGuardedFetch } from '@libs/llm/gateway-address-guard';
import {
    AZURE_FILE_DIFF_TIMEOUT_MS,
    createFilePatchYielding,
} from './azure-file-patch';
import { listingFailed } from '../repository-listing';
import {
    failWebhookSetupForAll,
    runWebhookSetup,
    WebhookSetupResult,
} from '../webhook-setup/webhook-setup';
import {
    logIntegrationLinkFailure,
    toIntegrationLinkError,
} from '../integration-link-error';

// Sequence for the webhook-pass id in the instrumentation logs, so
// successive passes over the same selection can be told apart.
let azureWebhookPassSeq = 0;

// Org/team keys with a webhook pass currently running, and those whose pass
// must go around again because a save arrived while it was running. In-memory
// and per-process is enough: the pass always runs in the API process that
// handled the save, which is the same reasoning the historical-PR backfill
// guard in create-repositories.ts uses.
const azureWebhookPassInFlight = new Set<string>();
const azureWebhookPassRerunRequested = new Set<string>();

/**
 * Azure thread states a person uses to close a finding: fixed, closed, won't
 * fix and by design. Only active and pending threads are still open.
 */
const RESOLVED_THREAD_STATUSES = new Set<unknown>([
    'fixed',
    'closed',
    'wontFix',
    'byDesign',
]);

/**
 * A thread's live replies: the comments after the root (comments[0], deleted
 * or not), without deleted and system ones.
 */
function threadReplies(thread: AzureRepoPRThread): AzureRepoPRComment[] {
    return (thread?.comments ?? [])
        .slice(1)
        .filter(
            (comment: AzureRepoPRComment & { isDeleted?: boolean }) =>
                !comment?.isDeleted && comment?.commentType !== 'system',
        );
}

/**
 * The members list (Graph users) gives Azure people by subject descriptor
 * (`aad.…`), which the comment's IdentityRef carries beside its identity
 * GUID; PR authors come by that GUID, so it rides along as an alias. Team
 * membership is checked by unique name.
 */
function azurePerson(
    identity: Partial<AzureRepoIdentity> | undefined,
): ReviewThreadPerson | null {
    if (!identity) return null;
    const person: ReviewThreadPerson = {};
    if (identity.descriptor) person.id = identity.descriptor;
    if (identity.uniqueName) person.handle = identity.uniqueName;
    if (identity.id) person.aliases = [identity.id];
    return person.id !== undefined || person.handle || person.aliases
        ? person
        : null;
}

/** Who replied in a thread, Kody left out. */
function threadReplyAuthors(thread: AzureRepoPRThread): ReviewThreadPerson[] {
    return threadReplies(thread)
        .filter((comment) => !isKodyAuthoredBody(comment.content))
        .map((comment) => azurePerson(comment.author))
        .filter((person): person is ReviewThreadPerson => !!person);
}

@IntegrationServiceDecorator(PlatformType.AZURE_REPOS, 'codeManagement')
export class AzureReposService implements Omit<
    ICodeManagementService,
    | 'getOrganizations'
    | 'getWorkflows'
    | 'getCommitsByReleaseMode'
    | 'getPullRequestsForRTTM'
    | 'getPullRequestReviewThreads'
    | 'getListOfValidReviews'
    | 'getPullRequestsWithChangesRequested'
    | 'getAuthenticationOAuthToken'
    | 'mergePullRequest'
    | 'getUserById'
> {
    private readonly logger = createLogger(AzureReposService.name);

    /**
     * Cap on concurrent `getFileContent` calls during PR file enrichment.
     * Matches `PullRequestHandlerService.FILE_CONTENT_CONCURRENCY` so the
     * full review pipeline applies the same back-pressure to Azure DevOps,
     * regardless of which entry point fired the fetch.
     */
    private static readonly FILE_CONTENT_CONCURRENCY = 30;

    /**
     * The PR events Kodus subscribes to, and the resourceVersion Azure
     * requires for each. Shared by the code that creates subscriptions and the
     * code that prunes the ones the selection no longer asks for, so the two
     * can never disagree about what "the desired state" is.
     *
     * The versions are not interchangeable: the comment event only exists at
     * 2.0, the two pull-request events at 1.0.
     */
    private static readonly WEBHOOK_EVENTS: EventConfig[] = [
        { type: 'git.pullrequest.created', resourceVersion: '1.0' },
        { type: 'git.pullrequest.updated', resourceVersion: '1.0' },
        {
            type: 'ms.vss-code.git-pullrequest-comment-event',
            resourceVersion: '2.0',
        },
    ];

    constructor(
        @Inject(INTEGRATION_SERVICE_TOKEN)
        private readonly integrationService: IIntegrationService,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,
        @Inject(AUTH_INTEGRATION_SERVICE_TOKEN)
        private readonly authIntegrationService: IAuthIntegrationService,

        private readonly azureReposRequestHelper: AzureReposRequestHelper,
        private readonly configService: ConfigService,
        private readonly mcpManagerService?: MCPManagerService,
    ) {}

    async findRepositoryByName(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        name: string;
    }): Promise<Partial<Repository> | null> {
        try {
            const repositories = await this.getRepositories({
                organizationAndTeamData: params.organizationAndTeamData,
            });

            const wanted = params.name.trim().toLowerCase();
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
                defaultBranch: repository.default_branch,
            };
        } catch (error) {
            this.logger.error({
                message: 'Error finding repository by name in Azure Repos',
                context: AzureReposService.name,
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

            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            // An empty repository has no default-branch ref yet, so the PR
            // below has no valid target. Seed an initial commit so the base
            // branch exists. No-op when the branch is already there.
            await this.ensureBaseBranchExists({
                orgName,
                token,
                projectId,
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
                    'Failed to upload files to Azure Repos',
                );
            }

            const pr = await this.azureReposRequestHelper.createPullRequest({
                orgName,
                token,
                projectId,
                repositoryId: repository.id,
                sourceBranch: resolvedSourceBranch,
                targetBranch: resolvedTargetBranch,
                title: resolvedTitle,
                description,
            });

            return this.transformPullRequest(pr, organizationAndTeamData);
        } catch (error) {
            this.logger.error({
                message:
                    'Error creating pull request with files in Azure Repos',
                context: AzureReposService.name,
                error,
                metadata: { params },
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

            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const { orgName, token } = authDetails;

            const tokenAuthorIdentity =
                authDetails?.authMode === AuthMode.TOKEN && author?.name
                    ? {
                          name: author.name,
                          email: author.email || 'kody@kodus.io',
                      }
                    : undefined;

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const branchAlreadyExists =
                resolvedBranchName === resolvedBaseBranch
                    ? true
                    : await this.azureReposRequestHelper.branchExists({
                          orgName,
                          token,
                          projectId,
                          repositoryId: repository.id,
                          branchName: resolvedBranchName,
                      });

            const fileExistsReferenceBranch = branchAlreadyExists
                ? resolvedBranchName
                : resolvedBaseBranch;

            const fileExistsEntries = await Promise.all(
                files.map(async (file) => {
                    const operation = file.operation || 'upsert';

                    if (operation === 'upsert' || operation === 'delete') {
                        const exists = await this.checkAzureFileExists({
                            orgName,
                            token,
                            projectId,
                            repositoryId: repository.id,
                            branchName: fileExistsReferenceBranch,
                            filePath: file.path,
                        });

                        return [file.path, exists] as const;
                    }

                    return [file.path, false] as const;
                }),
            );

            const fileExistsByPath = new Map(fileExistsEntries);

            const changes = files
                .map((file) => {
                    const operation = file.operation || 'upsert';
                    const fileExists = fileExistsByPath.get(file.path) === true;

                    if (operation === 'delete') {
                        if (!fileExists) {
                            return null;
                        }

                        return {
                            changeType: 'delete' as const,
                            filePath: file.path,
                        };
                    }

                    if (typeof file.content !== 'string') {
                        throw new Error(
                            `File content is required for upsert operation: ${file.path}`,
                        );
                    }

                    return {
                        changeType: fileExists
                            ? ('edit' as const)
                            : ('add' as const),
                        filePath: file.path,
                        content: file.content,
                    };
                })
                .filter((change): change is NonNullable<typeof change> =>
                    Boolean(change),
                );

            if (changes.length === 0) {
                return true;
            }

            await this.azureReposRequestHelper.uploadFilesToNewBranch({
                orgName,
                branchName: resolvedBranchName,
                baseBranch: resolvedBaseBranch,
                changes,
                commitMessage: resolvedMessage,
                author: tokenAuthorIdentity,
                projectId,
                repositoryId: repository.id,
                token,
            });

            return true;
        } catch (error) {
            this.logger.error({
                message: 'Error uploading files to Azure Repos',
                context: AzureReposService.name,
                error:
                    error instanceof Error ? error : new Error(String(error)),
                metadata: { params },
            });

            return false;
        }
    }

    // Seeds an empty repository with an initial commit so the base branch
    // exists for the PR flow. `uploadFilesToNewBranch` falls back to the zero
    // object id (initial push) when the branch has no commits yet. A no-op
    // when the branch already exists.
    private async ensureBaseBranchExists(params: {
        orgName: string;
        token: string;
        projectId: string;
        repositoryId: string;
        baseBranch: string;
        author?: { name: string; email?: string };
    }): Promise<void> {
        const { orgName, token, projectId, repositoryId, baseBranch, author } =
            params;

        const exists = await this.azureReposRequestHelper.branchExists({
            orgName,
            token,
            projectId,
            repositoryId,
            branchName: baseBranch,
        });
        if (exists) {
            return;
        }

        await this.azureReposRequestHelper.uploadFilesToNewBranch({
            orgName,
            token,
            projectId,
            repositoryId,
            branchName: baseBranch,
            commitMessage: EMPTY_REPO_SEED_COMMIT_MESSAGE,
            author: author?.name
                ? {
                      name: author.name,
                      email: author.email || 'kody@kodus.io',
                  }
                : undefined,
            changes: [
                {
                    changeType: 'add',
                    filePath: `/${EMPTY_REPO_SEED_PATH}`,
                    content: EMPTY_REPO_SEED_CONTENT,
                },
            ],
        });

        this.logger.log({
            message:
                'Seeded empty Azure repository with an initial commit for centralized config',
            context: AzureReposService.name,
            metadata: { repositoryId, baseBranch },
        });
    }

    private async checkAzureFileExists(params: {
        orgName: string;
        token: string;
        projectId: string;
        repositoryId: string;
        branchName: string;
        filePath: string;
    }): Promise<boolean> {
        try {
            await this.azureReposRequestHelper.getRepositoryContentFile({
                orgName: params.orgName,
                token: params.token,
                projectId: params.projectId,
                repositoryId: params.repositoryId,
                filePath: params.filePath,
                branch: params.branchName,
            });

            return true;
        } catch (error) {
            if (this.isAzureNotFoundError(error)) {
                return false;
            }

            throw error;
        }
    }

    private isAzureNotFoundError(error: unknown): boolean {
        const candidate = error as
            | {
                  status?: number;
                  code?: number;
                  response?: { status?: number };
              }
            | undefined;

        const status =
            candidate?.status || candidate?.code || candidate?.response?.status;

        return status === 404;
    }

    async getPullRequestAuthors(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<PullRequestAuthor[]> {
        try {
            const { organizationAndTeamData } = params;

            if (!organizationAndTeamData.organizationId) {
                return [];
            }

            const azureAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const repositories: Repositories[] =
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                );

            if (
                !repositories ||
                repositories.length === 0 ||
                !azureAuthDetail
            ) {
                return [];
            }

            const since = new Date();
            since.setDate(since.getDate() - 60);

            const authorsSet = new Set<string>();
            const authorsData = new Map<string, PullRequestAuthor>();

            // Busca paralela otimizada
            const repoPromises = repositories.map(async (repo) => {
                try {
                    const prs = await this.getPullRequestsByRepository({
                        organizationAndTeamData,
                        repository: {
                            id: repo.id,
                            name: repo.name,
                        },
                        filters: {
                            startDate: since.toISOString(),
                            endDate: new Date().toISOString(),
                        },
                    });

                    // Para na primeira contribuição de cada usuário
                    for (const pr of prs || []) {
                        if (pr.user && pr.user.id) {
                            const userId = pr.user.id.toString();

                            if (!authorsSet.has(userId)) {
                                authorsSet.add(userId);
                                authorsData.set(userId, {
                                    id: userId,
                                    name:
                                        pr.user.name ??
                                        pr.user.login ??
                                        pr.user.id,
                                    type: 'user',
                                });
                            }
                        }
                    }
                } catch (error) {
                    this.logger.error({
                        message: 'Error in getPullRequestAuthors',
                        context: 'AzureService',
                        error: error,
                        metadata: {
                            organizationAndTeamData,
                            repositoryId: repo.id,
                        },
                    });
                }
            });

            await Promise.all(repoPromises);

            return Array.from(authorsData.values()).sort((a, b) =>
                a.name.localeCompare(b.name),
            );
        } catch (err) {
            this.logger.error({
                message: 'Error in getPullRequestAuthors',
                context: 'AzureService',
                error: err,
                metadata: {
                    organizationAndTeamData: params?.organizationAndTeamData,
                },
            });
            return [];
        }
    }
    async getListMembers(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<{ name: string; id: string | number }[]> {
        try {
            const organizationAndTeamData = params?.organizationAndTeamData;

            if (!organizationAndTeamData?.organizationId) {
                return [];
            }

            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!authDetails?.orgName || !authDetails?.token) {
                return [];
            }

            const members =
                await this.azureReposRequestHelper.listOrganizationUsers({
                    orgName: authDetails.orgName,
                    token: authDetails.token,
                });

            if (!members || members.length === 0) {
                return [];
            }

            const normalizedMembers = members
                .map((member) => {
                    const id =
                        member?.descriptor ??
                        member?.originId ??
                        member?.principalName ??
                        member?.mailAddress;
                    const name =
                        member?.displayName ??
                        member?.principalName ??
                        member?.mailAddress ??
                        member?.originId ??
                        id;

                    if (!id || !name) {
                        return null;
                    }

                    return {
                        name,
                        id,
                        // Azure keys principal kind on the descriptor prefix:
                        // `svc.` is a service identity (pipeline Build Service
                        // and friends), `aad.`/`msa.` are people.
                        type: String(id).startsWith('svc.') ? 'bot' : 'user',
                    };
                })
                .filter(
                    (
                        member,
                    ): member is {
                        name: string;
                        id: string | number;
                        type: string;
                    } => Boolean(member),
                );

            return normalizedMembers;
        } catch (error) {
            this.logger.error({
                message: 'Error to get Azure DevOps members',
                context: AzureReposService.name,
                serviceName: 'AzureReposService getListMembers',
                error,
                metadata: {
                    organizationAndTeamData: params?.organizationAndTeamData,
                },
            });
            return [];
        }
    }
    async createResponseToComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        prNumber: number;
        body: string;
        threadId: number;
    }): Promise<any | null> {
        try {
            const {
                organizationAndTeamData,
                repository,
                prNumber,
                body,
                threadId,
            } = params;

            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const response =
                await this.azureReposRequestHelper.replyToThreadComment({
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                    threadId,
                    comment: body,
                });

            return response;
        } catch (error) {
            this.logger.error({
                message: 'Error creating response to pull request comment',
                context: AzureReposService.name,
                serviceName: 'AzureReposService createResponseToComment',
                error,
                metadata: { params },
            });
            return null;
        }
    }

    async findTeamAndOrganizationIdByConfigKey(
        params: any,
    ): Promise<IntegrationConfigEntity | null> {
        try {
            // Scoped to this platform's active integrations, as GitHub's
            // is: the id alone also matches repositories of other platforms.
            const integrationConfig =
                await this.integrationConfigService.findOne({
                    configKey: IntegrationConfigKey.REPOSITORIES,
                    configValue: [{ id: params?.repository?.id?.toString() }],
                    integration: {
                        status: true,
                        platform: PlatformType.AZURE_REPOS,
                    },
                });

            return integrationConfig &&
                integrationConfig?.configValue?.length > 0
                ? integrationConfig
                : null;
        } catch (err) {
            this.logger.error({
                message: 'Error to find team and organization id by config key',
                context: AzureReposService.name,
                serviceName:
                    'AzureReposService findTeamAndOrganizationIdByConfigKey',
                error: err,
                metadata: {
                    params,
                },
            });
            throw new BadRequestException(err);
        }
    }

    async markReviewCommentAsResolved(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        prNumber: number;
        commentId: number;
    }): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository, prNumber, commentId } =
                params;

            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const response =
                await this.azureReposRequestHelper.resolvePullRequestThread({
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                    threadId: commentId,
                });

            this.logger.log({
                message: `Marked thread ${commentId} as resolved in PR #${prNumber}`,
                context: AzureReposService.name,
                serviceName: 'AzureReposService markReviewCommentAsResolved',
                metadata: { params },
            });

            return response;
        } catch (error) {
            this.logger.error({
                message: `Failed to resolve review thread in PR #${params.prNumber}`,
                context: AzureReposService.name,
                serviceName: 'AzureReposService markReviewCommentAsResolved',
                error,
                metadata: { params },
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
                    context: AzureReposService.name,
                    serviceName:
                        'AzureReposService getReviewStatusByPullRequest',
                    metadata: {
                        repository: params.repository,
                        prNumber: params.prNumber,
                    },
                });
                return null;
            }

            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const [currentUserId, reviewers] = await Promise.all([
                this.azureReposRequestHelper.getAuthenticatedUserId({
                    orgName,
                    token,
                }),
                this.azureReposRequestHelper.getListOfPullRequestReviewers({
                    orgName,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                    token,
                }),
            ]);

            if (!currentUserId) {
                this.logger.warn({
                    message: 'Could not identify current user from token.',
                    context: AzureReposService.name,
                    serviceName:
                        'AzureReposService getReviewStatusByPullRequest',
                    metadata: { params },
                });
                return null;
            }

            let state: PullRequestReviewState = PullRequestReviewState.NONE;
            for (const reviewer of reviewers || []) {
                if (
                    reviewer.id === currentUserId &&
                    reviewer.vote > AzurePullRequestVote.NoVote
                ) {
                    state = PullRequestReviewState.APPROVED;
                    break;
                }

                if (
                    reviewer.id === currentUserId &&
                    reviewer.vote === AzurePullRequestVote.Rejected
                ) {
                    state = PullRequestReviewState.CHANGES_REQUESTED;
                    break;
                }
            }

            return state;
        } catch (error) {
            this.logger.error({
                message: `Error fetching review status for PR #${prNumber}`,
                context: AzureReposService.name,
                serviceName: 'AzureReposService getReviewStatusByPullRequest',
                error,
                metadata: { params },
            });
            return null;
        }
    }

    /** Whether a branch policy reset Kody's vote on a push (#3101). */
    async getOwnApprovalState(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<OwnApprovalState | null> {
        const { organizationAndTeamData, repository, prNumber } = params;
        if (!repository?.id || !prNumber) return null;
        try {
            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );
            const request = {
                orgName,
                token,
                projectId,
                repositoryId: repository.id,
                prId: prNumber,
            };
            const [kodyId, reviewers, threads] = await Promise.all([
                this.azureReposRequestHelper.getAuthenticatedUserId({
                    orgName,
                    token,
                }),
                this.azureReposRequestHelper.getListOfPullRequestReviewers(
                    request,
                ),
                this.azureReposRequestHelper.getPullRequestComments(request),
            ]);
            if (!kodyId || !Array.isArray(reviewers) || !Array.isArray(threads))
                return null;
            return azureOwnApprovalState({
                kodyId,
                currentVote: reviewers.find(
                    (reviewer) => reviewer.id === kodyId,
                )?.vote,
                threads: threads as any[],
            });
        } catch (error) {
            this.logger.warn({
                message: `Could not read Kody's vote history on PR #${prNumber}`,
                context: AzureReposService.name,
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
        const { organizationAndTeamData, prNumber, repository } = params;
        try {
            const reviewStatus =
                await this.getReviewStatusByPullRequest(params);

            if (reviewStatus === PullRequestReviewState.APPROVED) {
                this.logger.log({
                    message: `Pull request #${params.prNumber} already approved by this user.`,
                    context: AzureReposService.name,
                    serviceName:
                        'AzureReposService checkIfPullRequestShouldBeApproved',
                    metadata: { params },
                });
                return null;
            }

            const result = await this.approvePullRequest({
                organizationAndTeamData,
                prNumber,
                repository,
            });

            return result;
        } catch (error) {
            this.logger.error({
                message: `Error approving pull request #${params.prNumber}`,
                context: AzureReposService.name,
                serviceName: 'AzureReposService approvePullRequest',
                error,
                metadata: { params },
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
        return this.resetOwnVoteWhen(params, PullRequestReviewState.APPROVED);
    }

    /** A reject vote (-10) is what `requestChangesPullRequest` leaves. */
    async dismissOwnPullRequestChangeRequests(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        reason: string;
    }): Promise<number> {
        return this.resetOwnVoteWhen(
            params,
            PullRequestReviewState.CHANGES_REQUESTED,
        );
    }

    /** Answers how many votes it reset: Kody has one vote on a PR. */
    private async resetOwnVoteWhen(
        params: {
            organizationAndTeamData: OrganizationAndTeamData;
            repository: Partial<Repository>;
            prNumber: number;
        },
        expected: PullRequestReviewState,
    ): Promise<number> {
        const { organizationAndTeamData, repository, prNumber } = params;
        const state = await this.getReviewStatusByPullRequest({
            organizationAndTeamData,
            repository,
            prNumber,
        });
        if (state === null) {
            throw new Error(`Could not read Kody's vote on PR #${prNumber}`);
        }
        if (state !== expected) return 0;
        await this.resetOwnVote(organizationAndTeamData, repository, prNumber);
        return 1;
    }

    private async resetOwnVote(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: Partial<Repository>,
        prNumber: number,
    ): Promise<void> {
        const { orgName, token } = await this.getAuthDetails(
            organizationAndTeamData,
        );
        const [projectId, reviewerId] = await Promise.all([
            this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            ),
            this.azureReposRequestHelper.getAuthenticatedUserId({
                orgName,
                token,
            }),
        ]);
        if (!reviewerId)
            throw new Error('Unable to identify reviewer from PAT.');
        await this.azureReposRequestHelper.votePullRequest({
            orgName,
            token,
            projectId,
            repositoryId: repository.id,
            prId: prNumber,
            reviewerId,
            vote: AzurePullRequestVote.NoVote,
        });
    }

    async approvePullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        prNumber: number;
        repository: { id: string; name: string };
    }): Promise<any> {
        try {
            const { organizationAndTeamData, prNumber, repository } = params;

            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const reviewerId =
                await this.azureReposRequestHelper.getAuthenticatedUserId({
                    orgName,
                    token,
                });

            if (!reviewerId) {
                throw new Error('Unable to identify reviewer from PAT.');
            }

            const result = await this.azureReposRequestHelper.votePullRequest({
                orgName,
                token,
                projectId,
                repositoryId: repository.id,
                prId: prNumber,
                reviewerId,
                vote: AzurePullRequestVote.Approved, // approve
            });

            this.logger.log({
                message: `Approved pull request #${prNumber}`,
                context: AzureReposService.name,
                serviceName: 'AzureReposService approvePullRequest',
                metadata: { params },
            });

            return result;
        } catch (error) {
            this.logger.error({
                message: `Error approving pull request #${params.prNumber}`,
                context: AzureReposService.name,
                serviceName: 'AzureReposService approvePullRequest',
                error,
                // Azure says why it refused the vote (TF… code) only in the
                // body; without it a 400 repeated by the cron can't be read.
                metadata: { params, azureError: error?.response?.data },
            });
            return null;
        }
    }

    async requestChangesPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        prNumber: number;
        repository: { id: string; name: string };
        criticalComments: CommentResult[];
    }): Promise<any> {
        try {
            const {
                organizationAndTeamData,
                prNumber,
                repository,
                criticalComments,
            } = params;

            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const reviewerId =
                await this.azureReposRequestHelper.getAuthenticatedUserId({
                    orgName,
                    token,
                });

            if (!reviewerId) {
                throw new Error('Unable to identify reviewer from PAT.');
            }

            await this.azureReposRequestHelper.votePullRequest({
                orgName,
                token,
                projectId,
                repositoryId: repository.id,
                prId: prNumber,
                reviewerId,
                vote: AzurePullRequestVote.Rejected, // request changes
            });

            const title =
                '# Found critical issues, please review the requested changes';
            const listOfCriticalIssues =
                this.getListOfCriticalIssues(criticalComments);

            const bodyFormatted = withChangeRequestExitNote(
                `${title}\n\n${listOfCriticalIssues}`,
            );

            const summary = await this.createSingleIssueComment({
                body: bodyFormatted,
                organizationAndTeamData,
                prNumber,
                repository,
            });

            this.logger.log({
                message: `Requested changes on pull request #${prNumber}`,
                context: AzureReposService.name,
                serviceName: 'AzureReposService requestChangesPullRequest',
                metadata: { params },
            });

            // The summary is an active thread: a "comments must be resolved"
            // policy holds the PR on it after the vote is withdrawn.
            return summary?.id
                ? { summaryCommentId: String(summary.id) }
                : true;
        } catch (error) {
            this.logger.error({
                message: `Error requesting changes on pull request #${params.prNumber}`,
                context: AzureReposService.name,
                serviceName: 'AzureReposService requestChangesPullRequest',
                error,
                metadata: { params },
            });
            return null;
        }
    }

    async createSingleIssueComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string };
        prNumber: number;
        body: string;
    }): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository, prNumber, body } =
                params;

            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const response =
                await this.azureReposRequestHelper.createIssueComment({
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                    comment: body,
                });

            return response;
        } catch (error) {
            this.logger.error({
                message: 'Failed to create single issue comment',
                context: AzureReposService.name,
                serviceName: 'AzureReposService createSingleIssueComment',
                error,
                metadata: { params },
            });
            return null;
        }
    }

    async getCheckEvidence(
        params: GetCheckEvidenceParams,
    ): Promise<CheckEvidence[]> {
        const { organizationAndTeamData, repository, prNumber } = params;

        // Azure attaches statuses to the pull request, not to a commit; with
        // no PR to address there is nothing to read.
        if (!prNumber) {
            return [];
        }

        try {
            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const statuses =
                await this.azureReposRequestHelper.getPullRequestStatuses({
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                });

            return (statuses ?? []).map((status) =>
                this.mapAzureBuildStatus(status),
            );
        } catch (error) {
            this.logger.warn({
                message: 'Failed to read Azure pull request statuses',
                context: AzureReposService.name,
                error,
                metadata: { repository: repository.name, prNumber },
            });
            return [];
        }
    }

    private mapAzureBuildStatus(status: {
        id: number;
        state: string;
        context?: { name?: string; genre?: string };
        targetUrl?: string;
        updatedDate?: string;
    }): CheckEvidence {
        const unfinished =
            status.state === 'pending' || status.state === 'notSet';
        const name = status.context?.genre
            ? `${status.context.genre}/${status.context?.name ?? ''}`
            : (status.context?.name ?? '');

        return {
            id: String(status.id),
            name,
            status: unfinished ? 'in_progress' : 'completed',
            conclusion: unfinished
                ? null
                : this.mapAzureConclusion(status.state),
            url: status.targetUrl ?? null,
            completedAt: unfinished ? null : (status.updatedDate ?? null),
            platform: PlatformType.AZURE_REPOS,
        };
    }

    private mapAzureConclusion(state: string): CheckEvidenceConclusion | null {
        switch (state) {
            case 'succeeded':
                return 'success';
            case 'failed':
            case 'error':
                return 'failure';
            case 'notApplicable':
                return 'skipped';
            default:
                return null;
        }
    }

    async getPullRequestReviewComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        filters: {
            repository: { id: string };
            pullRequestNumber: number;
        };
    }): Promise<any[] | null> {
        try {
            const { organizationAndTeamData, filters } = params;
            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                filters.repository.id,
            );

            const threads =
                await this.azureReposRequestHelper.getPullRequestComments({
                    orgName,
                    token,
                    projectId,
                    repositoryId: filters.repository.id,
                    prId: filters.pullRequestNumber,
                });

            if (!threads?.length) {
                return [];
            }

            const comments = threads?.flatMap((thread) => {
                const commitId =
                    thread.pullRequestThreadContext?.commitId ?? null;

                return (thread.comments ?? [])
                    ?.filter((note) => !!note.content?.trim())
                    ?.map((note) => ({
                        id: note.id,
                        threadId: thread.id,
                        commentType: note?.commentType,
                        body: note.content,
                        createdAt: note.publishedDate,
                        originalCommit: commitId,
                        isResolved: RESOLVED_THREAD_STATUSES.has(
                            thread?.status,
                        ),
                        author: {
                            id: note.author?.id,
                            username: note.author?.uniqueName,
                            name: note.author?.displayName,
                        },
                    }));
            });

            // Group comments by threadId
            const groupedComments = comments.reduce((acc, comment) => {
                if (!acc[comment.threadId]) {
                    acc[comment.threadId] = [];
                }
                acc[comment.threadId].push(comment);

                return acc;
            }, {});

            // Creates final comment array with replies
            const commentsWithReplyArray = Object.values(
                groupedComments,
            ).flatMap((group: any) => {
                // Sort Comments by created_at
                group.sort(
                    (a, b) =>
                        new Date(a.createdAt).getTime() -
                        new Date(b.createdAt).getTime(),
                );

                // The first comment of the sorted group will be the parent
                const parentComment = {
                    ...group[0],
                    replies: [],
                };

                // The rest are replies
                parentComment.replies = group.slice(1);

                return parentComment;
            });

            return commentsWithReplyArray.sort(
                (a, b) =>
                    new Date(b.createdAt).getTime() -
                    new Date(a.createdAt).getTime(),
            );
        } catch (error) {
            this.logger.error({
                message: 'Failed to get pull request review comment',
                context: AzureReposService.name,
                serviceName: 'AzureReposService getPullRequestReviewComment',
                error,
                metadata: { params },
            });
            return null;
        }
    }

    async getAllCommentsInPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        prNumber: number;
        /** Throw a failed listing instead of answering null, as the other platforms do. */
        failOnError?: boolean;
    }): Promise<any[] | null> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;

            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const threads =
                await this.azureReposRequestHelper.getPullRequestComments({
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                });

            if (!threads?.length) {
                return [];
            }

            const comments = threads?.flatMap((thread) => {
                const commitId =
                    thread.pullRequestThreadContext?.commitId ?? null;

                return (thread.comments ?? [])
                    ?.filter((note) => !!note.content?.trim())
                    ?.map((note) => ({
                        id: note.id,
                        threadId: thread.id,
                        commentType: note?.commentType,
                        body: note.content,
                        createdAt: note.publishedDate,
                        isResolved: RESOLVED_THREAD_STATUSES.has(
                            thread?.status,
                        ),
                        originalCommit: commitId,
                        author: {
                            id: note.author?.id,
                            username: note.author?.uniqueName,
                            name: note.author?.displayName,
                        },
                    }));
            });

            return comments;
        } catch (error) {
            this.logger.error({
                message: 'Failed to get all comments in pull request',
                context: AzureReposService.name,
                serviceName: 'AzureReposService',
                error,
                metadata: { params },
            });
            if (params.failOnError) throw error;
            return null;
        }
    }

    async getLanguageRepository(params: any): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository } = params;

            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const data =
                await this.azureReposRequestHelper.getLanguageRepository({
                    orgName,
                    token,
                    projectId,
                });

            const languages = data?.languageBreakdown ?? [];

            if (!languages?.length) {
                return '';
            }

            const main = languages.reduce((a, b) =>
                (b.languagePercentage ?? 0) > (a.languagePercentage ?? 0)
                    ? b
                    : a,
            );

            return main?.name ?? '';
        } catch (error) {
            this.logger.error({
                message: 'Failed to get language repository',
                context: AzureReposService.name,
                serviceName: 'AzureReposService',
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
            headSha,
        } = params;

        try {
            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );
            if (!projectId) {
                throw new Error('Repository project not found');
            }

            // Every push is an iteration that keeps its own source commit and
            // merge base, so the earlier head is still readable after a rebase,
            // and neither `baseBranch` nor `baseSha` is needed (#2872).
            const iterations = await this.azureReposRequestHelper.getIterations(
                {
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                },
            );
            const iteration = [...(iterations ?? [])]
                .reverse()
                .find((it) => it?.sourceRefCommit?.commitId === headSha);
            const baseCommitId =
                iteration?.commonRefCommit?.commitId ??
                iteration?.targetRefCommit?.commitId;
            if (!iteration || !baseCommitId) {
                throw new Error('No PR iteration had this head');
            }

            const changes = await this.azureReposRequestHelper.getChanges({
                orgName,
                token,
                projectId,
                repositoryId: repository.id,
                pullRequestId: prNumber,
                iterationId: iteration.id,
            });
            const entries = (changes ?? []).filter(
                (change) => change.item?.path || change?.originalPath,
            );

            const limit = pLimit(AzureReposService.FILE_CONTENT_CONCURRENCY);
            const files = await Promise.all(
                entries.map((change) =>
                    limit(() =>
                        this._generateFileDiffForAzure({
                            orgName,
                            token,
                            projectId,
                            repositoryId: repository.id,
                            filePath: change.item?.path || change?.originalPath,
                            baseCommitId,
                            targetCommitId: headSha,
                            changeType: change.changeType,
                            rethrowRetryable: true,
                            logContext: {
                                organizationId:
                                    organizationAndTeamData?.organizationId,
                                teamId: organizationAndTeamData?.teamId,
                                prNumber,
                            },
                        }),
                    ),
                ),
            );
            if (files.some((file) => !file)) {
                throw new Error('Some file diffs could not be built');
            }

            return files as FileChange[];
        } catch (error) {
            // A rate limit is not a missing diff: the caller must not answer it
            // with a full review.
            if (is429Error(error)) throw error;
            this.logger.warn({
                message: `Could not read the diff of PR#${prNumber} at ${headSha}`,
                context: AzureReposService.name,
                error,
                metadata: {
                    organizationId: organizationAndTeamData?.organizationId,
                    repositoryId: repository?.id,
                    prNumber,
                    baseBranch,
                    headSha,
                    reason: 'compare_failed',
                },
            });
            return null;
        }
    }

    async getChangedFilesSinceLastCommit(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; project?: { id: string } };
        prNumber: number;
        lastCommit: any;
    }): Promise<FileChange[] | null> {
        try {
            const {
                organizationAndTeamData,
                repository,
                prNumber,
                lastCommit,
            } = params;
            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            // The caller builds this reference from the PR's repository, which
            // may carry no project at all: reading `project.id` straight out of
            // it sent the Azure calls to `/undefined/_apis/...`, a 404 that the
            // check below reads as "this PR changed nothing" (#2318). Every
            // other method of this adapter reads the project from the
            // integration config, so this one does too. A project that is
            // already on the reference is used as is, without the extra read.
            const projectId =
                repository.project?.id ??
                (await this.getProjectIdFromRepository(
                    organizationAndTeamData,
                    repository.id,
                ));

            if (!projectId) {
                this.logger.error({
                    message: `No project to read PR#${prNumber} from`,
                    context: this.getChangedFilesSinceLastCommit.name,
                    metadata: {
                        organizationId: organizationAndTeamData?.organizationId,
                        repositoryId: repository?.id,
                        prNumber,
                        reason: 'missing_project',
                    },
                });
                return null;
            }

            // Obter detalhes do PR
            const pr = await this.azureReposRequestHelper.getPullRequestDetails(
                {
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                },
            );

            const targetCommitId = pr.lastMergeSourceCommit?.commitId;

            if (!targetCommitId) {
                this.logger.error({
                    message: `Não foi possível determinar o commit alvo para o PR #${prNumber}`,
                    context: this.getChangedFilesSinceLastCommit.name,
                    metadata: { prNumber, targetCommitId },
                });
                return null;
            }

            // Obter o diff entre lastCommit e targetCommitId
            const diffResponse = await this.azureReposRequestHelper.getDiff({
                orgName,
                token,
                projectId,
                repositoryId: repository.id,
                baseCommit: lastCommit.sha,
                targetCommitId,
            });

            // A partial list can leave out every PR file, which reads as
            // "nothing new" (#2268); the caller has to know it is unreadable.
            if (!diffResponse.allChangesIncluded) {
                this.logger.warn({
                    message: `Diff of PR#${prNumber} since ${lastCommit.sha} was not read in full`,
                    context: AzureReposService.name,
                    metadata: {
                        organizationId: organizationAndTeamData?.organizationId,
                        repositoryId: repository?.id,
                        prNumber,
                        baseCommit: lastCommit.sha,
                        targetCommitId,
                        entriesRead: diffResponse.changes.length,
                        reason: 'diff_incomplete',
                    },
                });
                return null;
            }

            const fileChanges = diffResponse.changes.filter(
                (change) => change?.item?.gitObjectType === 'blob',
            );

            if (!fileChanges.length) {
                return [];
            }

            // Get the PR file list to filter out files that came from merge commits
            // Uses the last iteration's changes, which represents files relative to the target branch
            const iterations = await this.azureReposRequestHelper.getIterations(
                {
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                },
            );

            const lastIteration = iterations?.[iterations.length - 1];
            // Without the PR's own files every merged-in blob would be diffed,
            // one request each.
            if (!lastIteration) {
                this.logger.warn({
                    message: `No iteration to filter the diff of PR#${prNumber} since ${lastCommit.sha}`,
                    context: AzureReposService.name,
                    metadata: {
                        organizationId: organizationAndTeamData?.organizationId,
                        repositoryId: repository?.id,
                        prNumber,
                        reason: 'pr_files_unavailable',
                    },
                });
                return null;
            }
            let prFileNames: Set<string> | null = null;

            if (lastIteration) {
                const prChanges = await this.azureReposRequestHelper.getChanges(
                    {
                        orgName,
                        token,
                        projectId,
                        repositoryId: repository.id,
                        pullRequestId: prNumber,
                        iterationId: lastIteration.id,
                    },
                );

                prFileNames = new Set(
                    prChanges
                        .filter((c) => c?.item?.path)
                        .map((c) => c.item.path),
                );
            }

            const changedFiles: FileChange[] = [];

            for (const change of fileChanges) {
                const filePath = change.item?.path;
                if (!filePath) continue;

                // Filter: only process files that belong to the PR
                if (prFileNames && !prFileNames.has(filePath)) continue;

                const fileDiff = await this._generateFileDiffForAzure({
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    filePath,
                    baseCommitId: lastCommit.sha,
                    targetCommitId,
                    changeType: change.changeType,
                    // A rate-limited or unreachable file is not an unchanged one
                    rethrowRetryable: true,
                    logContext: {
                        organizationId: organizationAndTeamData?.organizationId,
                        teamId: organizationAndTeamData?.teamId,
                        prNumber,
                    },
                });

                if (fileDiff) {
                    changedFiles.push({
                        filename: fileDiff.filename,
                        sha: fileDiff.sha,
                        status: fileDiff.status,
                        additions: fileDiff.additions,
                        deletions: fileDiff.deletions,
                        changes: fileDiff.changes,
                        patch: fileDiff.patch,
                        content: fileDiff.content,
                        blob_url: null,
                        raw_url: null,
                        contents_url: null,
                    });
                }
            }

            return changedFiles;
        } catch (error) {
            // A transport failure is not an empty listing either: let the job retry
            if (is429Error(error) || isTransientFetchError(error)) throw error;
            this.logger.error({
                message: `Failed to get changed files since last commit for PR #${params.prNumber}`,
                context: AzureReposService.name,
                serviceName: 'AzureReposService',
                error,
                metadata: { params },
            });
            return null;
        }
    }

    async createReviewComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; project: { id: string } };
        prNumber: number;
        lineComment: Comment;
        language: LanguageValue;
        suggestionCopyPrompt?: boolean;
    }): Promise<AzureRepoPRThread | null> {
        try {
            const {
                organizationAndTeamData,
                repository,
                prNumber,
                lineComment,
                language,
                suggestionCopyPrompt = true,
            } = params;
            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const translations = getTranslationsForLanguageByCategory(
                language,
                TranslationsCategory.ReviewComment,
            );

            const bodyFormatted = this.formatBodyForAzure(
                lineComment,
                repository,
                translations,
                suggestionCopyPrompt,
            );

            const thread =
                await this.azureReposRequestHelper.createReviewComment({
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                    filePath: lineComment.path,
                    start_line: lineComment.start_line,
                    line: lineComment.line,
                    commentContent: bodyFormatted,
                });

            return thread;
        } catch (error) {
            this.logger.error({
                message: `Error creating review comment for PR#${params.prNumber}`,
                context: 'AzureReposService',
                serviceName: 'createReviewComment',
                error,
                metadata: params,
            });
            return null;
        }
    }

    async getRepositoryContentFile(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string; project: { id: string } };
        file: { filename: string };
        pullRequest: { number: number };
        throwOnReadError?: boolean;
    }): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository, file, pullRequest } =
                params;
            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            // Prefer PR commit when a PR number is present; otherwise, use branch (head/base/default)
            let content: { content: string } | null = null;

            const prNumber: number | undefined = (pullRequest as any)?.number;
            if (typeof prNumber === 'number' && !Number.isNaN(prNumber)) {
                try {
                    const commits =
                        await this.azureReposRequestHelper.getCommitsForPullRequest(
                            {
                                orgName,
                                token,
                                projectId,
                                repositoryId: repository.id,
                                prId: prNumber,
                            },
                        );

                    const latestCommit = commits[commits.length - 1];

                    if (latestCommit?.commitId) {
                        content =
                            await this.azureReposRequestHelper.getRepositoryContentFile(
                                {
                                    orgName,
                                    token,
                                    projectId,
                                    repositoryId: repository.id,
                                    commitId: latestCommit.commitId,
                                    filePath: file.filename,
                                },
                            );
                    }
                } catch {
                    // Ignore commit fetch errors and try branch fallback below
                }
            }

            if (!content) {
                let branch: string | undefined =
                    (pullRequest as any)?.head?.ref ||
                    (pullRequest as any)?.base?.ref;
                if (!branch) {
                    try {
                        branch = await this.getDefaultBranch({
                            organizationAndTeamData,
                            repository: {
                                id: repository.id,
                                name: repository.name,
                            },
                        });
                    } catch {
                        // Ignore error
                    }
                }

                if (branch) {
                    // Normalize refs/heads/* to plain branch name for Azure Items API
                    const normalizedBranch = branch.replace(
                        /^refs\/heads\//,
                        '',
                    );

                    try {
                        content =
                            await this.azureReposRequestHelper.getRepositoryContentFile(
                                {
                                    orgName,
                                    token,
                                    projectId,
                                    repositoryId: repository.id,
                                    branch: normalizedBranch,
                                    filePath: file.filename,
                                },
                            );
                    } catch (branchReadError) {
                        if (
                            params.throwOnReadError &&
                            isTransientProviderError(branchReadError)
                        ) {
                            throw branchReadError;
                        }
                        // Fallback: if branch lookup fails (e.g. deleted or PR merged), try latest PR commit again
                        const prNumberFallback: number | undefined = (
                            pullRequest as any
                        )?.number;
                        if (
                            typeof prNumberFallback === 'number' &&
                            !Number.isNaN(prNumberFallback)
                        ) {
                            try {
                                const commitsFallback =
                                    await this.azureReposRequestHelper.getCommitsForPullRequest(
                                        {
                                            orgName,
                                            token,
                                            projectId,
                                            repositoryId: repository.id,
                                            prId: prNumberFallback,
                                        },
                                    );
                                const latestCommitFallback =
                                    commitsFallback?.[
                                        commitsFallback.length - 1
                                    ];
                                if (latestCommitFallback?.commitId) {
                                    content =
                                        await this.azureReposRequestHelper.getRepositoryContentFile(
                                            {
                                                orgName,
                                                token,
                                                projectId,
                                                repositoryId: repository.id,
                                                commitId:
                                                    latestCommitFallback.commitId,
                                                filePath: file.filename,
                                            },
                                        );
                                }
                            } catch {
                                // Ignore error
                            }
                        }
                    }
                }
            }

            return {
                data: {
                    content: content?.content ?? '',
                    encoding: 'utf-8',
                },
            };
        } catch (error) {
            this.logger.error({
                message: 'Error to get repository content file',
                context: this.getRepositoryContentFile.name,
                error,
                metadata: { params },
            });
            if (params.throwOnReadError && isTransientProviderError(error)) {
                throw error;
            }
            return null;
        }
    }
    async getPullRequestByNumber(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string; project: { id: string } };
        prNumber: number;
    }): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;
            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const pr = await this.azureReposRequestHelper.getPullRequestDetails(
                {
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                },
            );

            if (!pr) {
                return null;
            }

            return {
                ...pr,
                body: pr.description ?? '',
            };
        } catch (error) {
            this.logger.error({
                message: 'Error to get pull request by number',
                context: this.getPullRequestByNumber.name,
                error,
                metadata: { params },
            });
            return null;
        }
    }

    async getCommitsForPullRequestForCodeReview(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string; project: { id: string } };
        prNumber: number;
    }): Promise<any[] | null> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;
            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const commits =
                await this.azureReposRequestHelper.getCommitsForPullRequest({
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                });

            const enriched = await Promise.all(
                commits.map(async (commit) => {
                    const authorName =
                        commit.author?.email || commit.author?.username || null;

                    let userId: string | null = null;

                    if (authorName) {
                        try {
                            const user = await this.getUserByUsername({
                                organizationAndTeamData,
                                username: authorName,
                            });
                            userId = user?.descriptor ?? user?.originId ?? null;
                        } catch {
                            userId = null;
                        }
                    }

                    let commitParents: string[] = commit.parents || null;

                    if (!commitParents) {
                        try {
                            const commitDetails =
                                await this.azureReposRequestHelper.getCommit({
                                    orgName,
                                    token,
                                    projectId,
                                    repositoryId: repository.id,
                                    commitId: commit.commitId,
                                });
                            commitParents = commitDetails.parents || [];
                        } catch {
                            commitParents = [];
                        }
                    }

                    return {
                        sha: commit.commitId,
                        message: commit.comment,
                        created_at: commit.author?.date,
                        author: {
                            name: commit.author?.name,
                            email: commit.author?.email,
                            date: commit.author?.date,
                            username: authorName,
                            id: userId,
                        },
                        parents:
                            commitParents
                                ?.map((p) => ({
                                    sha: p ?? '',
                                }))
                                ?.filter((p) => p.sha) ?? [],
                    };
                }),
            );

            return enriched.sort(
                (a, b) =>
                    new Date(a.created_at).getTime() -
                    new Date(b.created_at).getTime(),
            );
        } catch (error) {
            this.logger.error({
                message:
                    'Error to get commits for pull request for code review',
                context: this.getCommitsForPullRequestForCodeReview.name,
                error,
                metadata: { params },
            });
            // A 429 or a transport failure means "we couldn't fetch the
            // commits", NOT "the PR has no commits" — swallowing it as null
            // makes createLineComments anchor nothing and the review ships
            // with zero inline comments while reporting success (same class
            // observed live on the bitbucket path, 2026-07-29), and neither
            // does a refused credential (#2202). Re-throw so callers can tell
            // an empty list apart from a failed fetch.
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
        body: string;
        resolved?: boolean;
    }): Promise<any | null> {
        try {
            const {
                organizationAndTeamData,
                repository,
                prNumber,
                body,
                resolved,
            } = params;

            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const comment =
                await this.azureReposRequestHelper.createIssueComment({
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                    comment: body,
                    resolved,
                });

            if (!comment?.comments?.[0]?.id) {
                throw new Error(
                    `Failed to create issue comment PR#${prNumber}`,
                );
            }

            this.logger.log({
                message: `Created issue comment for PR#${prNumber}`,
                context: this.createIssueComment.name,
                metadata: { params },
            });

            // Modify return object to match expected format
            return {
                ...comment,
                id: comment?.comments?.[0]?.id,
                threadId: comment.id,
            };
        } catch (error) {
            this.logger.error({
                message: 'Error to create issue comment',
                context: this.createIssueComment.name,
                error,
                metadata: { params },
            });
            return null;
        }
    }

    async updateIssueComment(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string; project: { id: string } };
        prNumber: number;
        commentId: number;
        body: string;
        threadId?: number;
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
                threadId,
            } = params;
            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            return await this.azureReposRequestHelper.updateCommentOnPullRequest(
                {
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prNumber,
                    threadId,
                    commentId,
                    content: body,
                },
            );
        } catch (error) {
            this.logger.error({
                message: 'Error updating comment',
                context: this.updateIssueComment.name,
                error,
                metadata: { params },
            });
            if (params.failOnError) throw error;
            return null;
        }
    }

    async updateDescriptionInPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; project: { id: string } };
        prNumber: number;
        summary: string;
    }): Promise<any | null> {
        try {
            const { organizationAndTeamData, repository, prNumber, summary } =
                params;
            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const updatedPR =
                await this.azureReposRequestHelper.updatePullRequestDescription(
                    {
                        orgName,
                        token,
                        projectId,
                        repositoryId: repository.id,
                        prId: prNumber,
                        description: summary,
                    },
                );

            return updatedPR;
        } catch (error) {
            this.logger.error({
                message: `Failed to update description in pull request #${params.prNumber}`,
                context: AzureReposService.name,
                serviceName: 'AzureReposService',
                error,
                metadata: { params },
            });
            // The summary step reports a failed write only when it throws, as
            // on GitHub and GitLab; returning null read as a success (#2380).
            throw error;
        }
    }

    async getDefaultBranch(params: any): Promise<string> {
        const { organizationAndTeamData, repository } = params;

        const { orgName, token } = await this.getAuthDetails(
            organizationAndTeamData,
        );

        const projectId = await this.getProjectIdFromRepository(
            organizationAndTeamData,
            repository.id,
        );

        const defaultBranch =
            await this.azureReposRequestHelper.getDefaultBranch({
                orgName,
                token,
                projectId,
                repositoryId: repository.id,
            });

        return defaultBranch;
    }

    // ---- Kody Runtime (code-management.interface.ts): the source archive and the reads its trigger makes ----

    /** The connection the Runtime reads with; throws `unsupported_auth` without a PAT. */
    private async runtimeSourceOf(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<AzureRuntimeSource> {
        return azureRuntimeSourceOf(
            await this.getAuthDetails(organizationAndTeamData),
            decrypt,
        );
    }

    /** A server is dialed through the guard every org-typed Git server goes through. */
    private runtimeFetch(
        source: AzureRuntimeSource,
        url: string,
        accept: string,
        signal?: AbortSignal,
    ): Promise<Response> {
        const send: typeof fetch = source.server
            ? integrationGuardedFetch(undefined, 'Git server')
            : fetch;
        return send(url, {
            headers: {
                Authorization: source.authorization,
                Accept: accept,
                ...AZURE_DEVOPS_AUTH_HEADERS,
            },
            // A redirect could carry the PAT to another host: none is followed.
            redirect: 'manual',
            signal,
        });
    }

    /**
     * The Runtime archive: the Items API zip of the whole tree at one commit
     * (Azure Repos serves no tarball), downloaded with the stored PAT.
     */
    async streamRepositoryArchive(
        params: RepositoryArchiveRequest,
    ): Promise<RepositoryArchiveAnswer> {
        const { organizationAndTeamData, repository, sha } = params;
        if (!repository?.id || !COMMIT_SHA_PATTERN.test(sha)) {
            throw new RepositoryDownloadTokenError(
                'invalid_repository_id',
                'A source archive needs the Azure Repos repository id and a full commit SHA',
            );
        }
        const source = await this.runtimeSourceOf(organizationAndTeamData);
        const projectId = await this.runtimeProjectIdOf(
            organizationAndTeamData,
            repository.id,
        );
        // Not in the team's repository listing: the repository is not there for this team.
        if (!projectId) return { status: 404 };
        const response = await this.runtimeFetch(
            source,
            azureArchiveUrl(source.apiBase, projectId, repository.id, sha),
            'application/zip',
            params.signal,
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
            format: 'zip',
            apiHost: source.apiHost,
        };
    }

    /** dev.azure.com, or the Azure DevOps Server host, from the stored connection only. */
    async repositorySourceApiHost(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<string> {
        return (await this.runtimeSourceOf(organizationAndTeamData)).apiHost;
    }

    /** The repository's default branch and the commit its ref points at (refs API). */
    async getDefaultBranchHead(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; owner?: string };
    }): Promise<{ branch: string; sha: string } | null> {
        const { organizationAndTeamData, repository } = params;
        const source = await this.runtimeSourceOf(organizationAndTeamData);
        const projectId = await this.runtimeProjectIdOf(
            organizationAndTeamData,
            repository.id,
        );
        if (!projectId) return null;
        const repo = await this.runtimeJson<{ defaultBranch?: string }>(
            source,
            azureRepositoryUrl(source.apiBase, projectId, repository.id),
        );
        // An empty repository has no defaultBranch.
        const ref = repo?.defaultBranch;
        if (!ref?.startsWith('refs/heads/')) return null;
        const branch = ref.slice('refs/heads/'.length);
        const refs = await this.runtimeJson<{
            value?: Array<{ name?: string; objectId?: string }>;
        }>(
            source,
            azureBranchRefUrl(source.apiBase, projectId, repository.id, branch),
        );
        const sha = refs?.value
            ?.find((r) => r?.name === ref)
            ?.objectId?.toLowerCase();
        return sha && COMMIT_SHA_PATTERN.test(sha) ? { branch, sha } : null;
    }

    /** One file's text at an exact commit; null when not there, an error past maxBytes. */
    async getFileContentAtRef(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string; owner?: string };
        path: string;
        ref: string;
        maxBytes: number;
    }): Promise<string | null> {
        const { organizationAndTeamData, repository, path, ref, maxBytes } =
            params;
        // Commit only: a branch name would move under the caller.
        if (!COMMIT_SHA_PATTERN.test(ref)) {
            throw new Error('getFileContentAtRef needs a full commit SHA');
        }
        const source = await this.runtimeSourceOf(organizationAndTeamData);
        const projectId = await this.runtimeProjectIdOf(
            organizationAndTeamData,
            repository.id,
        );
        if (!projectId) return null;
        const item = await this.runtimeJson<{
            isFolder?: boolean;
            gitObjectType?: string;
            content?: string;
        }>(
            source,
            azureItemAtCommitUrl(
                source.apiBase,
                projectId,
                repository.id,
                path,
                ref,
            ),
        );
        if (
            !item ||
            item.isFolder ||
            (item.gitObjectType && item.gitObjectType !== 'blob')
        ) {
            return null;
        }
        const content = typeof item.content === 'string' ? item.content : '';
        if (Buffer.byteLength(content, 'utf8') > maxBytes) {
            throw new Error(`File ${path} is larger than ${maxBytes} bytes`);
        }
        return content;
    }

    /**
     * A pull request comment as Azure Repos stores it. A comment id is unique
     * only within its thread, so the thread is required: given apart, or in
     * the Kody Runtime's id, the thread id followed by the comment id padded
     * to 6 digits (azure-runtime-events.ts azureRuntimeCommentId).
     */
    async readComment(
        params: ReadCommentParams,
    ): Promise<StoredComment | null | undefined> {
        const named = Number(params.commentId);
        const inRuntimeId =
            params.threadId === undefined && named > 999_999;
        const commentId = inRuntimeId ? named % 1_000_000 : named;
        const threadId = inRuntimeId
            ? Math.floor(named / 1_000_000)
            : Number(params.threadId);
        const pullRequestId = Number(params.pullRequestNumber);
        if (
            !Number.isSafeInteger(named) ||
            !Number.isSafeInteger(commentId) ||
            !Number.isSafeInteger(threadId) ||
            !Number.isSafeInteger(pullRequestId) ||
            !params.repository.id
        ) {
            return undefined;
        }
        try {
            const { orgName, token } = await this.getAuthDetails(
                params.organizationAndTeamData,
            );
            const projectId = await this.getProjectIdFromRepository(
                params.organizationAndTeamData,
                params.repository.id,
            );
            if (!orgName || !token || !projectId) {
                return undefined;
            }
            const threads =
                await this.azureReposRequestHelper.getPullRequestComments({
                    orgName,
                    token,
                    projectId,
                    repositoryId: params.repository.id,
                    prId: pullRequestId,
                });
            const comment = threads
                ?.find((thread) => Number(thread.id) === threadId)
                ?.comments?.find((c) => Number(c.id) === commentId);
            if (!comment || (comment as { isDeleted?: boolean }).isDeleted) {
                return null;
            }
            return {
                login: comment.author?.uniqueName ?? '',
                authorId: comment.author?.id || undefined,
                body: comment.content ?? '',
                pullRequestNumber: pullRequestId,
            };
        } catch (error) {
            if (providerErrorStatus(error) === 404) {
                return null;
            }
            this.logger.warn({
                message: 'Could not read a pull request comment',
                context: AzureReposService.name,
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
     * Not answered (undefined): Azure DevOps evaluates a repository's
     * Contribute permission only for the caller's own identity (Security >
     * Permissions), and the PAT is not the commenter's, so no reliable
     * per-user answer exists. The Runtime trigger then fails closed.
     */
    async userCanWrite(_params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name?: string; owner?: string };
        userId?: string | number;
        login?: string;
    }): Promise<boolean | undefined> {
        return undefined;
    }

    /** A JSON read: 404 is null, any other non-200 throws (status only, never the credential). */
    private async runtimeJson<T>(
        source: AzureRuntimeSource,
        url: string,
    ): Promise<T | null> {
        const response = await this.runtimeFetch(
            source,
            url,
            'application/json',
        );
        if (response.status === 404) {
            await response.body?.cancel().catch(() => undefined);
            return null;
        }
        if (response.status !== 200) {
            await response.body?.cancel().catch(() => undefined);
            throw new Error(`Azure Repos answered ${response.status}`);
        }
        return (await response.json()) as T;
    }

    async getPullRequestReviewComments(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
    }): Promise<PullRequestReviewComment[] | null> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;
            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const comments =
                await this.azureReposRequestHelper.getPullRequestComments({
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                });

            return comments
                .flatMap((thread) => {
                    // Azure records no resolver: who replied stands in for it,
                    // on every comment, since callers keep different ones.
                    const replyAuthors = threadReplyAuthors(thread);
                    return (thread.comments || []).map((comment) => ({
                        id: comment.id,
                        threadId: String(thread.id),
                        commentType: comment?.commentType,
                        body: comment.content ?? '',
                        createdAt: comment.publishedDate,
                        updatedAt: comment.lastUpdatedDate,
                        isResolved: RESOLVED_THREAD_STATUSES.has(
                            thread?.status,
                        ),
                        author: {
                            id: comment.author?.id,
                            username: comment.author?.displayName,
                            name: comment.author?.displayName,
                        },
                        replyAuthors,
                    }));
                })
                .filter((comment) => !hasKodyMarker(comment.body))
                .sort(
                    (a, b) =>
                        new Date(b.createdAt).getTime() -
                        new Date(a.createdAt).getTime(),
                );
        } catch (error) {
            this.logger.error({
                message: 'Error to get pull request review comments',
                context: this.getPullRequestReviewComments.name,
                error,
                metadata: { params },
            });
            return null;
        }
    }

    /**
     * File-level threads only: a PR-level finding is saved under its first
     * comment's id, which is 1 in every thread and so names no thread.
     */
    async getAnsweredReviewThreads(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: Partial<Repository>;
        prNumber: number;
        withReplyAuthors?: boolean;
    }): Promise<Map<string, ReviewThreadPerson[]> | null> {
        const { organizationAndTeamData, repository, prNumber } = params;
        try {
            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            const threads =
                await this.azureReposRequestHelper.getPullRequestComments({
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                });

            return answeredReviewThreads(
                (threads ?? [])
                    .filter(
                        (thread) => !thread?.isDeleted && thread?.threadContext,
                    )
                    .map((thread) => ({
                        rootIds: [thread.id],
                        replies: threadReplies(thread).map((comment) => ({
                            body: comment.content,
                            author: azurePerson(comment.author),
                        })),
                    })),
            );
        } catch (error) {
            this.logger.warn({
                message: `Could not read answered review threads for PR#${prNumber}`,
                context: AzureReposService.name,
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

    async getCloneParams(params: {
        repository: Pick<
            Repository,
            'id' | 'defaultBranch' | 'fullName' | 'name'
        >;
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<GitCloneParams> {
        try {
            const azureAuthDetail = await this.getAuthDetails(
                params.organizationAndTeamData,
            );

            if (!azureAuthDetail) {
                throw new BadRequestException('Installation not found');
            }

            const repositories = await this.getRepositories({
                organizationAndTeamData: params.organizationAndTeamData,
            });

            const repository = repositories.find(
                (repo) => repo.id === params?.repository?.id,
            );

            if (!repository) {
                throw new BadRequestException('Repository not found');
            }

            return {
                organizationId: params?.organizationAndTeamData?.organizationId,
                repositoryId: params?.repository?.id,
                repositoryName: params?.repository?.name,
                url: repository.http_url,
                branch: params?.repository?.defaultBranch,
                provider: PlatformType.AZURE_REPOS,
                auth: {
                    type: azureAuthDetail.authMode,
                    token: decrypt(azureAuthDetail.token),
                },
            };
        } catch (error) {
            this.logger.error({
                message: `Failed to clone repository ${params?.repository?.fullName} from Azure Repos`,
                context: this.getCloneParams.name,
                error: error,
                metadata: { params },
            });
            return null;
        }
    }

    async getApprovalTeamMembership(
        params: ApprovalTeamMembershipParams,
    ): Promise<ApprovalTeamMembership> {
        try {
            const auth = await this.getAuthDetails(
                params.organizationAndTeamData,
            );
            const projectId = await this.getProjectIdFromRepository(
                params.organizationAndTeamData,
                params.repository.id,
            );
            if (!auth?.orgName || !auth.token || !projectId)
                return 'unavailable';
            return await this.azureReposRequestHelper.getApprovalTeamMembership(
                {
                    ...auth,
                    projectId,
                    team: params.team,
                    author: params.author,
                },
            );
        } catch {
            return 'unavailable';
        }
    }

    async getAuthDetails(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<AzureReposAuthDetail> {
        try {
            const azureAuthDetail =
                await this.integrationService.getPlatformAuthDetails<AzureReposAuthDetail>(
                    organizationAndTeamData,
                    PlatformType.AZURE_REPOS,
                );

            return {
                ...azureAuthDetail,
                authMode: azureAuthDetail?.authMode || AuthMode.TOKEN,
            };
        } catch (err) {
            this.logger.error({
                message: 'Error to get auth details',
                context: this.getAuthDetails.name,
                error: err,
                metadata: {
                    organizationAndTeamData,
                },
            });
        }
    }

    async getCurrentUser(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<any | null> {
        try {
            const authDetails = await this.getAuthDetails(
                params.organizationAndTeamData,
            );

            if (!authDetails?.orgName || !authDetails?.token) {
                return null;
            }

            const { orgName, token } = authDetails;
            assertAzureOrganizationName(orgName);

            const instance = axios.create({
                baseURL: `https://vssps.dev.azure.com/${orgName}`,
                headers: {
                    'Authorization': `Basic ${Buffer.from(`:${decrypt(token)}`).toString('base64')}`,
                    'Content-Type': 'application/json',
                    ...AZURE_DEVOPS_AUTH_HEADERS,
                },
            });

            const { data } = await instance.get(
                '/_apis/profile/profiles/me?api-version=7.1-preview',
            );

            const descriptor = await this.resolveCurrentUserDescriptor({
                instance,
                profile: data,
                orgName,
            });

            const normalizedUser = {
                ...data,
                descriptor,
                originId: data?.id,
            };

            if (descriptor) {
                normalizedUser.id = descriptor;
            }

            return normalizedUser || null;
        } catch (error) {
            this.logger.error({
                message: 'Error retrieving current Azure Repos user',
                context: AzureReposService.name,
                serviceName: 'AzureReposService getCurrentUser',
                error: error,
                metadata: params,
            });
            return null;
        }
    }

    private async resolveCurrentUserDescriptor(params: {
        instance: AxiosInstance;
        profile?: any;
        orgName: string;
    }): Promise<string | undefined> {
        const { instance, profile, orgName } = params;

        const descriptorFromProfile =
            profile?.coreAttributes?.SubjectDescriptor?.value ||
            profile?.coreAttributes?.Descriptor?.value ||
            profile?.descriptor;

        if (descriptorFromProfile) {
            return descriptorFromProfile;
        }

        try {
            const { data } = await instance.get(
                '/_apis/connectionData?connectOptions=IncludeServices&api-version=7.1-preview',
            );

            const descriptorFromConnection =
                data?.authenticatedUser?.subjectDescriptor ??
                data?.authenticatedUser?.descriptor;

            if (descriptorFromConnection) {
                return descriptorFromConnection;
            }
        } catch (error) {
            this.logger.warn({
                message:
                    'Failed to fetch connectionData while resolving Azure descriptor',
                context: AzureReposService.name,
                serviceName: 'AzureReposService getCurrentUser',
                error,
                metadata: { orgName },
            });
        }

        if (profile?.id) {
            try {
                const { data } = await instance.get(
                    `/_apis/graph/descriptors/${profile.id}?api-version=7.1-preview.1`,
                );
                return data?.value;
            } catch (error) {
                this.logger.warn({
                    message:
                        'Failed to map Azure storage key to descriptor for current user',
                    context: AzureReposService.name,
                    serviceName: 'AzureReposService getCurrentUser',
                    error,
                    metadata: { orgName },
                });
            }
        }

        return undefined;
    }

    /**
     * Subscribes the given repositories without pruning anything: only the
     * full pass in `createWebhook` knows the whole selection. Shares that
     * pass's in-process slot so the two never build subscriptions from the
     * same stale snapshot.
     */
    async ensureRepositoryWebhooks(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositories: Repositories[];
    }): Promise<WebhookSetupResult> {
        const { organizationAndTeamData, repositories = [] } = params;
        const labels = {
            provider: 'Azure DevOps',
            permissionHint:
                'Creating service hook subscriptions needs the "Edit subscriptions" permission on the project (Project Administrators have it).',
        };

        if (!repositories.length) {
            return { configured: [], failed: {}, notAttempted: [] };
        }

        const passKey = `${organizationAndTeamData?.organizationId}:${organizationAndTeamData?.teamId}`;

        if (!(await this.waitForWebhookPassSlot(passKey))) {
            // Running beside the full pass would build from the same stale
            // snapshot, and freeing the slot afterwards would drop its claim.
            this.logger.warn({
                message:
                    'Azure DevOps webhook setup deferred: a full pass still holds the slot',
                context: AzureReposService.name,
                metadata: {
                    organizationAndTeamData,
                    repositoryCount: repositories.length,
                },
            });
            return {
                configured: [],
                failed: {},
                notAttempted: repositories.map((repo) => String(repo.id)),
                deferred: {
                    reason: 'Waiting: another webhook setup was running for this team. It will be retried on the next sync.',
                },
            };
        }
        azureWebhookPassInFlight.add(passKey);

        try {
            const passId = `ensure-${Date.now().toString(36)}-${(azureWebhookPassSeq += 1)}`;
            let azureAuthDetail: AzureReposAuthDetail;
            let existingSubscriptions: AzureRepoSubscription[];

            try {
                if (!process.env.GLOBAL_AZURE_REPOS_CODE_MANAGEMENT_WEBHOOK) {
                    throw new Error(
                        'The Azure DevOps webhook URL is not configured (GLOBAL_AZURE_REPOS_CODE_MANAGEMENT_WEBHOOK)',
                    );
                }

                azureAuthDetail = await this.getAuthDetails(
                    organizationAndTeamData,
                );

                existingSubscriptions =
                    await this.azureReposRequestHelper.listSubscriptions({
                        orgName: azureAuthDetail.orgName,
                        token: azureAuthDetail.token,
                    });
            } catch (error) {
                this.logger.error({
                    message: 'Could not start Azure DevOps webhook setup',
                    context: AzureReposService.name,
                    error,
                    metadata: {
                        organizationAndTeamData,
                        repositoryCount: repositories.length,
                    },
                });
                return failWebhookSetupForAll(repositories, error, labels);
            }

            const subscriptionIndex = new Map<
                string,
                AzureRepoSubscription[]
            >();
            for (const subscription of existingSubscriptions ?? []) {
                const key = AzureReposService.subscriptionKey(
                    subscription.publisherInputs?.projectId,
                    subscription.publisherInputs?.repository,
                    subscription.eventType,
                );
                subscriptionIndex.set(key, [
                    ...(subscriptionIndex.get(key) ?? []),
                    subscription,
                ]);
            }

            const result = await runWebhookSetup(
                repositories,
                async (repo) => {
                    if (!repo?.project?.id) {
                        throw new Error(
                            'The repository has no Azure DevOps project id',
                        );
                    }

                    await this.createNotificationChannel(
                        repo.project.id,
                        azureAuthDetail.token,
                        azureAuthDetail.orgName,
                        String(repo.id),
                        passId,
                        subscriptionIndex,
                        organizationAndTeamData?.teamId,
                        {
                            rethrow: true,
                            signExisting: signsExistingWebhooks(azureAuthDetail),
                        },
                    );
                },
                labels,
            );

            this.logger.log({
                message: 'Azure DevOps webhook setup finished',
                context: AzureReposService.name,
                metadata: {
                    passId,
                    organizationAndTeamData,
                    configured: result.configured.length,
                    failed: Object.keys(result.failed).length,
                    notAttempted: result.notAttempted.length,
                },
            });

            return result;
        } finally {
            azureWebhookPassInFlight.delete(passKey);

            // A save that arrived meanwhile coalesced into this slot; its
            // full pass has to run now, or its selection never converges.
            if (azureWebhookPassRerunRequested.delete(passKey)) {
                void this.createWebhook(organizationAndTeamData);
            }
        }
    }

    /** How long a targeted webhook setup waits for a running full pass. */
    static WEBHOOK_PASS_WAIT_MS = 120_000;

    /** True once the slot is free; false when the wait ran out. */
    private async waitForWebhookPassSlot(passKey: string): Promise<boolean> {
        const deadline = Date.now() + AzureReposService.WEBHOOK_PASS_WAIT_MS;
        while (azureWebhookPassInFlight.has(passKey)) {
            if (Date.now() >= deadline) {
                return false;
            }
            await new Promise((resolve) =>
                setTimeout(
                    resolve,
                    Math.min(500, AzureReposService.WEBHOOK_PASS_WAIT_MS),
                ),
            );
        }
        return true;
    }

    async createWebhook(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<void> {
        const passKey = `${organizationAndTeamData?.organizationId}:${organizationAndTeamData?.teamId}`;

        if (azureWebhookPassInFlight.has(passKey)) {
            // A pass is already walking this org/team's selection. The web UI
            // saves in chunks of 50 and the backend fires this without
            // awaiting it, so a second pass starting now would read its
            // subscription snapshot before the first finished creating hooks
            // and both would create the same ones, leaving the repository with
            // duplicate subscriptions that deliver every PR event twice. Ask
            // the running pass to go around once more instead, so whatever
            // this save added still gets its hooks.
            azureWebhookPassRerunRequested.add(passKey);

            this.logger.log({
                message: `[AZURE-HOOKS] pass coalesced into the one already running | key=${passKey}`,
                context: this.createWebhook.name,
                metadata: { organizationAndTeamData },
            });

            return;
        }

        azureWebhookPassInFlight.add(passKey);

        try {
            do {
                azureWebhookPassRerunRequested.delete(passKey);

                const passId = `${Date.now().toString(36)}-${(azureWebhookPassSeq += 1)}`;

                await this.createWebhookPass(organizationAndTeamData, passId);
            } while (azureWebhookPassRerunRequested.has(passKey));
        } finally {
            azureWebhookPassInFlight.delete(passKey);
            azureWebhookPassRerunRequested.delete(passKey);
        }
    }

    private async createWebhookPass(
        organizationAndTeamData: OrganizationAndTeamData,
        passId: string,
    ): Promise<void> {
        try {
            const azureAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const repositories =
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                );

            // Only an array is a statement about what the team wants. A
            // missing integration and a missing config row both come back
            // nullish, and a failed read throws — none of them mean "nothing
            // is selected", and pruning against an unknown desired state would
            // delete every subscription the team has. An explicit empty array
            // does mean it, and must still reach the prune below.
            if (!Array.isArray(repositories)) {
                return null;
            }

            const selection = repositories as Repositories[];

            this.logger.log({
                message: `[AZURE-HOOKS] pass ${passId} START | converging ${selection.length} repositories | org=${organizationAndTeamData?.organizationId} team=${organizationAndTeamData?.teamId}`,
                context: this.createWebhook.name,
                metadata: {
                    passId,
                    organizationAndTeamData,
                    repositoryCount: selection.length,
                },
            });

            // One listing for the whole pass. The endpoint is
            // organization-wide with no server-side filter, so it costs the
            // same whether we are about to check one repository or two
            // hundred; running it per repository per event is what exhausted
            // the account's rate limit (issue #1956). A snapshot taken here is
            // safe because each repository/event pair is visited exactly once
            // per pass, so nothing this pass creates can be missed by its own
            // later lookups.
            let existingSubscriptions: AzureRepoSubscription[];

            try {
                existingSubscriptions =
                    await this.azureReposRequestHelper.listSubscriptions({
                        orgName: azureAuthDetail.orgName,
                        token: azureAuthDetail.token,
                    });
            } catch (error) {
                // The whole pass reads from this one snapshot, so losing it
                // means nothing is created and nothing is pruned for any
                // repository. Reported here rather than through the pass-level
                // catch, which cannot say which step failed, and returning
                // instead of throwing keeps the fire-and-forget caller intact.
                this.logger.error({
                    message: `[AZURE-HOOKS] pass ${passId} | subscription listing failed — no webhook created or pruned for any of the ${selection.length} selected repositories`,
                    context: this.createWebhook.name,
                    error: error,
                    metadata: {
                        passId,
                        organizationAndTeamData,
                        repositoryCount: selection.length,
                    },
                });

                return null;
            }

            // Converge down before converging up. Pruning first leaves at
            // most one subscription per repository and event, so the create
            // side below sees an unambiguous model and no subscription is
            // touched twice in one pass — otherwise a duplicate whose token
            // had expired got deleted by the create side and again by the
            // prune, while its freshly created replacement turned into a new
            // duplicate.
            //
            // Subscriptions carry the team, not the connection, so the prune
            // keeps whatever any Azure connection of the team selects: one
            // connection's pass must not unsubscribe another's repositories.
            // Unreadable selections prune nothing.
            const teamSelection = await this.teamAzureSelection(
                organizationAndTeamData,
            );
            if (!teamSelection) {
                this.logger.warn({
                    message: `[AZURE-HOOKS] pass ${passId} | the team's Azure selections could not be read; nothing pruned`,
                    context: this.createWebhook.name,
                    metadata: { passId, organizationAndTeamData },
                });
            }
            const { removed: pruned, surviving } = teamSelection
                ? await this.pruneSubscriptionsOutsideSelection({
                      passId,
                      orgName: azureAuthDetail.orgName,
                      token: azureAuthDetail.token,
                      selection: [...selection, ...teamSelection],
                      existingSubscriptions,
                      teamId: organizationAndTeamData?.teamId,
                  })
                : { removed: 0, surviving: existingSubscriptions };

            // One index for the whole pass. The create side used to rescan the
            // organization-wide snapshot once per repository per event type,
            // which grows with the organization rather than with the
            // selection. Keyed exactly like the prune step so the two cannot
            // disagree about what counts as the same subscription.
            const subscriptionIndex = new Map<
                string,
                AzureRepoSubscription[]
            >();

            for (const subscription of surviving) {
                const key = AzureReposService.subscriptionKey(
                    subscription.publisherInputs?.projectId,
                    subscription.publisherInputs?.repository,
                    subscription.eventType,
                );

                subscriptionIndex.set(key, [
                    ...(subscriptionIndex.get(key) ?? []),
                    subscription,
                ]);
            }

            let failures = 0;
            let sharedTokenKept = false;
            for (const repo of selection) {
                // Each failure is logged where it happens; the pass goes on.
                await this.createNotificationChannel(
                    repo?.project?.id,
                    azureAuthDetail.token,
                    azureAuthDetail.orgName,
                    repo.id,
                    passId,
                    subscriptionIndex,
                    organizationAndTeamData?.teamId,
                    {
                        rethrow: true,
                        signExisting: signsExistingWebhooks(azureAuthDetail),
                        onSharedTokenKept: () => {
                            sharedTokenKept = true;
                        },
                    },
                ).catch(() => {
                    failures += 1;
                });
            }

            // Every selected repository's subscriptions now carry its own
            // token, so the token used before can be refused for this
            // connection.
            if (selection.length && failures === 0 && !sharedTokenKept) {
                const integrationId = (
                    await this.integrationService.findOne({
                        organization: {
                            uuid: organizationAndTeamData.organizationId,
                        },
                        team: { uuid: organizationAndTeamData.teamId },
                        ...connectionScope(organizationAndTeamData),
                        platform: PlatformType.AZURE_REPOS,
                    })
                )?.uuid;
                if (integrationId) {
                    await this.authIntegrationService.markWebhooksSigned(
                        integrationId,
                    );
                }
            }

            this.logger.log({
                message: `[AZURE-HOOKS] pass ${passId} END | ${selection.length} repositories converged, ${pruned} stale subscriptions removed`,
                context: this.createWebhook.name,
                metadata: {
                    passId,
                    organizationAndTeamData,
                    repositoryCount: selection.length,
                    prunedSubscriptions: pruned,
                },
            });
        } catch (error) {
            this.logger.error({
                message: 'Error to create webhook',
                context: this.createWebhook.name,
                error: error,
                metadata: {
                    organizationAndTeamData,
                },
            });
        }
    }

    /**
     * Every repository the team's active Azure connections select, or null
     * when a selection cannot be read.
     */
    private async teamAzureSelection(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<Repositories[] | null> {
        try {
            const configs =
                (await this.integrationConfigService.findAllOfTeamByConfigKey(
                    IntegrationConfigKey.REPOSITORIES,
                    organizationAndTeamData,
                )) ?? [];
            return configs
                .filter(
                    (config) =>
                        config?.integration?.platform ===
                        PlatformType.AZURE_REPOS,
                )
                .flatMap((config) =>
                    Array.isArray(config.configValue)
                        ? (config.configValue as Repositories[])
                        : [],
                );
        } catch (error) {
            this.logger.error({
                message: "Could not read the team's Azure selections",
                context: AzureReposService.name,
                error,
                metadata: { organizationAndTeamData },
            });
            return null;
        }
    }

    async createAuthIntegration(params: any): Promise<any> {
        try {
            let res: {
                success: boolean;
                status?: CreateAuthIntegrationStatus;
                integrationId?: string;
            } = { success: true, status: CreateAuthIntegrationStatus.SUCCESS };
            if (params && params?.authMode === AuthMode.OAUTH) {
                throw new BadRequestException(
                    'Authenticating on Azure Devops Repos via OAuth not implemented',
                );
            } else if (
                params &&
                params?.authMode === AuthMode.TOKEN &&
                params.token
            ) {
                res = await this.authenticateWithToken({
                    organizationAndTeamData: params.organizationAndTeamData,
                    token: params.token,
                    orgUrl: params.orgUrl,
                    orgName: params.orgName,
                    newConnection: params.newConnection,
                });

                if (!res.success) {
                    throw new BadRequestException(
                        'Azure DevOps shows no repositories this token can read in the organization. Check the organization name and that the token has the Code (Read) scope.',
                    );
                }
            }

            this.mcpManagerService?.createKodusMCPIntegration(
                params.organizationAndTeamData.organizationId,
            );

            return res;
        } catch (err) {
            // authenticateWithToken logged its own failure; the exception
            // filter logs this answer.
            throw toIntegrationLinkError(err, 'Azure Repos');
        }
    }

    async authenticateWithToken(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        orgUrl: string;
        token: string;
        orgName: string;
        newConnection?: boolean;
    }): Promise<CreateAuthIntegrationResult> {
        try {
            const { organizationAndTeamData, token, orgUrl, orgName } = params;

            if (!isAzureOrganizationName(orgName)) {
                throw new BadRequestException(
                    'The organization name is not valid. Use the name as it appears in the Azure DevOps address, without slashes.',
                );
            }

            const authDetails: AzureReposAuthDetail = {
                orgUrl: orgUrl,
                token: encrypt(token),
                authMode: AuthMode.TOKEN,
                orgName: orgName,
            };

            const checkRepos = await this.checkRepositoryPermissions({
                token: authDetails.token,
                orgUrl: authDetails.orgUrl,
                orgName: authDetails.orgName,
            });

            if (!checkRepos.success) {
                return checkRepos;
            }

            const integration =
                await this.integrationService.connectionToUpdate(
                    organizationAndTeamData,
                    PlatformType.AZURE_REPOS,
                    params?.newConnection,
                );

            const integrationId = await this.handleIntegration(
                integration,
                authDetails,
                organizationAndTeamData,
            );

            return {
                success: true,
                status: CreateAuthIntegrationStatus.SUCCESS,
                integrationId,
            };
        } catch (err) {
            const linkError = toIntegrationLinkError(err, 'Azure Repos');
            logIntegrationLinkFailure(this.logger, {
                provider: 'Azure Repos',
                context: AzureReposService.name,
                err,
                linkError,
                // Named fields only: params carries the PAT.
                metadata: {
                    organizationAndTeamData: params?.organizationAndTeamData,
                    orgUrl: params?.orgUrl,
                },
            });
            throw linkError;
        }
    }

    async getUserByUsername(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        username: string;
    }): Promise<any> {
        const { orgName, token } = await this.getAuthDetails(
            params.organizationAndTeamData,
        );

        const user = await this.azureReposRequestHelper.getUser({
            orgName,
            token,
            identifier: params.username,
        });

        return user ?? null;
    }

    async getUserByEmailOrName(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        email?: string;
        userName: string;
    }): Promise<any> {
        const { orgName, token } = await this.getAuthDetails(
            params.organizationAndTeamData,
        );

        const user = await this.azureReposRequestHelper.getUser({
            orgName,
            token,
            identifier: params.userName,
        });

        return user ?? null;
    }

    /**
     * Whether the token reads a repository in the organization. A host error
     * is thrown, not read as "no repositories": the link words what Azure
     * DevOps said (a refused token, an unknown organization).
     */
    private async checkRepositoryPermissions(params: {
        token: string;
        orgUrl: string;
        orgName: string;
    }) {
        const projects = await this.azureReposRequestHelper.getProjects({
            orgName: params.orgName,
            token: params.token,
        });

        for (const project of projects) {
            const projectRepositories =
                await this.azureReposRequestHelper.getRepositories({
                    orgName: params.orgName,
                    token: params.token,
                    projectId: project.id,
                });
            if (projectRepositories?.length) {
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
    }

    async handleIntegration(
        integration: IntegrationEntity | null,
        authDetails: AzureReposAuthDetail,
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

    async addAccessToken(
        organizationAndTeamData: OrganizationAndTeamData,
        authDetails: AzureReposAuthDetail,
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
            platform: PlatformType.AZURE_REPOS,
            integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
            status: true,
            organization: { uuid: organizationAndTeamData.organizationId },
            team: { uuid: organizationAndTeamData.teamId },
            authIntegration: { uuid: authIntegrationId },
        });
    }

    async updateAuthIntegration(params: any): Promise<any> {
        try {
            const integration = await this.integrationService.findOne({
                organization: {
                    uuid: params.organizationAndTeamData.organizationId,
                },
                team: {
                    uuid: params.organizationAndTeamData.teamId,
                },
                ...connectionScope(params.organizationAndTeamData),
                platform: PlatformType.AZURE_REPOS,
            });

            if (!integration?.authIntegration?.uuid) {
                throw new NotFoundException('Integration not found');
            }

            const authIntegration = await this.authIntegrationService.findOne({
                uuid: integration?.authIntegration?.uuid,
                organization: {
                    uuid: params.organizationAndTeamData.organizationId,
                },
                team: {
                    uuid: params.organizationAndTeamData.teamId,
                },
            });

            // The given credential replaces the stored one; a field it
            // leaves out or leaves blank keeps its stored value.
            const isGiven = (value: unknown): boolean =>
                value !== undefined &&
                value !== null &&
                !(typeof value === 'string' && !value.trim());
            const given = Object.fromEntries(
                Object.entries(params.authDetails ?? {}).filter(([, value]) =>
                    isGiven(value),
                ),
            );
            const storedOrganization =
                authIntegration?.authDetails?.organization;
            const givenOrganization = params.authDetails?.organization;

            await this.authIntegrationService.update(
                { uuid: authIntegration?.uuid },
                {
                    authDetails: {
                        ...authIntegration?.authDetails,
                        ...given,
                        organization: {
                            id: isGiven(givenOrganization?.id)
                                ? givenOrganization.id
                                : storedOrganization?.id,
                            name: isGiven(givenOrganization?.name)
                                ? givenOrganization.name
                                : storedOrganization?.name,
                        },
                    },
                },
            );

            return {
                success: true,
            };
        } catch (error) {
            this.logger.error({
                message: 'Error to update auth integration',
                context: this.updateAuthIntegration.name,
                error: error,
                metadata: { params },
            });
            return {
                success: false,
            };
        }
    }

    async createOrUpdateIntegrationConfig(params: any): Promise<any> {
        try {
            const integration = await this.integrationService.findOne({
                organization: {
                    uuid: params.organizationAndTeamData.organizationId,
                },
                team: {
                    uuid: params.organizationAndTeamData.teamId,
                },
                ...connectionScope(params.organizationAndTeamData),
                platform: PlatformType.AZURE_REPOS,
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
            // integration-config save) — but the promise MUST be caught.
            // createWebhook's own body is wrapped, yet the single-flight
            // bookkeeping and the pass logging around it are not, and an
            // orphaned rejection here escalates to an unhandledRejection: the
            // same failure mode that crashed the whole API process on the
            // Bitbucket adapter. Failures still get a loud error log from
            // createWebhook itself; this catch only stops the crash.
            // Skipped for an intermediate chunk of a chunked save: the
            // selection persisted so far is partial, and reconciling webhooks
            // against a partial selection removes the hooks of everything not
            // in it. The last chunk arrives with the complete selection and
            // runs this once.
            if (!params.deferWebhooks) {
                void this.createWebhook(params.organizationAndTeamData).catch(
                    () => undefined,
                );
            }
        } catch (err) {
            if (err instanceof ConflictException) throw err;
            this.logger.error({
                message: 'Error to create or update integration config',
                context: this.createOrUpdateIntegrationConfig.name,
                error: err,
                metadata: { params },
            });
            throw new BadRequestException(err);
        }
    }

    async getPullRequestsByRepository(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: {
            id: string;
            name: string;
            project?: { id?: string; name?: string };
        };
        filters?: {
            startDate: string;
            endDate: string;
        };
    }) {
        try {
            const { organizationAndTeamData, repository, filters } = params;

            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            let queryString = '';
            if (filters?.startDate) {
                queryString += `created_on >= "${filters.startDate}"`;
            }
            if (filters?.endDate) {
                queryString += `${
                    queryString ? ' AND ' : ''
                }created_on <= "${filters.endDate}"`;
            }

            // The repository may come from the host listing rather than the
            // saved selection (the past-reviewers list reads every repository),
            // so the project it was listed under is used before the config read.
            const projectId =
                repository.project?.id ??
                (await this.getProjectIdFromRepository(
                    organizationAndTeamData,
                    repository.id,
                ));

            if (!projectId) {
                this.logger.error({
                    message: 'No project to read pull requests from',
                    context: this.getPullRequestsByRepository.name,
                    metadata: {
                        organizationId: organizationAndTeamData?.organizationId,
                        repositoryId: repository?.id,
                        reason: 'missing_project',
                    },
                });
                return null;
            }

            const pullRequests =
                await this.azureReposRequestHelper.getPullRequestsByRepo({
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    filters: {
                        minTime: filters?.startDate,
                        maxTime: filters?.endDate,
                    },
                });

            return (
                pullRequests?.map((pr) =>
                    this.transformPullRequest(pr, organizationAndTeamData),
                ) || []
            );
        } catch (error) {
            this.logger.error({
                message: 'Error to get pull requests by repository',
                context: this.getPullRequestsByRepository.name,
                error: error,
                metadata: {
                    params,
                },
            });
            return null;
        }
    }

    /**
     * Retrieves pull requests from Azure DevOps based on the provided parameters.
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
                    message: 'Organization ID is missing in the parameters.',
                    context: AzureReposService.name,
                    metadata: params,
                });
                return [];
            }

            const azureAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const { orgName, token } = azureAuthDetail;

            const allRepositories = <Repositories[]>(
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                )
            );

            if (
                !azureAuthDetail ||
                !allRepositories ||
                allRepositories.length === 0
            ) {
                this.logger.warn({
                    message: 'No repositories found for the organization.',
                    context: AzureReposService.name,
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
                        context: AzureReposService.name,
                        metadata: params,
                    });
                    return [];
                }

                reposToProcess = [foundRepo];
            }

            const promises = reposToProcess.map((r) =>
                this.getPullRequestsByRepo({
                    orgName,
                    token,
                    projectId: r.project.id,
                    repositoryId: r.id,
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
                message: 'Error fetching pull requests from Azure DevOps',
                context: AzureReposService.name,
                error,
                metadata: params,
            });
            return [];
        }
    }

    /**
     * Retrieves pull requests from a specific Azure DevOps repository.
     * @param params - The parameters for fetching, including the API instance, repo info, and filters.
     * @returns A promise that resolves to an array of raw pull request data.
     */
    private async getPullRequestsByRepo(params: {
        orgName: string;
        token: string;
        projectId: string;
        repositoryId: string;
        filters: {
            state?: PullRequestState;
            author?: string;
            branch?: string;
            startDate?: Date;
            endDate?: Date;
        };
    }): Promise<AzureRepoPullRequest[]> {
        const {
            orgName,
            token,
            projectId,
            repositoryId,
            filters = {},
        } = params;
        const { author, branch, state, startDate, endDate } = filters;

        return await this.azureReposRequestHelper.getPullRequestsByRepo({
            orgName,
            token,
            projectId,
            repositoryId,
            filters: {
                author,
                branch,
                status: state
                    ? this._prStateMapReversed.get(state)
                    : this._prStateMapReversed.get(PullRequestState.ALL),
                maxTime: endDate ? endDate.toISOString() : undefined,
                minTime: startDate ? startDate.toISOString() : undefined,
            },
        });
    }

    async getPullRequestsWithFiles(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        filters?: {
            period?: { startDate?: string; endDate?: string };
            prStatus?: string;
            repositoryId?: string;
            limit?: number;
            skipFiles?: boolean;
        };
    }): Promise<PullRequestWithFiles[] | null> {
        try {
            const { organizationAndTeamData } = params;
            const filters = params.filters ?? {};

            const { prStatus } = filters;
            const perRepoLimit = Math.min(Math.max(filters?.limit || 5, 1), 10);
            const repoFilter = filters?.repositoryId
                ? new Set([String(filters.repositoryId)])
                : null;
            const useFastPath = Boolean(
                filters?.repositoryId || filters?.limit,
            );

            const stateMap = {
                open: AzurePRStatus.ACTIVE,
                closed: AzurePRStatus.ABANDONED,
                merged: AzurePRStatus.COMPLETED,
            };

            // Normalize the input to lowercase and look it up in the stateMap
            const normalizedStatus = prStatus
                ? stateMap[prStatus.toLowerCase()] || AzurePRStatus.ACTIVE
                : AzurePRStatus.ACTIVE;

            const { startDate, endDate } = filters.period || {};

            const repositories: Repositories[] =
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                );

            if (!repositories || repositories.length === 0) {
                return null;
            }

            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );

            const reposWithPRs = await Promise.all(
                repositories.map(async (repo) => {
                    if (
                        repoFilter &&
                        !repoFilter.has(String(repo.id)) &&
                        !repoFilter.has(String(repo.name))
                    ) {
                        return { repo, prs: [] };
                    }

                    const prs =
                        await this.azureReposRequestHelper.getPullRequestsByRepo(
                            {
                                orgName,
                                token,
                                projectId: repo.project.id,
                                repositoryId: repo.id,
                                filters: {
                                    minTime: startDate,
                                    maxTime: endDate,
                                    status: normalizedStatus,
                                },
                            },
                        );
                    let filteredPrs = prs;

                    if (useFastPath) {
                        filteredPrs = prs
                            .sort(
                                (a, b) =>
                                    new Date(b.creationDate).getTime() -
                                    new Date(a.creationDate).getTime(),
                            )
                            .slice(0, perRepoLimit);
                    }

                    return { repo, prs: filteredPrs };
                }),
            );

            const pullRequestsWithFiles: PullRequestWithFiles[] = [];

            await Promise.all(
                reposWithPRs.map(async ({ repo, prs }) => {
                    const prsWithDiffs = await Promise.all(
                        prs.map(async (pr) => {
                            if (useFastPath && filters?.skipFiles) {
                                const prWithFileChanges: PullRequestWithFiles =
                                    {
                                        id: pr.pullRequestId,
                                        pull_number: pr.pullRequestId,
                                        state: pr.status,
                                        title: pr.title,
                                        repository: {
                                            id: repo.id,
                                            name: repo.name,
                                        },
                                        repositoryData: repo as any,
                                        pullRequestFiles: [],
                                    };

                                return prWithFileChanges;
                            }

                            const iterations =
                                await this.azureReposRequestHelper.getIterations(
                                    {
                                        orgName,
                                        token,
                                        projectId: repo.project.id,
                                        repositoryId: repo.id,
                                        prId: pr.pullRequestId,
                                    },
                                );

                            const lastIteration =
                                iterations[iterations.length - 1];

                            const iterationId = lastIteration.id;

                            const changes =
                                await this.azureReposRequestHelper.getChanges({
                                    orgName,
                                    token,
                                    projectId: repo.project.id,
                                    repositoryId: repo.id,
                                    pullRequestId: pr.pullRequestId,
                                    iterationId,
                                });

                            const diffs =
                                changes.map((change) => change.item) || [];

                            const prWithFileChanges: PullRequestWithFiles = {
                                id: pr.pullRequestId,
                                pull_number: pr.pullRequestId,
                                state: pr.status,
                                title: pr.title,
                                repository: { id: repo.id, name: repo.name },
                                repositoryData: repo as any,
                                pullRequestFiles: diffs as any,
                            };

                            return prWithFileChanges;
                        }),
                    );

                    pullRequestsWithFiles.push(...prsWithDiffs);
                }),
            );

            return pullRequestsWithFiles;
        } catch (error) {
            this.logger.error({
                message: 'Error to get pull requests with files',
                context: this.getPullRequestsWithFiles.name,
                error: error,
                metadata: { params },
            });
            return null;
        }
    }

    async countReactions(params: {
        summaryIds?: (number | string)[];
        comments: any[];
        pr: any;
    }): Promise<any[] | null> {
        try {
            const { comments, pr } = params;
            const summaryIds = new Set(params.summaryIds);

            const thumbsUpText = '👍';
            const thumbsDownText = '👎';

            const commentsWithNumberOfReactions = comments
                .filter(
                    (comment: any) =>
                        Array.isArray(comment.replies) &&
                        (comment.replies.length > 0 ||
                            summaryIds.has(comment.threadId)),
                )
                .map((comment: any) => {
                    comment.totalReactions = 0;
                    comment.thumbsUp = 0;
                    comment.thumbsDown = 0;

                    const userReactions = new Map();

                    comment.replies.forEach((reply) => {
                        const userId = reply?.author?.id;
                        const replyBody = reply?.body;

                        // Check if values were found
                        if (!userId || typeof replyBody !== 'string') {
                            return; // Skip this reply if data is missing
                        }

                        // Initialize user reaction if not already present
                        if (!userReactions.has(userId)) {
                            userReactions.set(userId, {
                                thumbsUp: false,
                                thumbsDown: false,
                            });
                        }

                        const userReaction = userReactions.get(userId);

                        // Check for thumbs up reaction
                        if (
                            replyBody.includes(thumbsUpText) &&
                            !userReaction.thumbsUp
                        ) {
                            comment.thumbsUp++;
                            userReaction.thumbsUp = true;
                        }

                        // Check for thumbs down reaction
                        if (
                            replyBody.includes(thumbsDownText) &&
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
                            comment.totalReactions > 0 ||
                            summaryIds.has(comment.threadId),
                    )
                    .map((comment: any) => ({
                        reactions: {
                            thumbsUp: comment.thumbsUp,
                            thumbsDown: comment.thumbsDown,
                        },
                        comment: {
                            id: comment.threadId,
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
                context: AzureReposService.name,
                serviceName: 'AzureReposService countReactions',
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
            };
        };
    }): Promise<Repositories[]> {
        try {
            const { organizationAndTeamData } = params;

            const azureAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!azureAuthDetail) {
                return [];
            }

            const integration = await this.integrationService.findOne({
                organization: {
                    uuid: organizationAndTeamData.organizationId,
                },
                team: {
                    uuid: organizationAndTeamData.teamId,
                },
                ...connectionScope(organizationAndTeamData),
                platform: PlatformType.AZURE_REPOS,
            });

            const integrationConfig =
                await this.integrationConfigService.findOne({
                    integration: { uuid: integration?.uuid },
                    configKey: IntegrationConfigKey.REPOSITORIES,
                    team: { uuid: organizationAndTeamData.teamId },
                });

            const projects = await this.azureReposRequestHelper.getProjects({
                orgName: azureAuthDetail.orgName,
                token: azureAuthDetail.token,
            });

            const projectsWithRepos = await Promise.all(
                projects.map(async (project) => {
                    const repositories =
                        await this.azureReposRequestHelper.getRepositories({
                            orgName: azureAuthDetail.orgName,
                            token: azureAuthDetail.token,
                            projectId: project.id,
                        });
                    return {
                        project,
                        repositories,
                    };
                }),
            );

            const repositories: Repositories[] = projectsWithRepos.flatMap(
                ({ project, repositories }) =>
                    repositories.map((repo) =>
                        this.transformRepo(repo, project, integrationConfig),
                    ),
            );

            return repositories;
        } catch (error) {
            this.logger.error({
                message: 'Error to get repositories',
                context: AzureReposService.name,
                serviceName: 'AzureReposService getRepositories',
                error: error,
                metadata: {
                    params,
                },
            });
            throw new BadRequestException(error);
        }
    }

    private transformRepo(
        repo: any,
        project: any,
        integrationConfig: IntegrationConfigEntity,
    ): Repositories {
        return {
            id: repo.id,
            name: repo.name ?? '',
            http_url: repo.webUrl ?? '',
            avatar_url: '',
            organizationName: project.name ?? '',
            visibility: project.visibility === 'private' ? 'private' : 'public',
            selected:
                integrationConfig?.configValue?.some(
                    (repository) => repository?.name === repo.name,
                ) ?? false,
            default_branch: repo.defaultBranch ?? '',
            project: {
                id: project?.id,
                name: project?.name ?? '',
            },
            lastActivityAt: repo?.lastUpdateTime ?? project?.lastUpdateTime,
            archived: Boolean(repo?.isDisabled),
            fork: Boolean(repo?.isFork),
            mirror: false,
        };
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
    }): Promise<Commit[]> {
        const { organizationAndTeamData, repository, filters = {} } = params;

        try {
            const azureAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const { orgName, token } = azureAuthDetail;

            const configuredRepositories: Repositories[] =
                await this.findOneByOrganizationAndTeamDataAndConfigKey(
                    organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                );

            if (
                !azureAuthDetail ||
                !configuredRepositories ||
                configuredRepositories.length === 0
            ) {
                this.logger.warn({
                    message:
                        'Azure Repos auth details or repositories not found.',
                    context: AzureReposService.name,
                    metadata: params,
                });

                return [];
            }

            let reposToProcess: Repositories[] = configuredRepositories;

            // If a specific repository is requested, filter the list.
            if (repository && repository.name) {
                const foundRepo = configuredRepositories.find(
                    (r) => r.name === repository.name,
                );

                if (!foundRepo) {
                    this.logger.warn({
                        message: `Repository ${repository.name} not found in the list of configured repositories.`,
                        context: AzureReposService.name,
                        metadata: params,
                    });
                    return [];
                }

                reposToProcess = [foundRepo];
            }

            const promises = reposToProcess.map((repo) =>
                this.getCommitsByRepo({
                    orgName,
                    token,
                    projectId: repo.project.id,
                    repositoryId: repo.id,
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
                message: 'Error fetching commits from Azure Repos',
                context: AzureReposService.name,
                error: error,
                metadata: params,
            });
            return [];
        }
    }

    /**
     * Fetches commits for a single Azure repository, applying server-side filters.
     * @param params Parameters including auth, repo identifiers, and filters.
     * @returns A promise that resolves to an array of raw commit data.
     */
    private async getCommitsByRepo(params: {
        orgName: string;
        token: string;
        projectId: string;
        repositoryId: string;
        filters: {
            startDate?: Date;
            endDate?: Date;
            author?: string;
            branch?: string;
        };
    }): Promise<AzureRepoCommit[]> {
        const {
            orgName,
            token,
            projectId,
            repositoryId,
            filters = {},
        } = params;
        const { startDate, endDate, author, branch } = filters;

        return this.azureReposRequestHelper.getCommits({
            orgName,
            token,
            projectId,
            repositoryId,
            filters: {
                author,
                branch,
                fromDate: startDate?.toISOString(),
                toDate: endDate?.toISOString(),
            },
        });
    }

    async getFilesByPullRequestId(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        prNumber: number;
    }): Promise<FileChange[] | null> {
        try {
            const { organizationAndTeamData, repository, prNumber } = params;
            const azureAuthDetail = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const { orgName, token } = azureAuthDetail;

            // Use getRepoById for consistency, assuming it fetches necessary project info
            // const repo = await this.getRepoById(organizationAndTeamData, repository.id);
            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );
            if (!projectId) {
                this.logger.error({
                    message: `Repository or project details not found for ID: ${repository.id}`,
                    context: this.getFilesByPullRequestId.name,
                    metadata: { repositoryId: repository.id },
                });
                throw new NotFoundException(
                    `Repository or project details not found for ID: ${repository.id}`,
                );
            }

            // 1. Get PR details to find base and target commit refs
            const pr = await this.azureReposRequestHelper.getPullRequestDetails(
                {
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                },
            );

            // Use target branch commit as the base for comparison
            const baseCommitId = pr.lastMergeTargetCommit?.commitId;
            if (!baseCommitId) {
                this.logger.error({
                    message: `Could not determine the base commit (target branch commit) for PR #${prNumber}`,
                    context: this.getFilesByPullRequestId.name,
                    metadata: { prNumber, baseCommitId },
                });
                throw new NotFoundException(
                    `Could not determine the base commit for PR #${prNumber}`,
                );
            }
            this.logger.log({
                message: `Base commit for PR #${prNumber}: ${baseCommitId}`,
                context: this.getFilesByPullRequestId.name,
                metadata: { prNumber, baseCommitId },
            });

            // 2. Get Iterations to find the commit ID of the latest source changes
            const iterations = await this.azureReposRequestHelper.getIterations(
                {
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                },
            );

            if (!iterations || iterations.length === 0) {
                this.logger.warn({
                    message: `No iterations found for PR #${prNumber}. Returning empty list.`,
                    context: this.getFilesByPullRequestId.name,
                    metadata: { prNumber },
                });
                return [];
            }

            // Use the source commit from the PR details as the target for comparison
            const targetCommitId = pr.lastMergeSourceCommit?.commitId;
            const iterationId = iterations[iterations.length - 1].id; // Still need iteration ID for getChanges API

            if (!targetCommitId) {
                this.logger.error({
                    message: `Could not determine the target commit (source branch commit) for PR #${prNumber}`,
                    context: this.getFilesByPullRequestId.name,
                    metadata: { prNumber, targetCommitId },
                });
                throw new NotFoundException(
                    `Could not determine the target commit for PR #${prNumber}`,
                );
            }
            this.logger.log({
                message: `Target commit for PR #${prNumber}: ${targetCommitId}`,
                context: this.getFilesByPullRequestId.name,
                metadata: { prNumber, targetCommitId },
            });

            // 3. Get the list of changed files *in the last iteration* compared to its base (often the target branch base)
            // Note: The getChanges API might compare iteration N to iteration N-1 or to the common base.
            // We primarily use its output for the *list* of files changed in the *latest* iteration.
            // The diff generation below explicitly uses the determined baseCommitId and targetCommitId.
            const changesResponse =
                await this.azureReposRequestHelper.getChanges({
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    pullRequestId: prNumber,
                    iterationId, // Get changes for the last iteration
                    // compareIteration: Optional - consider if comparing explicitly to base (0) is needed here
                });

            // Ensure we have changeEntries which should be an array from the response
            const changeEntries = changesResponse || []; // Adjust based on actual response structure if 'changes' is nested
            this.logger.log({
                message: `Found ${changeEntries.length} change entries in iteration ${iterationId} for PR #${prNumber}`,
                context: this.getFilesByPullRequestId.name,
                metadata: {
                    prNumber,
                    iterationId,
                    changeEntriesLength: changeEntries.length,
                },
            });

            const validEntries = changeEntries.filter(
                (change) => change.item?.path || change?.originalPath,
            );

            const limit = pLimit(AzureReposService.FILE_CONTENT_CONCURRENCY);

            const settled = await Promise.allSettled(
                validEntries.map((change) =>
                    limit(() =>
                        this._generateFileDiffForAzure({
                            orgName,
                            token,
                            projectId,
                            repositoryId: repository.id,
                            filePath: change.item?.path || change?.originalPath,
                            baseCommitId,
                            targetCommitId,
                            changeType: change.changeType,
                            rethrowRetryable: true,
                            logContext: {
                                organizationId:
                                    organizationAndTeamData?.organizationId,
                                teamId: organizationAndTeamData?.teamId,
                                prNumber,
                            },
                        }),
                    ),
                ),
            );

            // A rate-limited or unreachable file is not a missing one: the
            // whole listing fails so the job retries instead of reviewing
            // part of the PR.
            const retryable = settled.find(
                (result): result is PromiseRejectedResult =>
                    result.status === 'rejected' &&
                    (is429Error(result.reason) ||
                        isTransientFetchError(result.reason)),
            );
            if (retryable) throw retryable.reason;

            const successfulFiles: Array<
                NonNullable<
                    Awaited<
                        ReturnType<
                            AzureReposService['_generateFileDiffForAzure']
                        >
                    >
                > & { previous_filename?: string }
            > = [];
            const failedFiles: Array<{ filePath: string; reason: string }> = [];

            settled.forEach((result, idx) => {
                const filePath =
                    validEntries[idx].item?.path ||
                    validEntries[idx]?.originalPath;
                if (result.status === 'fulfilled') {
                    if (result.value !== null) {
                        const { item, originalPath } = validEntries[idx];
                        successfulFiles.push({
                            ...result.value,
                            previous_filename:
                                item?.path &&
                                originalPath &&
                                originalPath !== item.path
                                    ? originalPath
                                    : undefined,
                        });
                    }
                    // `value === null` means `_generateFileDiffForAzure`
                    // swallowed its own error and already logged it — no
                    // need to double-count here.
                } else {
                    failedFiles.push({
                        filePath,
                        reason: result.reason?.message ?? String(result.reason),
                    });
                }
            });

            if (failedFiles.length > 0) {
                // Structured visibility instead of silent loss. Capped sample
                // so a 200-file blast doesn't blow up the log payload.
                this.logger.warn({
                    message: `Diff fetch incomplete for PR #${prNumber}: ${failedFiles.length}/${validEntries.length} files failed`,
                    context: this.getFilesByPullRequestId.name,
                    metadata: {
                        prNumber,
                        failedCount: failedFiles.length,
                        totalCount: validEntries.length,
                        failedSample: failedFiles.slice(0, 10),
                    },
                });
            }

            this.logger.log({
                message: `Successfully generated diffs for ${successfulFiles.length} files for PR #${prNumber}`,
                context: this.getFilesByPullRequestId.name,
                metadata: {
                    prNumber,
                    successfulFilesLength: successfulFiles.length,
                },
            });

            // Map to the expected FileChange format (ensure this matches your domain type)
            const fileChanges: FileChange[] = successfulFiles.map((file) => ({
                filename: file.filename,
                sha: file.sha, // SHA is often file hash, not commit ID. Reconsider if needed.
                status: file.status,
                additions: file.additions,
                deletions: file.deletions,
                changes: file.changes,
                patch: file.patch,
                content: file.content, // Added content
                blob_url: null, // Populate if needed/available
                raw_url: null, // Populate if needed/available
                contents_url: null, // Populate if needed/available
            }));

            return fileChanges;
        } catch (error: any) {
            // A transport failure is not an empty listing either: let the job retry
            if (is429Error(error) || isTransientFetchError(error)) throw error;
            this.logger.error({
                message: `Failed to get files for Azure Repos PR #${params.prNumber} in repo ${params.repository.name}`,
                context: this.getFilesByPullRequestId.name,
                error: error,
                metadata: { params },
            });
            // Rethrow or return null/empty based on desired error handling
            // throw error; // Or return null; depending on how you want to handle failures
            return null;
        }
    }

    private async _generateFileDiffForAzure(params: {
        orgName: string;
        token: string;
        projectId: string;
        repositoryId: string;
        filePath: string;
        baseCommitId: string | null; // Can be null for new files
        targetCommitId: string;
        changeType: string; // Azure's change type (e.g., 'add', 'edit', 'delete')
        /** Let a rate limit through instead of answering null. */
        rethrowRetryable?: boolean;
        /** Ties this file's warnings to the org, team and PR. */
        logContext?: {
            organizationId?: string;
            teamId?: string;
            prNumber?: number;
        };
    }): Promise<{
        filename: string;
        sha: string; // Added missing sha property
        status: FileChange['status'];
        additions: number;
        deletions: number;
        changes: number;
        /** Undefined when the diff could not be computed (timed out). */
        patch: string | undefined;
        content: string; // Added content
    } | null> {
        const {
            orgName,
            token,
            projectId,
            repositoryId,
            filePath,
            baseCommitId,
            targetCommitId,
            changeType,
        } = params;

        let originalFileContent = '';
        let modifiedFileContent = '';
        let patch: string | undefined = '';
        let additions = 0;
        let deletions = 0;
        const status: FileChange['status'] = // Use correct type from FileChange
            this.azureReposRequestHelper.mapAzureStatusToFileChangeStatus(
                changeType,
            );

        try {
            // Get original content (only if not an added file and baseCommitId exists)
            if (status !== 'added' && baseCommitId) {
                try {
                    const originalFile =
                        await this.azureReposRequestHelper.getFileContent({
                            orgName,
                            token,
                            projectId,
                            repositoryId,
                            filePath,
                            commitId: baseCommitId,
                        });
                    originalFileContent = originalFile.content;
                } catch (error: any) {
                    // Handle cases where the base file might not exist (e.g., renamed files treated as add/delete)
                    // Or if the commit doesn't contain the file path (shouldn't happen for 'edit'/'delete' if baseCommitId is correct)
                    if (error.status === 404) {
                        this.logger.warn({
                            message: `Original file content not found for path "${filePath}" at commit "${baseCommitId}". Treating as added file content for diff.`,
                            context: this._generateFileDiffForAzure.name,
                            metadata: { filePath, baseCommitId },
                        });
                        originalFileContent = ''; // Treat as empty for diff if base is not found
                    } else {
                        this.logger.error({
                            message: `Failed to get original file content for path "${filePath}" at commit "${baseCommitId}"`,
                            context: this._generateFileDiffForAzure.name,
                            error: error,
                            metadata: { filePath, baseCommitId },
                        });
                        throw error; // Rethrow other errors
                    }
                }
            }

            // Get modified content (only if not a deleted file)
            if (status !== 'removed') {
                // Compare with 'removed'
                try {
                    const modifiedFile =
                        await this.azureReposRequestHelper.getFileContent({
                            orgName,
                            token,
                            projectId,
                            repositoryId,
                            filePath,
                            commitId: targetCommitId,
                        });
                    modifiedFileContent = modifiedFile.content;
                } catch (error: any) {
                    if (error.status === 404) {
                        // This might happen if the file was deleted in the target commit, but the status wasn't 'delete' initially.
                        this.logger.warn({
                            message: `Modified file content not found for path "${filePath}" at commit "${targetCommitId}". Treating as deleted file content for diff.`,
                            context: this._generateFileDiffForAzure.name,
                            metadata: { filePath, targetCommitId },
                        });
                        modifiedFileContent = ''; // Treat as empty if modified not found
                    } else {
                        this.logger.error({
                            message: `Failed to get modified file content for path "${filePath}" at commit "${targetCommitId}"`,
                            context: this._generateFileDiffForAzure.name,
                            error: error,
                            metadata: { filePath, targetCommitId },
                        });
                        throw error; // Rethrow other errors
                    }
                }
            }

            // Generate unified diff only if we have something to compare
            if (originalFileContent || modifiedFileContent) {
                // Yields to the event loop while diffing and gives up on a
                // pathological file (see createFilePatchYielding).
                const startedAt = Date.now();
                const computed = await createFilePatchYielding(
                    status === 'renamed' // Compare with string literal
                        ? params.filePath /* Use original path here if available and needed */
                        : filePath, // Adjust if original path is needed for renamed files
                    filePath,
                    originalFileContent,
                    modifiedFileContent,
                    baseCommitId ?? '',
                    targetCommitId,
                );
                if (computed === undefined) {
                    this.logger.warn({
                        message: `Diff for "${filePath}" exceeded ${AZURE_FILE_DIFF_TIMEOUT_MS}ms; the file has no patch (unavailable, not empty)`,
                        context: this._generateFileDiffForAzure.name,
                        metadata: {
                            ...params.logContext,
                            filePath,
                            baseCommitId,
                            targetCommitId,
                            elapsedMs: Date.now() - startedAt,
                            originalChars: originalFileContent.length,
                            modifiedChars: modifiedFileContent.length,
                        },
                    });
                }
                // A timed-out diff stays unavailable (undefined), the shape
                // providers use for an omitted oversized patch, never an
                // empty patch that reads as "no changes". Risk and approval
                // checks treat a missing patch as missing evidence.
                patch = computed;

                if (patch !== undefined) {
                    // Calculate additions and deletions from the patch
                    const diffLines = patch.split('\n');
                    additions = diffLines.filter(
                        (line) =>
                            line.startsWith('+') && !line.startsWith('+++'),
                    ).length;
                    deletions = diffLines.filter(
                        (line) =>
                            line.startsWith('-') && !line.startsWith('---'),
                    ).length;
                }
            } else if (status === 'removed') {
                // Compare with 'removed'
                // Handle deleted files explicitly if needed (e.g., create a dummy patch or specific log)
                patch = `--- a/${filePath}\n+++ /dev/null\n File deleted`; // Example dummy patch
                deletions = 0; // Or calculate based on original file lines if fetched
            } else if (status === 'added') {
                // Compare with string literal
                // Handle added files explicitly if needed
                patch = `--- /dev/null\n+++ b/${filePath}\n File added`; // Example dummy patch
                additions = 0; // Or calculate based on modified file lines if fetched
            }

            return {
                filename: filePath,
                sha: targetCommitId, // SHA is often file hash, not commit ID. Reconsider if needed.
                status,
                additions,
                deletions,
                changes: additions + deletions,
                patch,
                content: modifiedFileContent, // Added content
            };
        } catch (error: any) {
            if (
                params.rethrowRetryable &&
                (is429Error(error) || isTransientFetchError(error))
            ) {
                throw error;
            }
            this.logger.error({
                message: `Error generating diff for file "${filePath}" between commits "${baseCommitId}" and "${targetCommitId}"`,
                context: this._generateFileDiffForAzure.name,
                error: error,
                metadata: {
                    filePath,
                    baseCommitId,
                    targetCommitId,
                },
            });
            return null; // Return null to indicate failure for this specific file
        }
    }

    /**
     * The repository's project for a Kody Runtime call: null when the team's
     * repository listing does not hold it; a failed lookup is thrown, never
     * read as "not there".
     */
    private async runtimeProjectIdOf(
        organizationAndTeamData: OrganizationAndTeamData,
        repositoryId: string,
    ): Promise<string | null> {
        const repositories =
            await this.findOneByOrganizationAndTeamDataAndConfigKey(
                organizationAndTeamData,
                IntegrationConfigKey.REPOSITORIES,
            );
        if (!Array.isArray(repositories)) return null;
        const repo = (repositories as Repositories[]).find(
            (r) => r?.id === repositoryId,
        );
        return repo?.project?.id || null;
    }

    private async getProjectIdFromRepository(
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

        return repo?.project?.id || null;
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

    async verifyConnection(
        params: any,
    ): Promise<CodeManagementConnectionStatus> {
        try {
            if (!params.organizationAndTeamData.organizationId) {
                return {
                    platformName: PlatformType.AZURE_REPOS,
                    isSetupComplete: false,
                    hasConnection: false,
                    config: {},
                };
            }

            const [azureReposRepositories, azureReposOrg] = await Promise.all([
                this.findOneByOrganizationAndTeamDataAndConfigKey(
                    params.organizationAndTeamData,
                    IntegrationConfigKey.REPOSITORIES,
                ),
                this.integrationService.findOne({
                    organization: {
                        uuid: params.organizationAndTeamData.organizationId,
                    },
                    team: {
                        uuid: params.organizationAndTeamData.teamId,
                    },
                    ...connectionScope(params.organizationAndTeamData),
                    platform: PlatformType.AZURE_REPOS,
                    status: true,
                }),
            ]);

            const hasRepositories = azureReposRepositories?.length > 0;

            return {
                platformName: PlatformType.AZURE_REPOS,
                isSetupComplete:
                    azureReposOrg?.authIntegration?.authDetails?.token &&
                    azureReposOrg?.authIntegration?.authDetails?.orgName &&
                    hasRepositories,
                hasConnection: !!azureReposOrg,
                config: {
                    hasRepositories: hasRepositories,
                },
                category: IntegrationCategory.CODE_MANAGEMENT,
            };
        } catch (err) {
            this.logger.error({
                message: 'Error to verify connection',
                context: this.verifyConnection.name,
                error: err,
                metadata: {
                    params,
                },
            });
            throw new BadRequestException(err);
        }
    }

    async findOneByOrganizationIdAndConfigKey(
        organizationAndTeamData: OrganizationAndTeamData,
        configKey: IntegrationConfigKey.REPOSITORIES,
    ): Promise<any> {
        try {
            const integration = await this.integrationService.findOne({
                organization: { uuid: organizationAndTeamData.organizationId },
                team: { uuid: organizationAndTeamData.teamId },
                ...connectionScope(organizationAndTeamData),
                platform: PlatformType.AZURE_REPOS,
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
            this.logger.error({
                message: 'Error to find one by organization and team data',
                error: err,
                context: this.findOneByOrganizationIdAndConfigKey.name,
            });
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
                platform: PlatformType.AZURE_REPOS,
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
            this.logger.error({
                message: 'Error to find one by organization and team data',
                error: err,
                context: this.findOneByOrganizationAndTeamDataAndConfigKey.name,
            });
            throw new BadRequestException(err);
        }
    }

    /**
     * Brings Azure in line with the selection: removes this instance's
     * subscriptions that the selection no longer asks for, and collapses
     * duplicates down to one per repository and event.
     *
     * Reuses the snapshot the pass already took, so convergence costs no
     * extra listing.
     *
     * Why it compares against Azure rather than against the previously saved
     * selection (which is what the GitHub adapter does): resetting the
     * integration to rotate a PAT deletes every integration config row, so
     * after a reconnect there is no previous selection to diff against, and
     * subscriptions from before the reset would stay live forever. Comparing
     * against Azure needs no memory and therefore survives a reset, a failed
     * reset, and a rotated token.
     *
     * Ownership is decided by the callback URL pointing at THIS instance.
     * That is deliberate: two Kodus instances sharing one Azure account mint
     * their tokens from the same secret, so token-based ownership would let
     * one delete the other's subscriptions. The cost is that subscriptions
     * left behind by an earlier webhook URL are not reclaimed here — they are
     * invisible to this match by construction, and any broader rule risks
     * deleting hooks that are not ours to delete.
     */
    private async pruneSubscriptionsOutsideSelection(params: {
        passId: string;
        orgName: string;
        token: string;
        selection: Repositories[];
        existingSubscriptions: AzureRepoSubscription[];
        teamId?: string;
    }): Promise<{ removed: number; surviving: AzureRepoSubscription[] }> {
        const {
            passId,
            orgName,
            token,
            selection,
            existingSubscriptions,
            teamId,
        } = params;

        const webhookUrl =
            process.env.GLOBAL_AZURE_REPOS_CODE_MANAGEMENT_WEBHOOK;

        if (!webhookUrl) {
            // Without it there is no way to tell our subscriptions from
            // anyone else's, and guessing wrong deletes someone's webhooks.
            this.logger.warn({
                message: `[AZURE-HOOKS] pass ${passId} | no webhook URL configured, skipping convergence`,
                context: this.createWebhook.name,
                metadata: { passId },
            });

            return { removed: 0, surviving: existingSubscriptions };
        }

        const desired = new Set<string>();

        for (const repo of selection) {
            for (const event of AzureReposService.WEBHOOK_EVENTS) {
                desired.add(
                    AzureReposService.subscriptionKey(
                        repo?.project?.id,
                        repo?.id,
                        event.type,
                    ),
                );
            }
        }

        // Deletion is scoped to subscriptions this team minted, not merely to
        // ones pointing at this deployment's webhook URL. The URL is a single
        // env var for the whole deployment and an Azure organization can be
        // connected by more than one team -- nothing enforces otherwise -- so
        // matching on it alone would let one team's save delete another team's
        // hooks and silently stop their reviews. Subscriptions created before
        // the team marker existed carry no owner and are left alone: they are
        // still replaced when their repository is selected (see
        // `createOrReplaceHook`), which is what tags them, but they are never
        // removed on someone else's behalf.
        const marked = existingSubscriptions.filter((subscription) =>
            this.subscriptionBelongsToTeam(
                subscription.consumerInputs?.url,
                webhookUrl,
                teamId,
            ),
        );

        // Keys this team demonstrably owns, because a marked copy exists.
        const ownedKeys = new Set(
            marked.map((subscription) =>
                AzureReposService.subscriptionKey(
                    subscription.publisherInputs?.projectId,
                    subscription.publisherInputs?.repository,
                    subscription.eventType,
                ),
            ),
        );

        // Ours, plus unmarked copies of a key we already own. Every team on a
        // deployment shares one webhook URL and the handler resolves the team
        // from the repository in the database, so one subscription per
        // repository and event serves all of them: a second copy is not extra
        // coverage, it makes Azure deliver every event twice. Collapsing one
        // of these cannot uncover anybody, because the marked copy that proves
        // the key is ours stays behind.
        const ours = existingSubscriptions.filter(
            (subscription) =>
                this.subscriptionBelongsToTeam(
                    subscription.consumerInputs?.url,
                    webhookUrl,
                    teamId,
                ) ||
                (!this.hasTeamMarker(subscription.consumerInputs?.url) &&
                    !!subscription.consumerInputs?.url?.includes(webhookUrl) &&
                    ownedKeys.has(
                        AzureReposService.subscriptionKey(
                            subscription.publisherInputs?.projectId,
                            subscription.publisherInputs?.repository,
                            subscription.eventType,
                        ),
                    )),
        );

        const byKey = new Map<string, AzureRepoSubscription[]>();

        for (const subscription of ours) {
            const key = AzureReposService.subscriptionKey(
                subscription.publisherInputs?.projectId,
                subscription.publisherInputs?.repository,
                subscription.eventType,
            );

            byKey.set(key, [...(byKey.get(key) ?? []), subscription]);
        }

        const stale: Array<{
            subscription: AzureRepoSubscription;
            reason: 'not-in-selection' | 'duplicate';
        }> = [];

        for (const [key, subscriptions] of byKey) {
            if (!desired.has(key)) {
                subscriptions.forEach((subscription) =>
                    stale.push({ subscription, reason: 'not-in-selection' }),
                );
                continue;
            }

            if (subscriptions.length > 1) {
                // Overlapping passes could create the same subscription more
                // than once, and Azure then delivers every event that many
                // times. Keep one — preferring a token this instance can still
                // validate — and drop the rest.
                // Prefer a copy that both delivers and carries a token we
                // accept. Looking at the token alone can keep a subscription
                // Azure has disabled and delete the enabled one beside it,
                // which reads as "converged" while no event arrives.
                // The shared token is still accepted by the receiver, so a
                // healthy copy with it is usable too.
                const isUsable = (subscription: AzureRepoSubscription) =>
                    AzureReposService.subscriptionIsHealthy(subscription) &&
                    (this.carriesRepositoryToken(
                        subscription.consumerInputs?.url,
                        orgName,
                        subscription.publisherInputs?.repository,
                    ) ||
                        this.hasUsableWebhookToken(
                            subscription.consumerInputs?.url,
                        ));

                // Prefer a copy that is ours, delivering, and carries a token
                // we accept. Ours matters: keeping an unmarked copy over a
                // marked one would undo the ownership this pass just
                // recorded, and the next pass would have to mark it again.
                const keepIndex = Math.max(
                    [
                        (subscription: AzureRepoSubscription) =>
                            isUsable(subscription) &&
                            this.subscriptionBelongsToTeam(
                                subscription.consumerInputs?.url,
                                webhookUrl,
                                teamId,
                            ),
                        isUsable,
                    ]
                        .map((predicate) => subscriptions.findIndex(predicate))
                        .find((index) => index >= 0) ?? -1,
                    0,
                );

                subscriptions.forEach((subscription, index) => {
                    if (index !== keepIndex) {
                        stale.push({ subscription, reason: 'duplicate' });
                    }
                });
            }
        }

        if (stale.length === 0) {
            return { removed: 0, surviving: existingSubscriptions };
        }

        const staleIds = new Set(
            stale.map(({ subscription }) => subscription.id),
        );
        let removed = 0;

        for (const { subscription, reason } of stale) {
            try {
                await this.azureReposRequestHelper.deleteWebhookById({
                    orgName,
                    token,
                    subscriptionId: subscription.id,
                });

                removed += 1;

                this.logger.log({
                    message: `[AZURE-HOOKS] pass ${passId} | pruned ${reason} subscription | repo=${subscription.publisherInputs?.repository} event=${subscription.eventType} id=${subscription.id}`,
                    context: this.createWebhook.name,
                    metadata: {
                        passId,
                        reason,
                        repoId: subscription.publisherInputs?.repository,
                        eventType: subscription.eventType,
                        subscriptionId: subscription.id,
                    },
                });
            } catch (error) {
                // A subscription we failed to remove is stale, which is noise.
                // Aborting the pass would instead leave selected repositories
                // without the hooks they need, so keep going.
                this.logger.error({
                    message: `[AZURE-HOOKS] pass ${passId} | failed to prune subscription ${subscription.id} (${reason})`,
                    context: this.createWebhook.name,
                    error: error,
                    metadata: {
                        passId,
                        reason,
                        repoId: subscription.publisherInputs?.repository,
                        eventType: subscription.eventType,
                        subscriptionId: subscription.id,
                    },
                });
            }
        }

        // Whatever the create side looks at must not include what this pass
        // just deleted, or it would try to reuse — or delete again — a
        // subscription that no longer exists.
        return {
            removed,
            surviving: existingSubscriptions.filter(
                (subscription) => !staleIds.has(subscription.id),
            ),
        };
    }

    private async createNotificationChannel(
        projectId: string,
        userToken: string,
        organizationName: string,
        repoId: string,
        passId?: string,
        subscriptionIndex: Map<string, AzureRepoSubscription[]> = new Map(),
        teamId?: string,
        options: {
            rethrow?: boolean;
            signExisting?: boolean;
            onSharedTokenKept?: () => void;
        } = {},
    ): Promise<void> {
        const webhookUrl =
            process.env.GLOBAL_AZURE_REPOS_CODE_MANAGEMENT_WEBHOOK!;
        // The repository's own token is only issued by the secret upgrade, or
        // for an integration already signed (which refuses the shared one): a
        // receiver from before it would refuse that token, so until then a
        // new subscription gets the shared token, as before.
        const ownToken =
            options.signExisting ?? webhookSecretUpgradePolicy.enabled;
        const encryptedToken = ownToken
            ? azureWebhookToken({
                  organizationName,
                  repositoryId: repoId,
              })
            : generateWebhookToken();

        this.logger.log({
            message: `[AZURE-HOOKS] pass ${passId} repo ${repoId} | fan-out ${AzureReposService.WEBHOOK_EVENTS.length} event types (parallel)`,
            context: this.createNotificationChannel.name,
            metadata: {
                passId,
                projectId,
                repoId,
                eventTypes: AzureReposService.WEBHOOK_EVENTS.map(
                    (event) => event.type,
                ),
            },
        });

        const tasks = AzureReposService.WEBHOOK_EVENTS.map(
            ({ type, resourceVersion }) =>
                this.createOrReplaceHook({
                    orgName: organizationName,
                    token: userToken,
                    projectId,
                    repoId,
                    eventType: type,
                    resourceVersion,
                    webhookUrl,
                    encryptedToken,
                    passId,
                    subscriptionIndex,
                    teamId,
                    rethrow: options.rethrow,
                    sharedToken: !ownToken,
                    onSharedTokenKept: options.onSharedTokenKept,
                }).catch((error) => {
                    this.logger.error({
                        message: `Erro no hook ${type}: ${error.message ?? error}`,
                        context: this.createNotificationChannel.name,
                        error,
                        metadata: {
                            eventType: type,
                            organizationName,
                            projectId,
                            repoId,
                        },
                    });
                    if (options.rethrow) {
                        throw error;
                    }
                }),
        );

        const settled = await Promise.allSettled(tasks);
        const rejections = settled
            .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
            .map((r) => r.reason);

        if (rejections.length) {
            // A rate limit decides what the caller does next, so it wins.
            throw rejections.find((e) => is429Error(e)) ?? rejections[0];
        }
    }

    /**
     * Query parameter that records which Kodus team minted a subscription.
     *
     * The callback URL is otherwise identical for every team on a deployment,
     * and an Azure organization can be connected by more than one of them, so
     * without this there is no way to tell whose hook a subscription is.
     */
    private static readonly TEAM_PARAM = 'team';

    /**
     * Whether Azure is still delivering this subscription.
     *
     * Azure moves a subscription out of `enabled` on its own -- `onProbation`
     * after repeated delivery failures, `disabledBySystem`,
     * `disabledByUser`, `disabledByInactiveIdentity` -- and a subscription in
     * any of those states exists without delivering anything. The old code
     * deleted and recreated on every save, so it healed these by accident;
     * skipping work when the hook is already correct means the check has to be
     * made on purpose. A missing status is read as enabled so an unexpected
     * response shape does not cause needless churn.
     */
    private static subscriptionIsHealthy(
        subscription?: AzureRepoSubscription,
    ): boolean {
        return !subscription?.status || subscription.status === 'enabled';
    }

    /** Identity of a subscription: one per repository, per event type. */
    private static subscriptionKey(
        projectId?: string,
        repoId?: string,
        eventType?: string,
    ): string {
        return `${projectId}|${repoId}|${eventType}`;
    }

    /** The callback URL this instance mints for a team's subscriptions. */
    private buildWebhookCallbackUrl(
        webhookUrl: string,
        encryptedToken: string,
        teamId?: string,
    ): string {
        const base = `${webhookUrl}?token=${encodeURIComponent(encryptedToken)}`;

        return teamId
            ? `${base}&${AzureReposService.TEAM_PARAM}=${encodeURIComponent(teamId)}`
            : base;
    }

    /**
     * Whether a subscription records an owner at all. One that does not
     * predates the marker, so it cannot be attributed to any team.
     */
    private hasTeamMarker(subscriptionUrl?: string): boolean {
        if (!subscriptionUrl) {
            return false;
        }

        try {
            return (
                new URL(subscriptionUrl).searchParams.get(
                    AzureReposService.TEAM_PARAM,
                ) !== null
            );
        } catch {
            return false;
        }
    }

    /**
     * Whether a subscription was minted by this team, which is what makes it
     * safe to delete. Deliberately stricter than "points at our webhook URL":
     * that is true of every team on the deployment. A subscription with no
     * owner marker predates the marker and belongs to nobody, so it is never
     * deleted on a guess.
     */
    private subscriptionBelongsToTeam(
        subscriptionUrl: string | undefined,
        webhookUrl: string,
        teamId?: string,
    ): boolean {
        if (!subscriptionUrl?.includes(webhookUrl) || !teamId) {
            return false;
        }

        try {
            return (
                new URL(subscriptionUrl).searchParams.get(
                    AzureReposService.TEAM_PARAM,
                ) === String(teamId)
            );
        } catch {
            return false;
        }
    }

    /**
     * Whether an existing subscription's callback URL still carries a webhook
     * token this instance accepts.
     *
     * The token is the shared secret encrypted under a random IV, and
     * validation just decrypts and compares, so a subscription created by any
     * earlier pass stays valid indefinitely and recreating it buys nothing. It
     * does stop being valid if `CODE_MANAGEMENT_SECRET` or
     * `CODE_MANAGEMENT_WEBHOOK_TOKEN` is rotated, and the delete-and-recreate
     * path is what heals that -- so check the token rather than treating any
     * URL that merely points at us as usable.
     */
    private hasUsableWebhookToken(subscriptionUrl?: string): boolean {
        if (!subscriptionUrl) {
            return false;
        }

        try {
            const token = new URL(subscriptionUrl).searchParams.get('token');

            return !!token && validateWebhookToken(token);
        } catch {
            // Unparseable URL: treat as unusable so it gets replaced.
            return false;
        }
    }

    /**
     * Whether a subscription carries the repository's own token. One that
     * carries the legacy shared token used before is
     * replaced, so every repository moves to its own as the team syncs.
     */
    private carriesRepositoryToken(
        subscriptionUrl: string | undefined,
        organizationName: string,
        repositoryId: string | undefined,
    ): boolean {
        if (!subscriptionUrl || !repositoryId) {
            return false;
        }

        try {
            return (
                new URL(subscriptionUrl).searchParams.get('token') ===
                azureWebhookToken({ organizationName, repositoryId })
            );
        } catch {
            return false;
        }
    }

    private async createOrReplaceHook(opts: {
        orgName: string;
        token: string;
        projectId: string;
        repoId: string;
        eventType: string;
        resourceVersion: string;
        webhookUrl: string;
        encryptedToken: string;
        passId?: string;
        subscriptionIndex: Map<string, AzureRepoSubscription[]>;
        teamId?: string;
        rethrow?: boolean;
        /** Whether `encryptedToken` is the shared token, not the repository's. */
        sharedToken?: boolean;
        /**
         * Called when a subscription with the shared token is kept as it is,
         * or created with it.
         */
        onSharedTokenKept?: () => void;
    }): Promise<void> {
        const {
            orgName,
            token,
            projectId,
            repoId,
            eventType,
            resourceVersion,
            webhookUrl,
            encryptedToken,
            passId,
            subscriptionIndex,
        } = opts;

        try {
            const payload = {
                publisherId: 'tfs',
                eventType,
                resourceVersion,
                consumerId: 'webHooks',
                consumerActionId: 'httpRequest',
                publisherInputs: { projectId, repository: repoId },
                consumerInputs: {
                    url: this.buildWebhookCallbackUrl(
                        webhookUrl,
                        encryptedToken,
                        opts.teamId,
                    ),
                    resourceDetailsToSend: 'all',
                    messagesToSend: 'all',
                    detailedMessagesToSend: 'all',
                },
            };

            // The pass indexed the organization's subscriptions once and
            // handed the map down, so this is a lookup rather than a rescan of
            // the whole organization per repository per event type.
            //
            // Matching here is by callback URL, which is wider than the
            // ownership rule the prune step applies: a subscription minted
            // before the team marker existed has no owner, and finding it here
            // is what lets it be replaced by a marked one instead of having a
            // second subscription created beside it -- which would make Azure
            // deliver every event twice.
            const candidates = (
                subscriptionIndex.get(
                    AzureReposService.subscriptionKey(
                        projectId,
                        repoId,
                        eventType,
                    ),
                ) ?? []
            ).filter((s) => s.consumerInputs?.url?.includes(webhookUrl));

            // Coverage is decided by a subscription this team owns, not by
            // whichever entry Azure happened to list first. Taking the first
            // URL match instead let another team's entry, sorted ahead of
            // ours, be read as "not ours, replace it": the pass deleted their
            // hook and created a second one of ours beside the healthy one it
            // never looked at, so Azure delivered every event twice.
            const owned = candidates.find((s) =>
                this.subscriptionBelongsToTeam(
                    s.consumerInputs?.url,
                    webhookUrl,
                    opts.teamId,
                ),
            );

            const carriesOwnToken =
                !!owned &&
                this.carriesRepositoryToken(
                    owned.consumerInputs?.url,
                    orgName,
                    repoId,
                );
            // A subscription with the shared token keeps working, so it is
            // only replaced once subscriptions get their own token (the
            // upgrade, or an integration already signed): until then a deploy
            // rewrites no subscription.
            const keepsSharedToken =
                !!owned &&
                !carriesOwnToken &&
                !!opts.sharedToken &&
                this.hasUsableWebhookToken(owned.consumerInputs?.url);
            const usable =
                !!owned &&
                AzureReposService.subscriptionIsHealthy(owned) &&
                (carriesOwnToken || keepsSharedToken);

            // Only a subscription this pass may remove can be replaced: one of
            // ours, or an unmarked entry that predates the marker. Another
            // team's is left untouched.
            const existing =
                owned ??
                candidates.find(
                    (s) => !this.hasTeamMarker(s.consumerInputs?.url),
                );

            this.logger.log({
                message: `[AZURE-HOOKS] pass ${passId} repo ${repoId} | ${eventType} | decision=${usable ? 'skip-already-subscribed' : existing ? 'delete-then-create' : 'create-only'}`,
                context: this.createOrReplaceHook.name,
                metadata: {
                    passId,
                    projectId,
                    repoId,
                    eventType,
                    subscriptionsInSnapshot: subscriptionIndex.size,
                    decision: usable
                        ? 'skip-already-subscribed'
                        : existing
                          ? 'delete-then-create'
                          : 'create-only',
                    existingSubscriptionId: existing?.id,
                },
            });

            if (usable) {
                if (keepsSharedToken) {
                    opts.onSharedTokenKept?.();
                }
                // Already subscribed to this event for this repository, with a
                // token this instance can still validate. Deleting and
                // recreating it would leave Azure in exactly the state it is
                // already in, at the cost of two writes per event per
                // repository on every save -- the churn measured in #1956.
                // This matches what the Bitbucket adapter already does.
                return;
            }

            if (opts.sharedToken) {
                opts.onSharedTokenKept?.();
            }

            if (existing) {
                await this.azureReposRequestHelper.deleteWebhookById({
                    orgName,
                    token,
                    subscriptionId: existing.id,
                });
                this.logger.log({
                    message: `Webhook removed for ${eventType} (id=${existing.id})`,
                    context: this.createOrReplaceHook.name,
                    metadata: { eventType, subscriptionId: existing.id },
                });
            }

            // Cria nova assinatura
            const created =
                await this.azureReposRequestHelper.createSubscriptionForProject(
                    {
                        orgName,
                        token,
                        projectId,
                        subscriptionPayload: payload,
                    },
                );
            this.logger.log({
                message: `Webhook create for ${eventType} (id=${created.id})`,
                context: this.createOrReplaceHook.name,
                metadata: { eventType, subscriptionId: created.id },
            });
        } catch (error) {
            this.logger.error({
                message: `Error creating/replacing hook for ${eventType}: ${error.message ?? error}`,
                context: this.createOrReplaceHook.name,
                error,
                metadata: { eventType, orgName, projectId, repoId },
            });
            if (opts.rethrow) {
                throw error;
            }
        }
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

    private formatSub(text: string) {
        return `<sub>${text}</sub>\n\n`;
    }

    private formatBodyForAzure(
        lineComment: any,
        repository: any,
        translations: any,
        suggestionCopyPrompt?: boolean,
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

        const thumbsUpBlock = `\`\`\`\n👍\n\`\`\`\n`;
        const thumbsDownBlock = `\`\`\`\n👎\n\`\`\`\n`;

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
            this.formatSub(
                translations.feedbackReply || translations.feedback,
            ) + '<!-- kody-codereview -->&#8203;\n&#8203;',
            thumbsUpBlock,
            thumbsDownBlock,
        ]
            .join('\n')
            .trim();
    }

    private getListOfCriticalIssues(criticalComments: CommentResult[]): string {
        const criticalIssuesSummaryArray =
            this.getCriticalIssuesSummaryArray(criticalComments);

        const listOfCriticalIssues = criticalIssuesSummaryArray
            .map((criticalIssue) => {
                const summary = criticalIssue.oneSentenceSummary;
                const formattedItem = `- ${summary}`;

                return formattedItem.trim();
            })
            .join('\n');

        return listOfCriticalIssues;
    }

    private getCriticalIssuesSummaryArray(
        criticalComments: CommentResult[],
    ): OneSentenceSummaryItem[] {
        const criticalIssuesSummaryArray: OneSentenceSummaryItem[] =
            criticalComments.map((comment) => {
                return {
                    id: comment.codeReviewFeedbackData.commentId,
                    oneSentenceSummary:
                        comment.comment.suggestion.oneSentenceSummary ?? '',
                };
            });

        return criticalIssuesSummaryArray;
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

            const repository = await this.getRepoById(
                organizationAndTeamData,
                repositoryId,
            );

            if (!repository) {
                return false;
            }

            const resolvedProjectId = repository.project?.id;

            if (!resolvedProjectId) {
                return false;
            }

            const webhookUrl =
                this.configService.get<string>(
                    'GLOBAL_AZURE_REPOS_CODE_MANAGEMENT_WEBHOOK',
                ) ?? process.env.GLOBAL_AZURE_REPOS_CODE_MANAGEMENT_WEBHOOK;

            if (!webhookUrl) {
                return false;
            }

            const subscriptions =
                await this.azureReposRequestHelper.listSubscriptionsByProject({
                    orgName: authDetails.orgName,
                    token: authDetails.token,
                    projectId: resolvedProjectId,
                });

            return subscriptions.some(
                (subscription) =>
                    subscription.publisherInputs?.repository === repositoryId &&
                    subscription.consumerInputs?.url?.includes(webhookUrl),
            );
        } catch (error) {
            this.logger.error({
                message: 'Error verifying Azure Repos webhook status',
                context: AzureReposService.name,
                serviceName: 'AzureReposService isWebhookActive',
                error: error,
                metadata: {
                    organizationAndTeamData,
                    repositoryId,
                },
            });

            return false;
        }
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
                result.error = 'Azure Repos integration has no auth details';
                return result;
            }

            const repository = await this.getRepoById(
                params.organizationAndTeamData,
                params.repository.id,
            );
            const projectId = repository?.project?.id;

            if (!projectId) {
                result.error =
                    'Repository or its project is not in the integration config';
                return result;
            }

            try {
                await this.azureReposRequestHelper.getCommits({
                    orgName: authDetails.orgName,
                    token: authDetails.token,
                    projectId,
                    repositoryId: params.repository.id,
                    filters: { top: 1 },
                });
                result.read = 'ok';
            } catch (error) {
                result.read = isDeniedStatus(error) ? 'denied' : 'unknown';
                result.error = summarizeProviderError(error);
            }

            // Azure DevOps does not report a PAT's effective permission on a
            // repository without the Security namespace APIs, so `write`
            // stays `unknown` rather than being guessed.

            const webhookUrl =
                this.configService.get<string>(
                    'GLOBAL_AZURE_REPOS_CODE_MANAGEMENT_WEBHOOK',
                ) ?? process.env.GLOBAL_AZURE_REPOS_CODE_MANAGEMENT_WEBHOOK;

            // Unset URL: nothing to match, so the hook stays unknown (the
            // doctor reports the missing URL itself).
            if (webhookUrl) {
                try {
                    const subscriptions =
                        await this.azureReposRequestHelper.listSubscriptionsByProject(
                            {
                                orgName: authDetails.orgName,
                                token: authDetails.token,
                                projectId,
                            },
                        );
                    const ours = subscriptions.filter(
                        (subscription) =>
                            subscription.publisherInputs?.repository ===
                                params.repository.id &&
                            subscription.consumerInputs?.url?.includes(
                                webhookUrl,
                            ),
                    );
                    // A token minted before CODE_MANAGEMENT_SECRET or the
                    // webhook token changed gets every delivery a 403.
                    result.hook = !ours.length
                        ? 'missing'
                        : ours.some(
                                (subscription) =>
                                    this.carriesRepositoryToken(
                                        subscription.consumerInputs?.url,
                                        authDetails.orgName,
                                        params.repository.id,
                                    ) ||
                                    this.hasUsableWebhookToken(
                                        subscription.consumerInputs?.url,
                                    ),
                            )
                          ? 'present'
                          : 'stale';
                } catch (error) {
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
        return this.deleteWebhookPass(params);
    }

    private async deleteWebhookPass(params: {
        organizationAndTeamData: OrganizationAndTeamData;
    }): Promise<void> {
        try {
            const authDetails = await this.getAuthDetails(
                params.organizationAndTeamData,
            );

            // Se for conexão via PAT, remove os webhooks
            if (authDetails.authMode === AuthMode.TOKEN) {
                const repositories =
                    await this.findOneByOrganizationAndTeamDataAndConfigKey(
                        params.organizationAndTeamData,
                        IntegrationConfigKey.REPOSITORIES,
                    );

                if (repositories) {
                    // One listing for the whole delete pass, for the same
                    // reason as the create pass: the endpoint is
                    // organization-wide, so listing it once per repository
                    // multiplied the cost by the size of the selection with no
                    // extra information to show for it (issue #1956). Deleting
                    // cannot invalidate another repository's entry in the
                    // snapshot, since each subscription is matched and removed
                    // exactly once.
                    let allSubscriptions: AzureRepoSubscription[];

                    try {
                        allSubscriptions =
                            await this.azureReposRequestHelper.listSubscriptions(
                                {
                                    orgName: authDetails.orgName,
                                    token: authDetails.token,
                                },
                            );
                    } catch (error) {
                        // Reported here rather than letting it reach the outer
                        // catch, which would blame authentication for what is a
                        // listing failure. Nothing can be deleted without the
                        // listing, and the caller
                        // (delete-integration.use-case) already proceeds with
                        // local cleanup when this path fails.
                        this.logger.error({
                            message:
                                'Error listing Azure Repos subscriptions for webhook deletion — no webhooks removed',
                            context: this.deleteWebhook.name,
                            error: error,
                            metadata: {
                                organizationAndTeamData:
                                    params.organizationAndTeamData,
                                repositoryCount: repositories.length,
                            },
                        });

                        return;
                    }

                    for (const repo of repositories) {
                        try {
                            const projectId =
                                await this.getProjectIdFromRepository(
                                    params.organizationAndTeamData,
                                    repo.id,
                                );

                            if (!projectId) {
                                continue;
                            }

                            // The project filter that
                            // `listSubscriptionsByProject` used to apply is
                            // applied here, so the set matched per repository
                            // is the same one as before.
                            const subs = allSubscriptions.filter(
                                (s) =>
                                    s.publisherInputs?.projectId === projectId,
                            );

                            const webhookUrl = this.configService.get<string>(
                                'GLOBAL_AZURE_REPOS_CODE_MANAGEMENT_WEBHOOK'!,
                            );
                            const allMatching = subs.filter(
                                (s) =>
                                    s.publisherInputs?.repository === repo.id &&
                                    s.consumerInputs?.url?.includes(webhookUrl),
                            );

                            const deletionPromises = allMatching.map(
                                async (existing) => {
                                    await this.azureReposRequestHelper.deleteWebhookById(
                                        {
                                            orgName: authDetails.orgName,
                                            token: authDetails.token,
                                            subscriptionId: existing.id,
                                        },
                                    );

                                    this.logger.log({
                                        message: `Webhook removed for repository ${repo.name} (id=${existing.id})`,
                                        context: this.deleteWebhook.name,
                                        metadata: {
                                            organizationAndTeamData:
                                                params.organizationAndTeamData,
                                            repository: repo.name,
                                            subscriptionId: existing.id,
                                        },
                                    });
                                },
                            );

                            await Promise.all(deletionPromises);
                        } catch (error) {
                            this.logger.error({
                                message: `Error deleting webhook for repository ${repo.name}`,
                                context: this.deleteWebhook.name,
                                error: error,
                                metadata: {
                                    organizationAndTeamData:
                                        params.organizationAndTeamData,
                                    repository: repo.name,
                                },
                            });
                        }
                    }
                }
            }
        } catch (error) {
            this.logger.error({
                message: 'Error authenticating for webhook deletion',
                context: 'AzureReposService',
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
                this.formatSub(
                    translations.feedbackReply || translations.feedback,
                ) + '\n\n';

            const thumbsUpBlock = `\`\`\`\n👍\n\`\`\`\n`;
            const thumbsDownBlock = `\`\`\`\n👎\n\`\`\`\n`;
            commentBody += thumbsUpBlock + thumbsDownBlock;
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
        includeLabels?: boolean;
        // Azure agent routing only. Approval snapshots must stay label-independent.
        includeAgentLabels?: boolean;
    }): Promise<PullRequest | null> {
        const { organizationAndTeamData, repository, prNumber } = params;

        try {
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            if (!projectId) {
                throw new Error(
                    `Project ID not found for repository ${repository.name}`,
                );
            }

            const pullRequest =
                await this.azureReposRequestHelper.getPullRequestDetails({
                    orgName: authDetails.orgName,
                    token: authDetails.token,
                    projectId,
                    repositoryId: repository.id,
                    ...(params.includeAgentLabels && {
                        includeAgentLabels: true,
                    }),
                    prId: prNumber,
                });

            if (!pullRequest) {
                this.logger.warn({
                    message: `Pull request #${prNumber} not found in repository ${repository.name}`,
                    context: this.getPullRequest.name,
                    metadata: {
                        organizationAndTeamData,
                        repository: repository.name,
                        prNumber,
                    },
                });
                return null;
            }

            const pr = this.transformPullRequest(
                pullRequest,
                organizationAndTeamData,
            );

            if (params.includeAgentLabels) pr.labels = pullRequest.agentLabels;
            return pr;
        } catch (error) {
            if (error instanceof AzureLabelReadError) throw error;
            this.logger.error({
                message: `Error getting pull request details for #${prNumber} in repository ${repository.name}`,
                context: this.getPullRequest.name,
                error: error,
                metadata: {
                    organizationAndTeamData,
                    repository: repository.name,
                    prNumber,
                },
            });
            return null; // Return null to indicate failure
        }
    }

    async getRepositoryTree(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId: string;
    }): Promise<TreeItem[]> {
        try {
            const { organizationAndTeamData, repositoryId } = params;

            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) {
                this.logger.error({
                    message: 'Azure Repos auth details not found',
                    context: this.getRepositoryTree.name,
                    metadata: { organizationAndTeamData, repositoryId },
                });
                return [];
            }

            const { orgName, token } = authDetails;
            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repositoryId,
            );

            if (!projectId) {
                this.logger.error({
                    message:
                        'Project ID not found for Azure Repos repository tree',
                    context: this.getRepositoryTree.name,
                    metadata: { organizationAndTeamData, repositoryId },
                });
                return [];
            }

            const tree = await this.azureReposRequestHelper.getRepositoryTree({
                orgName,
                token,
                projectId,
                repositoryId,
                recursive: true,
            });

            if (!tree || !Array.isArray(tree)) {
                this.logger.warn({
                    message: 'No repository tree found or invalid response',
                    context: this.getRepositoryTree.name,
                    metadata: { organizationAndTeamData, repositoryId },
                });
                return [];
            }

            const normalizedTree = tree.map((item) => ({
                path: item.path?.startsWith('/')
                    ? item.path.substring(1)
                    : item.path, // Remove '/' inicial se existir
                type:
                    item.gitObjectType === 'tree'
                        ? ('directory' as const)
                        : ('file' as const),
                sha: item.objectId,
                size: undefined,
                url: item.url,
                hasChildren: item.gitObjectType === 'tree', // Marcar diretórios para possível navegação futura
            }));

            this.logger.debug({
                message: `Azure Repos tree normalized: ${normalizedTree.length} items`,
                context: this.getRepositoryTree.name,
                metadata: {
                    organizationAndTeamData,
                    repositoryId,
                    totalItems: normalizedTree.length,
                },
            });

            return normalizedTree;
        } catch (error) {
            this.logger.error({
                message: 'Error getting repository tree from Azure Repos',
                context: this.getRepositoryTree.name,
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
            const { organizationAndTeamData, repositoryId, directoryPath } =
                params;

            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );

            if (!authDetails) {
                this.logger.error({
                    message: 'Azure Repos auth details not found',
                    context: this.getRepositoryTreeByDirectory.name,
                    metadata: {
                        organizationAndTeamData,
                        repositoryId,
                        directoryPath,
                    },
                });
                return [];
            }

            const { orgName, token } = authDetails;
            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repositoryId,
            );

            if (!projectId) {
                this.logger.error({
                    message:
                        'Project ID not found for Azure Repos repository tree',
                    context: this.getRepositoryTreeByDirectory.name,
                    metadata: {
                        organizationAndTeamData,
                        repositoryId,
                        directoryPath,
                    },
                });
                return [];
            }

            // Buscar apenas um nível do diretório especificado
            const items =
                await this.azureReposRequestHelper.getRepositoryTreeByDirectory(
                    {
                        orgName,
                        token,
                        projectId,
                        repositoryId,
                        scopePath: directoryPath
                            ? `/${directoryPath}`
                            : undefined,
                        recursionLevel: 'OneLevel',
                    },
                );

            if (!items || !Array.isArray(items)) {
                this.logger.warn({
                    message: 'No items found or invalid response',
                    context: this.getRepositoryTreeByDirectory.name,
                    metadata: {
                        organizationAndTeamData,
                        repositoryId,
                        directoryPath,
                    },
                });
                return [];
            }

            // Normalizar o scopePath para comparação (remover '/' inicial)
            const normalizedScopePath = directoryPath?.startsWith('/')
                ? directoryPath.substring(1)
                : directoryPath;

            // Filtrar apenas diretórios e EXCLUIR o próprio diretório pai
            const directories = items
                .filter((item) => {
                    // Remover '/' inicial do path para comparação
                    const itemPath = item.path?.startsWith('/')
                        ? item.path.substring(1)
                        : item.path;

                    // Excluir o próprio diretório pai (evitar loop)
                    const isSelfDirectory =
                        normalizedScopePath && itemPath === normalizedScopePath;

                    // Incluir apenas se for pasta E não for o próprio diretório
                    return (
                        item.gitObjectType === 'tree' &&
                        item.isFolder &&
                        !isSelfDirectory
                    );
                })
                .map((item) => {
                    // Remover '/' inicial do path
                    const normalizedPath = item.path?.startsWith('/')
                        ? item.path.substring(1)
                        : item.path;

                    return {
                        path: normalizedPath,
                        type: 'directory' as const,
                        sha: item.objectId,
                        size: undefined,
                        url: item.url,
                        hasChildren: true,
                    };
                });

            this.logger.debug({
                message: `Azure Repos tree by directory: ${directories.length} directories`,
                context: this.getRepositoryTreeByDirectory.name,
                metadata: {
                    organizationAndTeamData,
                    repositoryId,
                    directoryPath: directoryPath || 'root',
                    totalDirectories: directories.length,
                },
            });

            return directories;
        } catch (error) {
            this.logger.error({
                message:
                    'Error getting repository tree by directory from Azure Repos',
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

            if (!authDetails) {
                this.logger.warn({
                    message: `No auth details found for organization ${organizationAndTeamData.organizationId}`,
                    context: this.getRepositoryAllFiles.name,
                    metadata: params,
                });

                return listingFailed(
                    params.throwOnError,
                    'Azure Repos authentication details not found',
                );
            }

            const { orgName, token } = authDetails;

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            if (!projectId) {
                this.logger.warn({
                    message: `Project ID not found for repository ${repository.name}`,
                    context: this.getRepositoryAllFiles.name,
                    metadata: params,
                });

                return listingFailed(
                    params.throwOnError,
                    'Project ID not found for repository',
                );
            }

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
                        message: `Default branch not found for repository ${repository.name}`,
                        context: this.getRepositoryAllFiles.name,
                        metadata: params,
                    });

                    return listingFailed(
                        params.throwOnError,
                        'Default branch not found',
                    );
                }
            }

            const fileItems =
                await this.azureReposRequestHelper.listRepositoryFiles({
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    filters: {
                        branch,
                    },
                });

            if (!fileItems || fileItems.length === 0) {
                this.logger.warn({
                    message: `No files found in repository ${repository.name}`,
                    context: this.getRepositoryAllFiles.name,
                    metadata: params,
                });

                return [];
            }

            const files = fileItems
                .filter((fileItem) => !fileItem.isFolder)
                .map((fileItem) => this.transformRepositoryFile(fileItem));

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
                message: `Retrieved ${filteredFiles.length} files from repository ${repository.name} after filtering`,
                context: this.getRepositoryAllFiles.name,
                metadata: {
                    organizationAndTeamData,
                    repository: repository.name,
                    filters,
                },
            });

            return filteredFiles;
        } catch (error) {
            this.logger.error({
                message: `Error getting all files for repository ${params.repository.name}`,
                context: this.getRepositoryAllFiles.name,
                error: error,
                metadata: { params },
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
            const authDetails = await this.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetails) {
                this.logger.error({
                    message: 'Azure Repos auth details not found',
                    context: this.updateResponseToComment.name,
                    metadata: { organizationAndTeamData, repository },
                });
                return null;
            }

            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            if (!projectId) {
                this.logger.error({
                    message: `Project ID not found for repository ${repository.name}`,
                    context: this.updateResponseToComment.name,
                    metadata: { organizationAndTeamData, repository },
                });
                return null;
            }

            const response =
                await this.azureReposRequestHelper.updateThreadComment({
                    orgName: authDetails.orgName,
                    token: authDetails.token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                    threadId: Number(parentId),
                    commentId: Number(commentId),
                    body,
                });

            return response;
        } catch (error) {
            this.logger.error({
                message: `Error updating response to comment ${commentId} in PR #${prNumber} for repository ${repository.name}`,
                context: this.updateResponseToComment.name,
                error: error,
                metadata: {
                    organizationAndTeamData,
                    repository: repository.name,
                    prNumber,
                    commentId,
                    parentId,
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
                message: `Error checking if PR #${params.prNumber} is draft in repository ${params.repository.name}`,
                context: this.isDraftPullRequest.name,
                error: error,
                metadata: {
                    organizationAndTeamData: params.organizationAndTeamData,
                    repository: params.repository.name,
                    prNumber: params.prNumber,
                },
            });
            return false;
        }
    }

    //#region Transformers

    /**
     * Transforms a raw commit from the Azure DevOps API into the standard Commit interface.
     * @param rawCommit The raw commit data from Azure Repos.
     * @returns A Commit object.
     */
    private transformCommit(rawCommit: AzureRepoCommit): Commit {
        return {
            sha: rawCommit.commitId ?? '',
            commit: {
                author: {
                    id: rawCommit.author?.id ?? '',
                    name: rawCommit.author?.name ?? '',
                    email: rawCommit.author?.email ?? '',
                    date: rawCommit.author?.date?.toString() ?? '',
                },
                message: rawCommit.comment ?? '',
            },
            parents:
                rawCommit.parents
                    ?.map((parentSha) => ({ sha: parentSha }))
                    .filter((parent) => parent.sha) ?? [],
        };
    }

    private readonly _prStateMap = new Map<AzurePRStatus, PullRequestState>([
        [AzurePRStatus.ACTIVE, PullRequestState.OPENED],
        [AzurePRStatus.COMPLETED, PullRequestState.MERGED],
        [AzurePRStatus.ABANDONED, PullRequestState.CLOSED],
        [AzurePRStatus.NOT_SET, PullRequestState.ALL],
        [AzurePRStatus.ALL, PullRequestState.ALL],
    ]);

    private readonly _prStateMapReversed = new Map<
        PullRequestState,
        AzurePRStatus
    >([
        [PullRequestState.OPENED, AzurePRStatus.ACTIVE],
        [PullRequestState.MERGED, AzurePRStatus.COMPLETED],
        [PullRequestState.CLOSED, AzurePRStatus.ABANDONED],
        [PullRequestState.ALL, AzurePRStatus.ALL],
    ]);

    private readonly _prClosedStates: Array<AzurePRStatus> = [
        AzurePRStatus.COMPLETED,
        AzurePRStatus.ABANDONED,
    ];

    /**
     * Transforms a raw pull request from Azure DevOps into the standard PullRequest interface.
     * @param pr The raw pull request data from Azure Repos.
     * @param organizationId The ID of the organization.
     * @returns A PullRequest object.
     */
    private transformPullRequest(
        pr: AzureRepoPullRequest,
        organizationAndTeamData: OrganizationAndTeamData,
    ): PullRequest {
        return {
            id: pr.pullRequestId?.toString() ?? '',
            number: pr?.pullRequestId ?? -1,
            pull_number: pr?.pullRequestId ?? -1, // TODO: remove, legacy, use number
            repository: pr?.repository?.name ?? '', // TODO: remove, legacy, use repositoryData
            repositoryId: pr?.repository?.id ?? '', // TODO: remove, legacy, use repositoryData
            repositoryData: {
                id: pr?.repository?.id ?? '',
                name: pr?.repository?.name ?? '',
            },
            message: pr?.description ?? '',
            state: this._prStateMap.get(pr?.status) ?? PullRequestState.ALL,
            prURL: this.transformPullRequestUrl(pr) ?? pr?.url ?? '',
            organizationId: organizationAndTeamData?.organizationId ?? '',
            body: pr?.description ?? '',
            title: pr?.title ?? '',
            created_at: pr?.creationDate ?? '',
            closed_at: pr?.closedDate ?? '',
            updated_at: this._prClosedStates.includes(pr?.status)
                ? (pr?.closedDate ?? '')
                : (pr?.creationDate ?? ''),
            merged_at:
                pr?.status === AzurePRStatus.COMPLETED
                    ? (pr?.closedDate ?? '')
                    : '',
            participants: [
                {
                    id: pr?.createdBy?.id ?? '',
                },
            ],
            reviewers:
                pr?.reviewers?.map((reviewer) => ({
                    id: reviewer?.id ?? '',
                })) || [],
            sourceRefName: pr?.sourceRefName ?? '', // TODO: remove, legacy, use head.ref
            head: {
                ref: pr?.sourceRefName?.replace('refs/heads/', ''),
                sha: pr?.lastMergeSourceCommit?.commitId ?? '',
                repo: {
                    // A PR from a fork names its source repository in forkSource: the
                    // head repo is then not the target's (the Runtime's fork policy reads it).
                    id:
                        (
                            pr as {
                                forkSource?: { repository?: { id?: string } };
                            }
                        )?.forkSource?.repository?.id ??
                        pr?.repository?.id ??
                        '',
                    name: pr?.repository?.name ?? '',
                    defaultBranch: pr?.repository?.defaultBranch ?? '',
                    fullName: `${pr?.repository?.name ?? ''}/${pr?.sourceRefName?.replace('refs/heads/', '')}`,
                },
            },
            targetRefName: pr?.targetRefName ?? '', // TODO: remove, legacy, use base.ref
            base: {
                ref: pr?.targetRefName?.replace('refs/heads/', ''),
                sha: pr?.lastMergeTargetCommit?.commitId ?? '',
                repo: {
                    id: pr?.repository?.id ?? '',
                    name: pr?.repository?.name ?? '',
                    defaultBranch: pr?.repository?.defaultBranch ?? '',
                    fullName: `${pr?.repository?.name ?? ''}/${pr?.targetRefName?.replace('refs/heads/', '')}`,
                },
            },
            user: {
                login:
                    pr?.createdBy?.uniqueName ??
                    pr.createdBy?.displayName ??
                    '',
                name: pr?.createdBy?.displayName ?? '',
                id: pr?.createdBy?.id ?? '',
            },
            isDraft: pr?.isDraft ?? false,
        };
    }

    private transformPullRequestUrl(pr: AzureRepoPullRequest): string {
        const repositoryUrl = pr?.repository?.webUrl ?? '';
        const prId = pr?.pullRequestId ?? '';
        return `${repositoryUrl}/pullrequest/${prId}`;
    }

    private transformRepositoryFile(file: AzureRepoFileItem): RepositoryFile {
        return {
            filename: file?.path?.split('/').pop() ?? '',
            sha: file?.objectId ?? '',
            path: file?.path ?? '',
            size: -1, // Size not available in Azure Repo FileItem
            type: file?.gitObjectType ?? 'blob',
        };
    }

    async createCommentInPullRequest(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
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

            const { orgName, token } = await this.getAuthDetails(
                organizationAndTeamData,
            );
            const projectId = await this.getProjectIdFromRepository(
                organizationAndTeamData,
                repository.id,
            );

            // Criar um thread geral (não em arquivo específico)
            const response =
                await this.azureReposRequestHelper.createGeneralThread({
                    orgName,
                    token,
                    projectId,
                    repositoryId: repository.id,
                    prId: prNumber,
                    comment: overallComment,
                });

            this.logger.log({
                message: `Created general comment for PR#${prNumber}`,
                context: AzureReposService.name,
                serviceName: 'AzureReposService createCommentInPullRequest',
                metadata: {
                    repository: repository.name,
                    prNumber,
                },
            });

            return response;
        } catch (error) {
            this.logger.error({
                message: `Error creating general comment for PR#${params.prNumber}`,
                context: AzureReposService.name,
                serviceName: 'AzureReposService createCommentInPullRequest',
                error,
                metadata: {
                    repository: params.repository.name,
                    prNumber: params.prNumber,
                },
            });
            return null;
        }
    }

    async getRepositoryContentBatch(
        _params: any,
    ): Promise<Map<string, any> | null> {
        // Not implemented for Azure Repos — callers fall back to
        // per-file `getRepositoryContentFile`.
        return null;
    }

    async getUsersByUsername(_params: any): Promise<Map<string, any> | null> {
        // Not implemented for Azure Repos — callers fall back to
        // per-user `getUserByUsername`.
        return null;
    }
}
