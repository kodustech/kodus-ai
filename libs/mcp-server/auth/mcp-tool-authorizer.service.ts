import {
    ForbiddenException,
    Inject,
    Injectable,
    NotFoundException,
    UnauthorizedException,
} from '@nestjs/common';

import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import {
    ITeamService,
    TEAM_SERVICE_TOKEN,
} from '@libs/organization/domain/team/contracts/team.service.contract';
import { TEAM_CLI_KEY_CAPABILITIES } from '@libs/organization/domain/team-cli-key/interfaces/team-cli-key.interface';

import { getMcpPrincipal, McpPrincipal } from './mcp-principal';
import { grantRepositoryReach } from './mcp-repository-reach';
import {
    isInScope,
    McpRepositoryReach,
    McpRepositoryScope,
    NamedRepository,
    reachOf,
    repositoriesNamed,
    scopeOf,
} from './mcp-repository-scope';

// Same capability the CLI requires to manage rules
// (apps/api/src/controllers/cli/cli-kody-rules.controller.ts), so MCP is not
// a way around it.
const KODY_RULE_WRITE_TOOLS = new Set([
    'KODUS_CREATE_KODY_RULE',
    'KODUS_UPDATE_KODY_RULE',
    'KODUS_DELETE_KODY_RULE',
    'KODUS_CREATE_MEMORY',
]);

// Listings that cover every repository of the workspace when none is named.
const LISTINGS_ACROSS_REPOSITORIES = new Set([
    'KODUS_LIST_REPOSITORIES',
    'KODUS_LIST_PULL_REQUESTS',
    'KODUS_LIST_COMMITS',
    'KODUS_LIST_KODY_ISSUES',
]);

/**
 * Runs before every MCP tool. Tool arguments are client input: the
 * organization is replaced by the authenticated one (a different value is
 * rejected, not silently rewritten), and every team named in the arguments
 * must belong to it — or, for a team key, be that key's team. A repository
 * named in them must be one the credential reaches: for a team key, a
 * repository of its team's workspace; for a service token signed for some
 * repositories, one of those. A tool that picks a record by its id, or lists
 * records with no repository named, is granted the same reach to apply to
 * what it reads (`repositoryReach`).
 */
@Injectable()
export class McpToolAuthorizer {
    constructor(
        @Inject(TEAM_SERVICE_TOKEN)
        private readonly teamService: ITeamService,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: Pick<
            IIntegrationConfigService,
            'findIntegrationConfigFormatted'
        >,
    ) {}

    async authorize<T extends Record<string, unknown>>(
        toolName: string,
        args: T,
        extra: unknown,
    ): Promise<T & { organizationId: string }> {
        const principal = getMcpPrincipal(extra);
        if (!principal) {
            throw new UnauthorizedException('MCP credential required');
        }

        const { organizationId } = principal;
        if (
            args?.organizationId !== undefined &&
            args.organizationId !== organizationId
        ) {
            throw new ForbiddenException(
                'organizationId does not match the credential',
            );
        }

        const kodyRule = args?.kodyRule as { teamId?: unknown } | undefined;
        for (const teamId of [args?.teamId, kodyRule?.teamId]) {
            if (teamId !== undefined && teamId !== null && teamId !== '') {
                await this.ensureTeam(principal, teamId);
            }
        }

        await this.ensureRepositories(principal, toolName, args);

        if (
            principal.kind === 'team-key' &&
            KODY_RULE_WRITE_TOOLS.has(toolName) &&
            !principal.config?.capabilities?.includes(
                TEAM_CLI_KEY_CAPABILITIES.KODY_RULES_MANAGE,
            )
        ) {
            throw new ForbiddenException(
                'Team API key does not have permission to manage Kody Rules',
            );
        }

        // A team key is bound to a single team. Fill teamId in from the
        // credential when the caller omitted it so downstream tools resolve the
        // right team; a teamId that WAS supplied was already checked against the
        // key above (ensureTeam). This is the only argument-shaping the tenant
        // boundary does — the tool wrapper must not also rewrite these fields,
        // or the same boundary ends up with two rules.
        const pinned: T & { organizationId: string } = {
            ...args,
            organizationId,
        };
        if (
            principal.kind === 'team-key' &&
            (pinned.teamId === undefined ||
                pinned.teamId === null ||
                pinned.teamId === '')
        ) {
            (pinned as Record<string, unknown>).teamId = principal.teamId;
        }
        grantRepositoryReach(pinned, () => this.reach(principal));
        return pinned;
    }

    /** The repositories whose stored records the credential reads and changes. */
    private async reach(principal: McpPrincipal): Promise<McpRepositoryReach> {
        return principal.kind === 'service'
            ? reachOf(principal.repositories, {
                  writesOwnRepositoriesOnly: true,
              })
            : reachOf(await this.teamRepositories(principal));
    }

    private async ensureRepositories(
        principal: McpPrincipal,
        toolName: string,
        args: unknown,
    ): Promise<void> {
        const named = repositoriesNamed(args);
        if (principal.kind === 'service') {
            // Signed for the whole organization: nothing to narrow.
            if (!principal.repositories) return;
            if (
                named.length === 0 &&
                LISTINGS_ACROSS_REPOSITORIES.has(toolName)
            ) {
                throw new ForbiddenException(
                    'This credential reads one repository: name it',
                );
            }
            this.ensureInScope(principal.repositories, named);
            return;
        }
        if (named.length === 0) return;
        this.ensureInScope(await this.teamRepositories(principal), named);
    }

    private ensureInScope(
        scope: readonly McpRepositoryScope[],
        named: readonly NamedRepository[],
    ): void {
        if (!named.every((repository) => isInScope(scope, repository))) {
            throw new NotFoundException('Repository not found');
        }
    }

    /** The repositories of the key's team, as its workspace lists them. */
    private async teamRepositories(principal: {
        organizationId: string;
        teamId: string;
    }): Promise<McpRepositoryScope[]> {
        const repositories =
            (await this.integrationConfigService.findIntegrationConfigFormatted<
                Array<Record<string, unknown>>
            >(IntegrationConfigKey.REPOSITORIES, {
                organizationId: principal.organizationId,
                teamId: principal.teamId,
            })) ?? [];
        return (Array.isArray(repositories) ? repositories : [])
            .map(scopeOf)
            .filter((entry): entry is McpRepositoryScope => !!entry);
    }

    private async ensureTeam(
        principal: McpPrincipal,
        teamId: unknown,
    ): Promise<void> {
        const allowed =
            principal.kind === 'team-key'
                ? teamId === principal.teamId
                : typeof teamId === 'string' &&
                  (await this.teamService.findOneOrganizationIdByTeamId(
                      teamId,
                  )) === principal.organizationId;
        if (!allowed) {
            throw new NotFoundException('Team not found');
        }
    }
}
