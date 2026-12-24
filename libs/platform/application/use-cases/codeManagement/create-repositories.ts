import { createLogger } from '@libs/core/log/logger';
import {
    BadRequestException,
    ConflictException,
    HttpException,
    Inject,
    Injectable,
    Optional,
} from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import { Request } from 'express';

import { ActiveCodeManagementTeamAutomationsUseCase } from '@libs/automation/application/use-cases/teamAutomation/active-code-manegement-automations.use-case';
import { ActiveCodeReviewAutomationUseCase } from '@libs/automation/application/use-cases/teamAutomation/active-code-review-automation.use-case';
import { IntegrationCategory } from '@libs/core/domain/enums/integration-category.enum';
import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import {
    IIntegrationService,
    INTEGRATION_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrations/contracts/integration.service.contracts';
import { IntegrationEntity } from '@libs/integrations/domain/integrations/entities/integration.entity';
import { connectionServerKey } from '@libs/integrations/domain/integrations/utils/connection-host';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import { ParametersKey } from '@libs/core/domain/enums/parameters-key.enum';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { CreateOrUpdateParametersUseCase } from '@libs/organization/application/use-cases/parameters/create-or-update-use-case';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import {
    ITeamService,
    TEAM_SERVICE_TOKEN,
} from '@libs/organization/domain/team/contracts/team.service.contract';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { RepositoryConnectionService } from '@libs/platform/application/services/repository-sync/repository-connection.service';
import { RepositorySelectionConfig } from '@libs/platform/application/services/repository-sync/repository-sync.types';
import { TelemetryService } from '@libs/telemetry/application/services/telemetry.service';
import { CacheService } from '@libs/core/cache/cache.service';
import { Repositories } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositories.type';

export const REPOSITORIES_NOT_LISTED_ERROR_KEY =
    'REPOSITORIES_NOT_LISTED_BY_CONNECTION';

/** What says which repository an entry is, and where it lives. */
const IDENTITY_FIELDS = [
    'id',
    'name',
    'full_name',
    'http_url',
    'organizationName',
    'visibility',
    'default_branch',
    'project',
    'workspaceId',
] as const;

type RepositoryIdentity = Partial<
    Record<(typeof IDENTITY_FIELDS)[number], unknown>
>;

function identityOf(source: Record<string, unknown>): RepositoryIdentity {
    const identity: RepositoryIdentity = {};
    for (const field of IDENTITY_FIELDS) {
        if (source?.[field] !== undefined && source?.[field] !== null) {
            identity[field] = source[field];
        }
    }
    return identity;
}

/**
 * Other spellings of an identity field that readers of a stored entry take
 * before the field itself. A selection does not set them: the name is the
 * one the listing gave.
 */
const IDENTITY_ALIASES = ['fullName'] as const;

/**
 * What a request may say about a repository besides which one it is: the
 * fields a listing carries about a repository that do not say where it
 * lives. Anything else in a request's entry is not stored.
 */
const DESCRIPTIVE_FIELDS = [
    'avatar_url',
    'selected',
    'language',
    'lastActivityAt',
    'directories',
    'recentPullRequestsCount',
    'recentPullRequestsWindowDays',
    'archived',
    'fork',
    'mirror',
] as const;

const IDENTITY_KEYS = new Set<string>([
    ...IDENTITY_FIELDS,
    ...IDENTITY_ALIASES,
]);

/**
 * The entry a selection stores: the identity given (the connection's
 * listing, or what is already stored), what was already stored beside it,
 * and the descriptive fields of the request. The request sets no identity
 * field, not even one the listing leaves out.
 */
function selectionEntry(
    requested: Record<string, unknown>,
    stored: Record<string, unknown> | undefined,
    identity: RepositoryIdentity,
): Record<string, unknown> {
    const entry: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(stored ?? {})) {
        if (!IDENTITY_KEYS.has(key)) entry[key] = value;
    }
    for (const field of DESCRIPTIVE_FIELDS) {
        if (requested?.[field] !== undefined) entry[field] = requested[field];
    }
    return { ...entry, ...identity };
}

