import { BadGatewayException, Inject, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import {
    INTEGRATION_CONFIG_SERVICE_TOKEN,
    type IIntegrationConfigService,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { GithubService } from '@libs/platform/infrastructure/adapters/services/github/github.service';
import { RepositoryDownloadTokenError } from '@libs/platform/infrastructure/adapters/services/github/repository-download-token';
import { sealingKeyFrom } from '@libs/runtime/run/sealed-secret';
import { mintSourceTicket, SOURCE_TICKET_TTL_MS } from '@libs/runtime/run/source-ticket';

import {
    RUNTIME_API_CONFIG,
    RepositoryAccessRefusedError,
    type OrgTeam,
    type RuntimeApiConfig,
    type RuntimeRepoTokenIssuer,
    type RuntimeSourceTarballPort,
    type SourceAuthorizeAnswer,
    type SourceTarballAnswer,
} from '../domain/ports';

/** The refusals an admin fixes on the Git connection, and the problem each names. */
// unsupported_auth: no credential stored for the connection (a PAT org gets a source ticket instead); an admin reconnects it.
const ACCESS_PROBLEM = { unsupported_auth: 'repository_unreachable', no_installation: 'repository_unreachable' } as const;

type RepoInput = OrgTeam & { repositoryId: string; repositoryName: string };
type GitConnection = Pick<CodeManagementService, 'connectionIdFor' | 'getTypeIntegration'>;
type RepositoryListings = Pick<IIntegrationConfigService, 'findRepositoryListings'>;

const logger = createLogger('RuntimeSourceTarball');

/** The source scope's platform part: GitHub is the only forge with source tickets. */
const SOURCE_PLATFORM = 'github';

/**
 * The org's GitHub connection of this repository; 503 when there is none or it
 * is another platform, and 503 naming `repository_unreachable` when the
 * repository is not in that connection's list of the team's repositories (by
 * id, whatever the number of connections): a token or ticket is only for a
 * repository the team still connects.
 */
async function githubConnectionOf(codeManagement: GitConnection, listings: RepositoryListings, input: RepoInput) {
    const workspace = { organizationId: input.organizationId, teamId: input.teamId };
    const integrationId = await codeManagement.connectionIdFor(workspace, {
        id: input.repositoryId, fullName: input.repositoryName,
    });
    if (!integrationId) throw new ServiceUnavailableException('No unambiguous Git connection for this repository');
    const organizationAndTeamData = { ...workspace, integrationId };
    const platform = await codeManagement.getTypeIntegration(organizationAndTeamData);
    if (platform !== PlatformType.GITHUB) {
        throw new ServiceUnavailableException(
            `The repository download token is not available for ${platform ?? 'an organization without a Git integration'} yet`,
        );
    }
    const listed = await listings.findRepositoryListings({
        teamId: input.teamId,
        integrationIds: [integrationId],
        repository: { id: input.repositoryId },
    });
    if (!listed?.length) {
        const message = 'The repository is not among the repositories this team connects';
        throw new ServiceUnavailableException(message, { cause: new RepositoryAccessRefusedError('repository_unreachable', message) });
    }
    return organizationAndTeamData;
}

/**
 * The cell's download token (ADR-002, ADR-052): one repo, contents:read, 1 h,
 * minted by the product for each Run and never the cached installation token.
 * An org connected with a PAT gets a source ticket instead (`run/source-ticket.ts`):
 * the PAT is not narrowed to one repository, so it never leaves the product,
 * and the worker redeems the ticket at POST /internal/runtime/source-tarball.
 * GitHub only for now; the other platforms answer 503 until each has its own
 * one-repo read-only token.
 */
@Injectable()
export class CodeManagementRepoTokenIssuer implements RuntimeRepoTokenIssuer {
    constructor(
        @Inject(CodeManagementService)
        private readonly codeManagement: GitConnection,
        @Inject(GithubService)
        private readonly github: Pick<GithubService, 'issueRepositoryDownloadToken'>,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly listings: RepositoryListings,
        @Optional() @Inject(RUNTIME_API_CONFIG)
        private readonly config: Pick<RuntimeApiConfig, 'secretSealKey'> = {},
    ) {}

    async issue(input: RepoInput): Promise<string> {
        const organizationAndTeamData = await githubConnectionOf(this.codeManagement, this.listings, input);
        try {
            const { token } = await this.github.issueRepositoryDownloadToken({
                organizationAndTeamData,
                repositoryId: input.repositoryId,
            });
            return token;
        } catch (error) {
            if (error instanceof RepositoryDownloadTokenError) {
                if (error.reason === 'personal_token') return this.sourceTicketFor(input);
                if (error.reason === 'unexpected_scope') {
                    throw new BadGatewayException('GitHub answered a repository download token wider than asked');
                }
                // Still a 503 for the routes; the cause tells the PR trigger to answer it instead of retrying.
                const problem = ACCESS_PROBLEM[error.reason as keyof typeof ACCESS_PROBLEM];
                throw new ServiceUnavailableException(error.message, problem ? { cause: new RepositoryAccessRefusedError(problem, error.message) } : undefined);
            }
            // Never forward the platform error: it may carry request details.
            throw new BadGatewayException('GitHub did not issue the repository download token');
        }
    }

    private sourceTicketFor(input: RepoInput): string {
        if (!this.config.secretSealKey) {
            throw new ServiceUnavailableException('API_RUNTIME_SECRET_SEAL_KEY is not configured; no source ticket for a PAT connection');
        }
        return mintSourceTicket(
            {
                organizationId: input.organizationId,
                teamId: input.teamId,
                repositoryId: input.repositoryId,
                repositoryName: input.repositoryName,
                expiresAt: new Date(Date.now() + SOURCE_TICKET_TTL_MS).toISOString(),
            },
            sealingKeyFrom(this.config.secretSealKey),
        );
    }
}

/**
 * The commit tarball a source ticket redeems, from GitHub with the org's
 * credential (its PAT, or a one-repo installation token minted and revoked
 * there). The repository must still be in the team's connected repositories,
 * checked by id on every redemption (`githubConnectionOf`), else `refused`.
 * GitHub's answer text and the credential are never logged.
 */
@Injectable()
export class CodeManagementSourceTarballAdapter implements RuntimeSourceTarballPort {
    constructor(
        @Inject(CodeManagementService)
        private readonly codeManagement: GitConnection,
        @Inject(GithubService)
        private readonly github: Pick<GithubService, 'streamRepositoryTarball' | 'repositorySourceApiHost'>,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly listings: RepositoryListings,
    ) {}

    /** The checks of `open` and the connection's API host, from the product's records only: GitHub is not called. */
    async authorize(input: RepoInput): Promise<SourceAuthorizeAnswer> {
        const connection = await this.connectionOf(input);
        if (connection.kind !== 'ok') return connection;
        try {
            const apiHost = await this.github.repositorySourceApiHost(connection.organizationAndTeamData);
            return { kind: 'ok', connection: { integrationId: connection.organizationAndTeamData.integrationId, platform: SOURCE_PLATFORM, apiHost } };
        } catch (error) {
            if (error instanceof RepositoryDownloadTokenError) return { kind: 'refused' };
            logger.warn({
                message: 'Could not read the Git connection host of the source tarball',
                context: CodeManagementSourceTarballAdapter.name,
                metadata: { organizationId: input.organizationId, repositoryId: input.repositoryId, error: (error as Error)?.name },
            });
            return { kind: 'failed' };
        }
    }

    async open(input: RepoInput & { sha: string; signal?: AbortSignal }): Promise<SourceTarballAnswer> {
        const connection = await this.connectionOf(input);
        if (connection.kind !== 'ok') return connection;
        const { organizationAndTeamData } = connection;
        try {
            const answer = await this.github.streamRepositoryTarball({
                organizationAndTeamData,
                repositoryId: input.repositoryId,
                sha: input.sha,
                signal: input.signal,
            });
            if (answer.status === 200 && answer.body && 'apiHost' in answer) {
                return {
                    kind: 'ok',
                    body: answer.body,
                    contentLength: answer.contentLength,
                    connection: { integrationId: organizationAndTeamData.integrationId, platform: SOURCE_PLATFORM, apiHost: answer.apiHost },
                };
            }
            if (answer.status === 404) return { kind: 'not_found' };
            logger.warn({
                message: 'GitHub did not serve the source tarball',
                context: CodeManagementSourceTarballAdapter.name,
                metadata: { organizationId: input.organizationId, repositoryId: input.repositoryId, status: answer.status },
            });
            return { kind: 'failed' };
        } catch (error) {
            // The connection changed (PAT removed, App uninstalled): an admin fixes it, no retry does.
            if (error instanceof RepositoryDownloadTokenError && error.reason !== 'unexpected_scope') return { kind: 'refused' };
            logger.warn({
                message: 'Could not download the source tarball',
                context: CodeManagementSourceTarballAdapter.name,
                metadata: { organizationId: input.organizationId, repositoryId: input.repositoryId, error: (error as Error)?.name },
            });
            return { kind: 'failed' };
        }
    }

    private async connectionOf(input: RepoInput): Promise<
        { kind: 'ok'; organizationAndTeamData: Awaited<ReturnType<typeof githubConnectionOf>> } | { kind: 'refused' } | { kind: 'failed' }
    > {
        try {
            return { kind: 'ok', organizationAndTeamData: await githubConnectionOf(this.codeManagement, this.listings, input) };
        } catch (error) {
            if (error instanceof ServiceUnavailableException) return { kind: 'refused' };
            logger.warn({
                message: 'Could not check the Git connection of the source tarball',
                context: CodeManagementSourceTarballAdapter.name,
                metadata: { organizationId: input.organizationId, repositoryId: input.repositoryId, error: (error as Error)?.name },
            });
            return { kind: 'failed' };
        }
    }
}
