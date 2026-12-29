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
import { SOURCE_LINK_HOST, sourceLinkCommit } from '@libs/runtime/protocol/messages';

import {
    RUNTIME_API_CONFIG,
    RepositoryAccessRefusedError,
    type OrgTeam,
    type RuntimeApiConfig,
    type RuntimeRepoTokenIssuer,
    type RuntimeSourceTarballPort,
    type SourceAuthorizeAnswer,
    type SourceLinkAnswer,
    type SourceTarballAnswer,
} from '../domain/ports';

/** The refusals an admin fixes on the Git connection, and the problem each names. */
// unsupported_auth: no credential stored for the connection (a PAT org gets a source ticket instead); an admin reconnects it.
const ACCESS_PROBLEM = { unsupported_auth: 'repository_unreachable', no_installation: 'repository_unreachable' } as const;

type RepoInput = OrgTeam & { repositoryId: string; repositoryName: string };
type GitConnection = Pick<CodeManagementService, 'connectionIdFor' | 'getTypeIntegration'>;
type ArchiveSource = Pick<CodeManagementService, 'streamRepositoryArchive' | 'repositorySourceApiHost' | 'repositoryArchiveLink'>;
type RepositoryListings = Pick<IIntegrationConfigService, 'findRepositoryListings'>;

const logger = createLogger('RuntimeSourceTarball');

/** The Git platforms the Runtime serves a repository from (each implements streamRepositoryArchive). */
export const RUNTIME_SOURCE_PLATFORMS: ReadonlySet<PlatformType> = new Set([
    PlatformType.GITHUB,
    PlatformType.GITLAB,
    PlatformType.AZURE_REPOS,
    PlatformType.BITBUCKET,
    PlatformType.FORGEJO,
]);

/** The source scope's platform part (`github`, `gitlab`, `azure_repos`, `bitbucket`, `forgejo`). */
const sourcePlatformOf = (platform: PlatformType) => platform.toLowerCase();

/**
 * The org's Git connection of this repository and its platform; 503 when there
 * is none or its platform has no Runtime source, and 503 naming `repository_unreachable` when the
 * repository is not in that connection's list of the team's repositories (by
 * id, whatever the number of connections): a token or ticket is only for a
 * repository the team still connects.
 */