function sameIdentity(
    requested: Record<string, unknown>,
    stored: Record<string, unknown>,
): boolean {
    return IDENTITY_FIELDS.every(
        (field) =>
            requested?.[field] === undefined ||
            requested?.[field] === null ||
            (typeof requested[field] === 'object'
                ? JSON.stringify(requested[field]) ===
                  JSON.stringify(stored?.[field])
                : String(requested[field]) === String(stored?.[field])),
    );
}

/** How long a connection's listing answers for the chunks of one save. */
const LISTED_REPOSITORIES_TTL_MS = 60_000;

@Injectable()
export class CreateRepositoriesUseCase implements IUseCase {
    private readonly logger = createLogger(CreateRepositoriesUseCase.name);
    constructor(
        @Inject(TEAM_SERVICE_TOKEN)
        private readonly teamService: ITeamService,
        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parametersService: IParametersService,
        private readonly activeCodeManagementTeamAutomationsUseCase: ActiveCodeManagementTeamAutomationsUseCase,
        private readonly activeCodeReviewAutomationUseCase: ActiveCodeReviewAutomationUseCase,
        private readonly codeManagementService: CodeManagementService,
        private readonly createOrUpdateParametersUseCase: CreateOrUpdateParametersUseCase,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,
        private readonly repositoryConnectionService: RepositoryConnectionService,
        @Inject(REQUEST)
        private readonly request: Request & {
            user: { organization: { uuid: string }; uuid?: string };
        },
        private readonly telemetry: TelemetryService,
        @Inject(INTEGRATION_SERVICE_TOKEN)
        private readonly integrationService: IIntegrationService,
        @Optional()
        private readonly cacheService?: CacheService,
    ) {}

    public async execute(params: any, removeRepositoryId?: string) {
        try {
            const teamId = params?.teamId;
            const organizationId =
                params?.organizationId ??
                this.request?.user?.organization?.uuid;

            const team = await this.teamService.findById(teamId);

            if (!team) {
                return {
                    status: false,
                    message: 'Team not found.',
                };
            }

            if (!organizationId) {
                throw new BadRequestException('Organization ID is required.');
            }

            const connection = await this.connectionToSave(
                organizationId,
                teamId,
                params?.connectionId,
            );
            const connectionTeamData = {
                organizationId,
                teamId,
                integrationId: connection.uuid,
            };

            const persisted =
                (await this.integrationConfigService.findIntegrationConfigFormatted<
                    Array<{ id: string | number }>
                >(IntegrationConfigKey.REPOSITORIES, connectionTeamData)) ?? [];
            const previouslyPersistedRepoIds = new Set(
                persisted.map((repo) => String(repo.id)),
            );
            if (removeRepositoryId !== undefined) {
                const repositories = persisted.filter(
                    (repo) => String(repo.id) !== removeRepositoryId,
                );
                if (persisted.length === 1 && !repositories.length) {
                    throw new ConflictException(
                        'Cannot remove the last repository.',
                    );
                }
                if (repositories.length !== persisted.length - 1) {
                    throw new ConflictException(
                        'Repository selection changed. Reload and try again.',
                    );
                }
                params = { ...params, type: 'replace', repositories };
            }

            await this.assertNoRemovalInAllMode(
                connectionTeamData,
                params,
                previouslyPersistedRepoIds,
            );

            await this.assertNotListedElsewhere(
                connection,
                connectionTeamData,
                (params.repositories ?? [])
                    .map((repo: { id: string | number }) => String(repo.id))
                    .filter(
                        (id: string) => !previouslyPersistedRepoIds.has(id),
                    ),
            );

            // From here on the selection is what the connection lists, not
            // what the request says about each repository.
            if (!params.listedByProvider) {
                params = {
                    ...params,
                    repositories: await this.asTheConnectionListsThem(
                        connectionTeamData,
                        params.repositories ?? [],
                        persisted,
                    ),
                };
            }

            await this.codeManagementService.createOrUpdateIntegrationConfig({
                configKey: IntegrationConfigKey.REPOSITORIES,
                configValue: params.repositories,
                ...(removeRepositoryId !== undefined
                    ? { expectedRepositories: persisted }
                    : {}),
                type: params.type,
                // Forwarded so the adapters can tell an intermediate chunk of
                // a chunked save from an authoritative one. Absent means
                // authoritative, which is what every other caller sends.
                deferWebhooks: params.deferWebhooks,
                organizationAndTeamData: connectionTeamData,
            });

            // One event per save, beside the per-repo `repository_connected`
            // ones: the setup funnel step is "picked repositories", not
            // "picked the seventh repository". A chunked save reports each
            // chunk, so `deferWebhooks` marks the non-authoritative ones.
            const selectedRepoIds: string[] = (params.repositories ?? []).map(
                (repo: { id: string | number }) => String(repo.id),
            );
            const selectedIds = new Set(selectedRepoIds);
            void this.telemetry.repositoriesSelected({
                organizationId,
                teamId,
                actorUserId: this.request?.user?.uuid,
                platform: params.type,
                selectedCount: selectedRepoIds.length,
                addedCount: selectedRepoIds.filter(
                    (id) => !previouslyPersistedRepoIds.has(id),
                ).length,
                removedCount: [...previouslyPersistedRepoIds].filter(
                    (id) => !selectedIds.has(id),
                ).length,
            });

            if (
                team &&
                ![STATUS.REMOVED, STATUS.ACTIVE].includes(team.status)
            ) {
                await this.teamService.update(
                    { uuid: team.uuid },
                    { status: STATUS.ACTIVE },
                );
            }

            const codeManagementTeamAutomations =
                await this.activeCodeManagementTeamAutomationsUseCase.execute(
                    teamId,
                );

            await this.activeCodeReviewAutomationUseCase.execute(
                teamId,
                codeManagementTeamAutomations,
            );

            const teams = await this.teamService.find(
                { organization: { uuid: organizationId } },
                [STATUS.ACTIVE],
            );

            if (teams && teams?.length > 1) {
                this.savePlatformConfig(teamId, organizationId);
            }

            // A removal has no new repositories to register, backfill or index.
            if (removeRepositoryId !== undefined) return { status: true };

            const repositories = params.repositories || [];
            const reposToBackfill = repositories.filter(
                (r: any) => !previouslyPersistedRepoIds.has(String(r.id)),
            );

            if (repositories.length > 0) {
                if (reposToBackfill.length === 0) {
                    this.logger.log({
                        message:
                            'Skipping PR backfill — no newly-added repositories in this request',
                        context: CreateRepositoriesUseCase.name,
                        metadata: {
                            organizationId,
                            teamId,
                            totalRepositories: repositories.length,
                        },
                    });
                } else {
                    this.repositoryConnectionService.startHistoricalBackfill(
                        connectionTeamData,
                        reposToBackfill,
                    );
                }

                setImmediate(() => {
                    this.enqueueAstGraphBuilds(
                        repositories,
                        connectionTeamData,
                    ).catch((error) => {
                        this.logger.error({
                            message: `Error enqueuing AST graph builds: ${error?.message || String(error)}`,
                            context: CreateRepositoriesUseCase.name,
                        });
                    });
                });
            }

            return {
                status: true,
            };
        } catch (error) {
            if (error instanceof HttpException) {
                throw error;
            }
            throw new BadRequestException(error);
        }
    }

    /**
     * A selection names repositories by id, and that id is what later decides
     * which workspace a webhook delivery belongs to. So a repository that is
     * new to the connection, or whose name or address differs from what is
     * stored, has to be among the repositories the connection lists at the
     * provider, and what is stored about it is what the provider says. One
     * that is unchanged keeps what is stored.
     */
    private async asTheConnectionListsThem(
        connectionTeamData: {
            organizationId: string;
            teamId: string;
            integrationId: string;
        },
        requested: Array<Record<string, unknown>>,
        previouslyPersisted: Array<Record<string, unknown>>,
    ): Promise<Array<Record<string, unknown>>> {
        const stored = new Map(
            previouslyPersisted.map((repo) => [String(repo?.id), repo]),
        );
        const toConfirm = requested.filter((repo) => {
            const known = stored.get(String(repo?.id));
            return !known || !sameIdentity(repo, known);
        });

        if (!toConfirm.length) {
            return requested.map((repo) => {
                const known = stored.get(String(repo?.id));
                return selectionEntry(repo, known, identityOf(known));
            });
        }

        const listed = await this.listedByConnection(connectionTeamData);
        const notListed = toConfirm.filter(
            (repo) => !listed.has(String(repo?.id)),
        );

        if (notListed.length) {
            this.logger.warn({
                message:
                    'Rejected repositories the connection does not list at the provider',
                context: CreateRepositoriesUseCase.name,
                metadata: {
                    ...connectionTeamData,
                    repositoryIds: notListed.map((repo) => String(repo?.id)),
                },
            });
            throw new BadRequestException({
                message:
                    'Some of these repositories are not among the ones this Git connection can list. Refresh the repository list and try again.',
                error_key: REPOSITORIES_NOT_LISTED_ERROR_KEY,
                repositoryIds: notListed.map((repo) => String(repo?.id)),
            });
        }

        return requested.map((repo) => {
            const id = String(repo?.id);
            const known = stored.get(id);
            return selectionEntry(
                repo,
                known,
                listed.get(id) ?? identityOf(known),
            );
        });
    }