async function connectionOf(codeManagement: GitConnection, listings: RepositoryListings, input: RepoInput) {
    const workspace = { organizationId: input.organizationId, teamId: input.teamId };
    const integrationId = await codeManagement.connectionIdFor(workspace, {
        id: input.repositoryId, fullName: input.repositoryName,
    });
    if (!integrationId) throw new ServiceUnavailableException('No unambiguous Git connection for this repository');
    const organizationAndTeamData = { ...workspace, integrationId };
    const platform = await codeManagement.getTypeIntegration(organizationAndTeamData);
    if (!platform || !RUNTIME_SOURCE_PLATFORMS.has(platform)) {
        throw new ServiceUnavailableException(
            `The repository source is not available for ${platform ?? 'an organization without a Git integration'}`,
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
    return { organizationAndTeamData, platform };
}

/**
 * The cell's download token (ADR-002, ADR-052): one repo, contents:read, 1 h,
 * minted by the product for each Run and never the cached installation token.
 * An org connected with a PAT gets a source ticket instead (`run/source-ticket.ts`):
 * the PAT is not narrowed to one repository, so it never leaves the product,
 * and the worker redeems the ticket at POST /internal/runtime/source-tarball.
 * GitLab, Azure Repos, Bitbucket and Forgejo always get a ticket: none of
 * them mints a one-repository read-only token from the stored credential.
 */
@Injectable()
export class CodeManagementRepoTokenIssuer implements RuntimeRepoTokenIssuer {
    constructor(
        @Inject(CodeManagementService)
        private readonly codeManagement: GitConnection,
        @Inject(GithubService)
        private readonly github: Pick<GithubService, 'issueRepositoryDownloadToken'> & Partial<Pick<GithubService, 'issueSubmoduleDownloadToken'>>,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly listings: RepositoryListings,
        @Optional() @Inject(RUNTIME_API_CONFIG)
        private readonly config: Pick<RuntimeApiConfig, 'secretSealKey'> = {},
    ) {}

    async issue(input: RepoInput): Promise<string> {
        const { organizationAndTeamData, platform } = await connectionOf(this.codeManagement, this.listings, input);
        // Only a GitHub App installation narrows a credential to one repository
        // and read-only. Every other connection (a PAT, an OAuth or app
        // password, a GitLab, Azure, Bitbucket or Forgejo token) is wider than
        // one repository, so it stays in the product: the cell gets a ticket.
        if (platform !== PlatformType.GITHUB) return this.sourceTicketFor(input);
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

    /**
     * A git submodule's repository token: the environment's repository must be served by a GitHub App connection, and the App's
     * installation must reach the submodule's repository (it need not be among the team's). Every refusal names the repository
     * and the path, so a setup fails saying what to grant.
     */
    async issueForSubmodule(input: RepoInput & { fullName: string; path: string }): Promise<string> {
        const { organizationAndTeamData, platform } = await connectionOf(this.codeManagement, this.listings, input);
        const refuse = (why: string): never => {
            const message = `Cannot fetch the submodule ${input.path} (${input.fullName}): ${why}`;
            throw new ServiceUnavailableException(message, { cause: new RepositoryAccessRefusedError('repository_unreachable', message) });
        };
        if (platform !== PlatformType.GITHUB || !this.github.issueSubmoduleDownloadToken) refuse('submodules are fetched from GitHub only');
        try {
            const { token } = await this.github.issueSubmoduleDownloadToken!({ organizationAndTeamData, fullName: input.fullName });
            return token;
        } catch (error) {
            if (error instanceof RepositoryDownloadTokenError) {
                if (error.reason === 'unexpected_scope') throw new BadGatewayException('GitHub answered a submodule download token wider than asked');
                return refuse(error.message);
            }
            throw new BadGatewayException('GitHub did not issue the submodule download token');
        }
    }

    private sourceTicketFor(input: RepoInput): string {
        if (!this.config.secretSealKey) {
            throw new ServiceUnavailableException('API_RUNTIME_SECRET_SEAL_KEY is not configured; no source ticket for this connection');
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
 * checked by id on every redemption (`connectionOf`), else `refused`.
 * GitHub's answer text and the credential are never logged.
 */
@Injectable()
export class CodeManagementSourceTarballAdapter implements RuntimeSourceTarballPort {
    constructor(
        @Inject(CodeManagementService)
        private readonly codeManagement: GitConnection & ArchiveSource,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly listings: RepositoryListings,
    ) {}

    /** The checks of `open` and the connection's API host, from the product's records only: GitHub is not called. */
    async authorize(input: RepoInput): Promise<SourceAuthorizeAnswer> {
        const connection = await this.connectionOf(input);
        if (connection.kind !== 'ok') return connection;
        try {
            const apiHost = await this.codeManagement.repositorySourceApiHost(connection.organizationAndTeamData);
            return { kind: 'ok', connection: { integrationId: connection.organizationAndTeamData.integrationId, platform: sourcePlatformOf(connection.platform), apiHost } };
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
        const { organizationAndTeamData, platform } = connection;
        try {
            const answer = await this.codeManagement.streamRepositoryArchive({
                organizationAndTeamData,
                repository: { id: input.repositoryId, name: input.repositoryName },
                sha: input.sha,
                signal: input.signal,
            });
            if (answer.status === 200 && answer.body && 'format' in answer) {
                return {
                    kind: 'ok',
                    body: answer.body,
                    contentLength: answer.contentLength,
                    format: answer.format,
                    connection: { integrationId: organizationAndTeamData.integrationId, platform: sourcePlatformOf(platform), apiHost: answer.apiHost },
                };
            }
            if (answer.status === 404) return { kind: 'not_found' };
            logger.warn({
                message: 'The Git platform did not serve the source archive',
                context: CodeManagementSourceTarballAdapter.name,
                metadata: { organizationId: input.organizationId, repositoryId: input.repositoryId, platform, status: answer.status },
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

    /**
     * The checks of `open` (the repository still connected for this org and team), then the forge's own signed
     * archive URL in place of the bytes. Only GitHub on github.com with a PAT has one (GithubService.repositoryArchiveLink);
     * the answer is used only when it is an https URL of SOURCE_LINK_HOST pinned to this very commit
     * (sourceLinkCommit), else `none` with the reason, logged without the URL.
     */
    async link(input: RepoInput & { sha: string; signal?: AbortSignal }): Promise<SourceLinkAnswer> {
        const connection = await this.connectionOf(input);
        if (connection.kind !== 'ok') return connection;
        const { organizationAndTeamData, platform } = connection;
        const ids = { organizationId: input.organizationId, repositoryId: input.repositoryId, platform };
        if (platform !== PlatformType.GITHUB) return { kind: 'none', reason: 'platform_has_no_signed_archive_url' };
        let answer: Awaited<ReturnType<ArchiveSource['repositoryArchiveLink']>>;
        try {
            answer = await this.codeManagement.repositoryArchiveLink({
                organizationAndTeamData,
                repository: { id: input.repositoryId, name: input.repositoryName },
                sha: input.sha,
                signal: input.signal,
            });
        } catch (error) {
            if (error instanceof RepositoryDownloadTokenError && error.reason !== 'unexpected_scope') return { kind: 'refused' };
            logger.warn({ message: 'Could not resolve the source archive link', context: CodeManagementSourceTarballAdapter.name, metadata: { ...ids, error: (error as Error)?.name } });
            return { kind: 'none', reason: 'link_lookup_failed' };
        }
        if (answer.kind !== 'link') return answer;
        if (!isAllowedSourceLink(answer.location, input.sha)) {
            // Never the location: it may carry GitHub's token.
            logger.warn({ message: 'The forge answered an archive link outside the allowed host or commit; the source goes through the hub', context: CodeManagementSourceTarballAdapter.name, metadata: ids });
            return { kind: 'none', reason: 'link_not_allowed' };
        }
        return { kind: 'link', url: answer.location, connection: { integrationId: organizationAndTeamData.integrationId, platform: sourcePlatformOf(platform), apiHost: answer.apiHost } };
    }

    private async connectionOf(input: RepoInput): Promise<
        ({ kind: 'ok' } & Awaited<ReturnType<typeof connectionOf>>) | { kind: 'refused' } | { kind: 'failed' }
    > {
        try {
            return { kind: 'ok', ...(await connectionOf(this.codeManagement, this.listings, input)) };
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

/**
 * Whether a forge's archive redirect may go to a cell: https, exactly SOURCE_LINK_HOST (no port, no user info),
 * the shape SOURCE_LINK_URL_PATTERN allows, and pinned to the commit asked.
 */
export function isAllowedSourceLink(location: string, sha: string): boolean {
    if (!URL.canParse(location)) return false;
    const url = new URL(location);
    if (url.protocol !== 'https:' || url.host !== SOURCE_LINK_HOST || url.username || url.password || url.hash) return false;
    return sourceLinkCommit(location) === sha;
}