    /** The identity of every repository the connection lists, by id. */
    private async listedByConnection(connectionTeamData: {
        organizationId: string;
        teamId: string;
        integrationId: string;
    }): Promise<Map<string, RepositoryIdentity>> {
        const cacheKey = `repositories-listed:${connectionTeamData.integrationId}`;
        const cached =
            await this.cacheService?.getFromCache<
                Array<[string, RepositoryIdentity]>
            >(cacheKey);
        if (cached?.length) {
            return new Map(cached);
        }

        const repositories: Repositories[] =
            (await this.codeManagementService.getRepositories({
                organizationAndTeamData: connectionTeamData,
                options: { interactive: true },
            })) ?? [];
        const entries = repositories.map(
            (repo): [string, RepositoryIdentity] => [
                String(repo.id),
                identityOf(repo as unknown as Record<string, unknown>),
            ],
        );

        if (entries.length) {
            await this.cacheService?.addToCache(
                cacheKey,
                entries,
                LISTED_REPOSITORIES_TTL_MS,
            );
        }
        return new Map(entries);
    }

    /**
     * The Git connection a selection is saved on: the one named, or the
     * workspace's only one. A workspace with several has to name it.
     */
    private async connectionToSave(
        organizationId: string,
        teamId: string,
        connectionId?: string,
    ): Promise<IntegrationEntity> {
        if (connectionId) {
            const named = await this.integrationService.findOne({
                uuid: connectionId,
                organization: { uuid: organizationId },
                team: { uuid: teamId },
                integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
                status: true,
            });
            if (!named) {
                throw new BadRequestException(
                    'This Git connection is not in the workspace.',
                );
            }
            return named;
        }

        const resolved =
            await this.integrationService.resolveCodeManagementConnection({
                organizationId,
                teamId,
            });
        if (!resolved.integration) {
            throw new BadRequestException(
                resolved.ambiguous
                    ? 'This workspace has several Git connections: choose the one the repositories belong to.'
                    : 'This workspace has no Git connection.',
            );
        }
        return resolved.integration;
    }

    /**
     * A repository is reviewed by one connection in the organization: a
     * newly added one may not already be listed by another connection on the
     * same server. The other connection is named only when it is in the
     * caller's workspace.
     */
    private async assertNotListedElsewhere(
        connection: IntegrationEntity,
        organizationAndTeamData: {
            organizationId: string;
            teamId: string;
            integrationId: string;
        },
        addedIds: string[],
    ): Promise<void> {
        if (!addedIds.length) return;

        const [connections, configs] = await Promise.all([
            this.integrationService.find({
                organization: { uuid: organizationAndTeamData.organizationId },
                integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
                status: true,
            }),
            this.integrationConfigService.findByOrganizationAndConfigKey(
                organizationAndTeamData.organizationId,
                IntegrationConfigKey.REPOSITORIES,
            ),
        ]);

        const connectionById = new Map(
            (connections ?? []).map((c) => [c.uuid, c]),
        );
        const serverOf = new Map(
            (connections ?? []).map((c) => [
                c.uuid,
                connectionServerKey(c.platform, c.authIntegration?.authDetails),
            ]),
        );
        const server = connectionServerKey(
            connection.platform,
            connection.authIntegration?.authDetails,
        );
        const added = new Set(addedIds);

        for (const config of configs ?? []) {
            const otherId = config?.integration?.uuid;
            if (
                !otherId ||
                otherId === connection.uuid ||
                serverOf.get(otherId) !== server
            ) {
                continue;
            }
            const clash = (
                Array.isArray(config.configValue) ? config.configValue : []
            ).filter((repo: { id: string | number }) =>
                added.has(String(repo?.id)),
            );
            if (!clash.length) continue;

            const other = connectionById.get(otherId);
            const sameWorkspace =
                (config as { team?: { uuid?: string } })?.team?.uuid ===
                organizationAndTeamData.teamId;

            this.logger.warn({
                message: 'Rejected repositories listed by another connection',
                context: CreateRepositoriesUseCase.name,
                metadata: {
                    ...organizationAndTeamData,
                    otherIntegrationId: otherId,
                    sameWorkspace,
                    repositoryIds: clash.map((repo: { id: string }) =>
                        String(repo.id),
                    ),
                },
            });

            throw new ConflictException(
                sameWorkspace
                    ? `Some repositories are already selected on the Git connection "${other?.name || other?.platform}".`
                    : 'Some repositories are already selected on a Git connection in another workspace.',
            );
        }
    }

    private async savePlatformConfig(teamId: string, organizationId: string) {
        const platformConfig = await this.parametersService.findByKey(
            ParametersKey.PLATFORM_CONFIGS,
            { organizationId, teamId },
        );

        if (platformConfig) {
            await this.createOrUpdateParametersUseCase.execute(
                ParametersKey.PLATFORM_CONFIGS,
                {
                    ...platformConfig.configValue,
                    finishOnboard: true,
                },
                { organizationId, teamId },
            );
        }
    }

    /**
     * In "review all repositories" mode the sync adds every repository back,
     * so a save that drops one would silently undo itself. Turning automated
     * review off for the repository is the way to exclude it.
     */
    private async assertNoRemovalInAllMode(
        organizationAndTeamData: { organizationId: string; teamId: string },
        params: {
            type?: string;
            repositories?: Array<{ id: string | number }>;
        },
        previouslyPersistedRepoIds: Set<string>,
    ): Promise<void> {
        // A chunked save opens with a partial `replace`, so it counts too: in
        // this mode the selection only grows.
        if (params.type === 'append') {
            return;
        }

        const selection =
            await this.integrationConfigService.findIntegrationConfigFormatted<RepositorySelectionConfig>(
                IntegrationConfigKey.REPOSITORY_SELECTION,
                organizationAndTeamData,
            );

        if (selection?.mode !== 'all') {
            return;
        }

        const nextIds = new Set(
            (params.repositories ?? []).map((repo) => String(repo.id)),
        );
        const removed = [...previouslyPersistedRepoIds].filter(
            (id) => !nextIds.has(id),
        );

        if (removed.length) {
            this.logger.warn({
                message:
                    'Rejected a repository removal while the team reviews all repositories',
                context: CreateRepositoriesUseCase.name,
                metadata: { ...organizationAndTeamData, removed },
            });
            throw new BadRequestException(
                'This team reviews every repository automatically, so repositories cannot be removed. Turn off automated review for the repository instead.',
            );
        }
    }

    private async enqueueAstGraphBuilds(
        repositories: Array<{
            id: string;
            name: string;
            fullName?: string;
            full_name?: string;
            http_url?: string;
            organizationName?: string;
            default_branch?: string;
        }>,
        orgTeam: { organizationId: string; teamId: string },
    ): Promise<void> {
        const platformType =
            (await this.codeManagementService.getTypeIntegration(orgTeam)) ||
            'github';

        this.logger.log({
            message: `[AST-GRAPH] Processing ${repositories.length} repos for AST graph build (platform=${platformType})`,
            context: CreateRepositoriesUseCase.name,
            metadata: {
                repos: repositories.map((r) => ({ id: r.id, name: r.name })),
            },
        });

        const registered =
            await this.repositoryConnectionService.registerRepositoryRecords({
                organizationAndTeamData: orgTeam,
                platform: platformType,
                repositories,
                actorUserId: this.request?.user?.uuid,
            });

        for (const { repository, record } of registered) {
            try {
                await this.repositoryConnectionService.enqueueAstBuild({
                    organizationAndTeamData: orgTeam,
                    record,
                    cloneUrl: repository.http_url,
                });
            } catch (error) {
                this.logger.error({
                    message: `[AST-GRAPH] Failed to enqueue build for repo ${repository.name}: ${error?.message || String(error)}`,
                    context: CreateRepositoriesUseCase.name,
                });
            }
        }
    }
}
