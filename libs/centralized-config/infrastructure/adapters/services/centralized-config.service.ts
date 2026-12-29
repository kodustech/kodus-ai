import { createLogger } from '@libs/core/log/logger';
import {
    CODE_BASE_CONFIG_SERVICE_TOKEN,
    ICodeBaseConfigService,
} from '@libs/code-review/domain/contracts/CodeBaseConfigService.contract';
import {
    ICentralizedConfigService,
    ICentralizedRepositoryTree,
    IConfigFileMeta,
    IKodyRuleFileMeta,
} from '@libs/centralized-config/domain/contracts/CentralizedConfigService.contract';
import { ParametersKey } from '@libs/core/domain/enums';
import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import { CodeReviewParameter } from '@libs/core/infrastructure/config/types/general/codeReviewConfig.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { ConfigLevel } from '@libs/core/infrastructure/config/types/general/pullRequestMessages.type';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import {
    IKodyRulesService,
    KODY_RULES_SERVICE_TOKEN,
} from '@libs/kodyRules/domain/contracts/kodyRules.service.contract';
import { CreateOrUpdateParametersUseCase } from '@libs/organization/application/use-cases/parameters/create-or-update-use-case';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import { Repositories } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositories.type';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { DeleteRepositoryCodeReviewParameterUseCase } from '@libs/code-review/application/use-cases/configuration/delete-repository-code-review-parameter.use-case';
import { UpdateOrCreateCodeReviewParameterUseCase } from '@libs/code-review/application/use-cases/configuration/update-or-create-code-review-parameter-use-case';
import { CreateOrUpdatePullRequestMessagesUseCase } from '@libs/code-review/application/use-cases/pullRequestMessages/create-or-update-pull-request-messages.use-case';
import {
    IPullRequestMessagesService,
    PULL_REQUEST_MESSAGES_SERVICE_TOKEN,
} from '@libs/code-review/domain/pullRequestMessages/contracts/pullRequestMessages.service.contract';
import { getDefaultKodusConfigFile } from '@libs/common/utils/validateCodeReviewConfigFile';
import {
    buildGroupFolderName,
    parseGroupFolderName,
} from '@libs/centralized-config/utils/path-encoder';
import { Inject, Injectable } from '@nestjs/common';
import path from 'path';
import { ICustomMessageConfig as CustomMessageConfig } from '@libs/code-review/domain/pullRequestMessages/interfaces/pullRequestMessages.interface';
import { KodusConfigFile } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { DeepPartial } from 'typeorm';
import { CreateOrUpdateKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/create-or-update.use-case';
import { DeleteRuleInOrganizationByIdKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/delete-rule-in-organization-by-id.use-case';
import {
    IKodyRule,
    KodyRuleCentralizedStatus,
    kodyRuleSchema,
    kodyRulesExampleSchema,
    kodyRulesInheritanceSchema,
    KodyRulesScope,
    KodyRulesOrigin,
    KodyRulesStatus,
    KodyRulesType,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import * as yaml from 'js-yaml';
import { KodyRuleSeverity } from '@libs/ee/kodyRules/dtos/create-kody-rule.dto';
import z from 'zod';
import { TreeItem } from '@libs/core/infrastructure/config/types/general/tree.type';
import { syncedRuleIsUnchanged } from '@libs/centralized-config/utils/synced-rule-is-unchanged';
import {
    centralizedRuleOwner,
    CentralizedRuleSource,
    centralizedSourceStamp,
} from '@libs/kodyRules/domain/utils/centralized-rule-source';
import { StoredCentralizedConfig } from '@libs/organization/domain/parameters/utils/centralized-config-scope';
import { CentralizedConfigParameter } from '@libs/organization/domain/parameters/types/configValue.type';
import { ContextReferenceDetectionService } from '@libs/ai-engine/infrastructure/adapters/services/context/context-reference-detection.service';

@Injectable()
export class CentralizedConfigService implements ICentralizedConfigService {
    private readonly logger = createLogger(CentralizedConfigService.name);

    constructor(
        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parametersService: IParametersService,

        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,

        private readonly codeManagementService: CodeManagementService,
        private readonly updateOrCreateCodeReviewParameterUseCase: UpdateOrCreateCodeReviewParameterUseCase,
        private readonly deleteRepositoryCodeReviewParameterUseCase: DeleteRepositoryCodeReviewParameterUseCase,
        private readonly createOrUpdateParametersUseCase: CreateOrUpdateParametersUseCase,
        private readonly createOrUpdatePullRequestMessagesUseCase: CreateOrUpdatePullRequestMessagesUseCase,
        @Inject(PULL_REQUEST_MESSAGES_SERVICE_TOKEN)
        private readonly pullRequestMessagesService: IPullRequestMessagesService,
        @Inject(CODE_BASE_CONFIG_SERVICE_TOKEN)
        private readonly codeBaseConfigService: ICodeBaseConfigService,
        private readonly createOrUpdateKodyRulesUseCase: CreateOrUpdateKodyRulesUseCase,
        private readonly deleteRuleInOrganizationByIdKodyRulesUseCase: DeleteRuleInOrganizationByIdKodyRulesUseCase,
        @Inject(KODY_RULES_SERVICE_TOKEN)
        private readonly kodyRulesService: IKodyRulesService,
        private readonly contextReferenceDetectionService: ContextReferenceDetectionService,
    ) {}

    async validateCentralizedConfig(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository?: { name: string; id: string };
    }): Promise<{
        success: boolean;
        message: string;
    }> {
        const { organizationAndTeamData } = params;

        const centralizedConfigParameter =
            await this.parametersService.findByKey(
                ParametersKey.CENTRALIZED_CONFIG,
                organizationAndTeamData,
            );

        if (
            !centralizedConfigParameter ||
            !centralizedConfigParameter.configValue?.enabled
        ) {
            return {
                success: false,
                message: 'Centralized config is not enabled for this team',
            };
        }

        if (params.repository) {
            const centralizedRepoId =
                centralizedConfigParameter.configValue.repository?.id;

            if (
                centralizedRepoId &&
                params.repository.id !== centralizedRepoId
            ) {
                this.logger.debug({
                    message:
                        'Centralized config is enabled but does not apply to this repository',
                    context: CentralizedConfigService.name,
                    metadata: {
                        organizationAndTeamData,
                        repository: params.repository,
                        centralizedRepoId,
                    },
                });
                return {
                    success: false,
                    message:
                        'Centralized config does not apply to this repository',
                };
            }
        }

        const { repository } = centralizedConfigParameter.configValue;

        if (!repository?.id) {
            this.logger.error({
                message:
                    'Centralized config is enabled, but no repository is configured to store the files',
                context: CentralizedConfigService.name,
                metadata: {
                    organizationAndTeamData,
                },
            });

            return {
                success: false,
                message:
                    'Centralized config is enabled, but no repository is configured',
            };
        }

        return {
            success: true,
            message: 'Centralized config is valid and enabled',
        };
    }

    async getCentralizedConfigRepository(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<{ name: string; id: string }> {
        const centralizedConfigParameter =
            await this.parametersService.findByKey(
                ParametersKey.CENTRALIZED_CONFIG,
                organizationAndTeamData,
            );

        if (!centralizedConfigParameter?.configValue?.repository) {
            throw new Error('Centralized config repository not configured');
        }

        return centralizedConfigParameter.configValue.repository;
    }

    /** The config repository a sync reads, and the Git connection it is on. */
    async getCentralizedSource(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<CentralizedRuleSource> {
        const configValue = (
            await this.parametersService.findByKey(
                ParametersKey.CENTRALIZED_CONFIG,
                organizationAndTeamData,
            )
        )?.configValue;
        const repository =
            configValue?.repository ??
            (await this.getCentralizedConfigRepository(
                organizationAndTeamData,
            ));
        const connectionId =
            organizationAndTeamData.integrationId ?? configValue?.integrationId;
        const serverKey = await this.codeManagementService.connectionServerKey(
            connectionId
                ? { ...organizationAndTeamData, integrationId: connectionId }
                : organizationAndTeamData,
        );
        return {
            repositoryId: String(repository.id),
            connectionId,
            ...(serverKey ? { serverKey } : {}),
            connectionScoped: configValue?.connectionScoped === true,
        };
    }

    /**
     * Whether the organization has at most one centralized config repository
     * across its teams and Git connections. Until then a rule synced before
     * sources were recorded can only have come from it. A failed read answers
     * no, so nothing unattributed is deleted.
     */
    private async hasSingleCentralizedSource(
        organizationId: string,
    ): Promise<boolean> {
        try {
            const parameters =
                await this.parametersService.findActiveByKeyInOrganization(
                    ParametersKey.CENTRALIZED_CONFIG,
                    organizationId,
                );
            const configured = (config?: CentralizedConfigParameter | null) =>
                config?.enabled === true && Boolean(config.repository?.id);
            const sources = (parameters ?? []).reduce((count, parameter) => {
                const value = parameter?.configValue as
                    StoredCentralizedConfig | undefined;
                return (
                    count +
                    (configured(value) ? 1 : 0) +
                    Object.values(value?.connections ?? {}).filter(configured)
                        .length
                );
            }, 0);
            return sources <= 1;
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not count the centralized config repositories of the organization; unattributed rules are kept',
                context: CentralizedConfigService.name,
                metadata: { organizationId },
                error,
            });
            return false;
        }
    }

    async discoverConfigFiles(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        tree?: ICentralizedRepositoryTree;
    }): Promise<IConfigFileMeta[]> {
        const { organizationAndTeamData, repository } = params;

        const configFilePaths = await this.scanRepositoryTree<IConfigFileMeta>(
            organizationAndTeamData,
            repository,
            (item, resolvedRepoIds) => {
                const fileName = path.basename(item.path);

                if (fileName !== 'kodus-config.yml') return null;

                if (item.path.includes('/.kody-rules/')) return null;

                const dirName = path.dirname(item.path);
                if (dirName === '.') return {}; // Global config

                const directorySegments = dirName.split('/');
                const match = this.matchRepositoryPrefix(
                    directorySegments,
                    resolvedRepoIds,
                );

                if (!match) {
                    const repoName = directorySegments[0];
                    this.logger.warn({
                        message: `Could not resolve repository ID for repository name: ${repoName}`,
                        context: CentralizedConfigService.name,
                        metadata: { organizationAndTeamData, repoName },
                    });
                    return null;
                }

                const { repoName, repoId, remainder } = match;

                // Repository root config: {repo}/kodus-config.yml
                if (remainder.length === 0) {
                    return {
                        repositoryId: repoId,
                        centralizedDirectoryPath: dirName,
                    };
                }

                // Directory group: {repo}/{encoded-paths}/kodus-config.yml
                // The encoded folder name is a single segment (paths joined by &).
                if (remainder.length === 1) {
                    const decoded = parseGroupFolderName(remainder[0]);
                    if (!decoded) {
                        this.logger.warn({
                            message:
                                'Skipping kodus-config.yml — folder name is not a valid directory group',
                            context: CentralizedConfigService.name,
                            metadata: {
                                organizationAndTeamData,
                                repoName,
                                folder: remainder[0],
                            },
                        });
                        return null;
                    }

                    return {
                        repositoryId: repoId,
                        centralizedDirectoryPath: dirName,
                        directoryPaths: decoded.map((p) =>
                            p.startsWith('/') ? p : `/${p}`,
                        ),
                    };
                }

                this.logger.warn({
                    message:
                        'Skipping kodus-config.yml at unsupported nested path',
                    context: CentralizedConfigService.name,
                    metadata: {
                        organizationAndTeamData,
                        repoName,
                        path: dirName,
                    },
                });
                return null;
            },
            params.tree,
        );

        return this.sortConfigFiles(configFilePaths);
    }

    /**
     * Resolves the repository a centralized path belongs to. Repository
     * folders are named after the stored repository name, which contains
     * slashes on GitLab (`group/repo`, `group/subgroup/repo`), so the longest
     * leading run of segments that matches a known name wins.
     */
    private matchRepositoryPrefix(
        segments: string[],
        resolvedRepoIds: Map<string, string>,
    ): { repoName: string; repoId: string; remainder: string[] } | null {
        for (let length = segments.length; length > 0; length--) {
            const repoName = segments.slice(0, length).join('/');
            const repoId = resolvedRepoIds.get(repoName.toLowerCase());

            if (repoId) {
                return {
                    repoName,
                    repoId,
                    remainder: segments.slice(length),
                };
            }
        }

        return null;
    }

    async fetchConfigFile(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        dir?: string;
        directoryId?: string;
        /** Set when a non-boolean conversation.implicitReplies is dropped. */
        onRejectedImplicitReplies?: () => void;
    }) {
        const {
            organizationAndTeamData,
            repository,
            dir,
            directoryId,
            onRejectedImplicitReplies,
        } = params;

        try {
            const file = await this.codeBaseConfigService.getKodusConfigFile({
                organizationAndTeamData,
                repository,
                directoryPath: dir,
                directoryId,
                removeProperties: false,
                onRejectedImplicitReplies,
            });

            return file;
        } catch (error) {
            this.logger.error({
                message:
                    'Error fetching centralized config file from repository',
                context: CentralizedConfigService.name,
                metadata: {
                    organizationAndTeamData,
                    repository,
                    dir,
                    directoryId,
                },
                error,
            });

            return null;
        }
    }

    async synchronizeConfigs(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        configFiles: IConfigFileMeta[];
        actor: {
            organizationId: string;
            source: 'web' | 'sync' | 'cli';
            userEmail: string;
            userId: string;
        };
    }): Promise<{ success: boolean; message: string }> {
        const { organizationAndTeamData, configFiles, actor } = params;

        try {
            const codeReviewConfig = await this.parametersService.findByKey(
                ParametersKey.CODE_REVIEW_CONFIG,
                organizationAndTeamData,
            );

            const hasGlobalConfigFile = configFiles.some(
                (meta) => !meta.repositoryId,
            );

            if (!codeReviewConfig && !hasGlobalConfigFile) {
                await this.updateOrCreateCodeReviewParameterUseCase.execute({
                    actor,
                    skipAuthorization: true,
                    configValue: {},
                    organizationAndTeamData,
                    repositoryId: 'global',
                });
            }

            const centralizedRepository =
                await this.getCentralizedConfigRepository(
                    organizationAndTeamData,
                );

            for (const configFileMeta of configFiles) {
                try {
                    const {
                        centralizedDirectoryPath,
                        repositoryId,
                        directoryPath,
                        directoryPaths,
                    } = configFileMeta;

                    let configFile;
                    let implicitRepliesRejected = false;

                    if (!this.isKodyRulesScope(configFileMeta)) {
                        configFile = await this.fetchConfigFile({
                            organizationAndTeamData,
                            repository: centralizedRepository,
                            dir: centralizedDirectoryPath,
                            onRejectedImplicitReplies: () => {
                                implicitRepliesRejected = true;
                            },
                        });
                    }

                    if (!configFile && !this.isKodyRulesScope(configFileMeta)) {
                        this.logger.warn({
                            message:
                                'Config file not found or could not be fetched',
                            context: CentralizedConfigService.name,
                            metadata: {
                                organizationAndTeamData,
                                centralizedDirectoryPath,
                                repositoryId,
                                directoryPath,
                                directoryPaths,
                            },
                        });
                        continue;
                    }

                    let configToSave = {};
                    let configForMessages = {} as KodusConfigFile;

                    if (configFile) {
                        const { customMessages: _, ...restOfConfig } =
                            configFile;
                        configToSave = restOfConfig;
                        configForMessages = configFile;
                        // Sync rebuilds the scope from the file and deletes a
                        // key the file no longer has. Dropping a rejected
                        // value must not delete a boolean already stored for
                        // this scope. A key the file simply omits still deletes.
                        const preserved = implicitRepliesRejected
                            ? this.storedImplicitReplies(
                                  codeReviewConfig?.configValue,
                                  configFileMeta,
                              )
                            : undefined;
                        if (preserved !== undefined) {
                            configToSave = this.withPreservedImplicitReplies(
                                configToSave as KodusConfigFile,
                                preserved,
                            );
                        }
                    } else {
                        // We know it's a KodyRulesScope missing a file here
                        this.logger.log({
                            message:
                                'Creating empty config placeholder for centralized rules scope',
                            context: CentralizedConfigService.name,
                            metadata: {
                                organizationAndTeamData,
                                centralizedDirectoryPath,
                                repositoryId,
                                directoryPath,
                                directoryPaths,
                            },
                        });
                    }

                    if (directoryPaths && directoryPaths.length > 0) {
                        await this.updateOrCreateCodeReviewParameterUseCase.execute(
                            {
                                actor,
                                skipAuthorization: true,
                                configValue: configToSave,
                                organizationAndTeamData,
                                repositoryId,
                                directoryPaths,
                            },
                        );
                    } else {
                        await this.updateOrCreateCodeReviewParameterUseCase.execute(
                            {
                                actor,
                                skipAuthorization: true,
                                configValue: configToSave,
                                organizationAndTeamData,
                                repositoryId,
                                directoryPath,
                            },
                        );
                    }

                    const syncCustomMessagesResult =
                        await this.syncCustomMessages(
                            configForMessages,
                            configFileMeta,
                            organizationAndTeamData,
                            centralizedRepository,
                            actor,
                        );

                    if (!syncCustomMessagesResult.success) {
                        this.logger.warn({
                            message: configFile
                                ? 'Failed to sync custom messages for config file'
                                : 'Failed to clean custom messages for centralized rules scope',
                            context: CentralizedConfigService.name,
                            metadata: {
                                organizationAndTeamData,
                                centralizedDirectoryPath,
                                repositoryId,
                                directoryPath,
                                syncCustomMessagesMessage:
                                    syncCustomMessagesResult.message,
                            },
                        });
                    }
                } catch (innerError) {
                    this.logger.error({
                        message: `Error processing individual config file: ${configFileMeta.centralizedDirectoryPath}`,
                        context: CentralizedConfigService.name,
                        error: innerError,
                    });
                }
            }

            return {
                success: true,
                message: 'Config files synchronized successfully',
            };
        } catch (error) {
            this.logger.error({
                message: 'Error synchronizing config files',
                context: CentralizedConfigService.name,
                metadata: {
                    organizationAndTeamData,
                    configFilesCount: configFiles.length,
                },
                error,
            });

            return {
                success: false,
                message: 'Error synchronizing config files',
            };
        }
    }

    /**
     * The boolean already stored for the scope this file writes. A directory
     * file matches a group only when the folder paths are the same set. A
     * group that merely shares a path is a different scope, and an expanded
     * set must not copy the old boolean onto the new paths.
     */
    private storedImplicitReplies(
        parameter: CodeReviewParameter | undefined,
        meta: IConfigFileMeta,
    ): boolean | undefined {
        if (!parameter) return undefined;

        const onlyBoolean = (value: unknown): boolean | undefined =>
            typeof value === 'boolean' ? value : undefined;

        const repositoryId = meta.repositoryId;
        if (!repositoryId || repositoryId === 'global') {
            return onlyBoolean(
                parameter.configs?.conversation?.implicitReplies,
            );
        }

        const repository = parameter.repositories?.find(
            (item) => item.id === repositoryId,
        );
        if (!repository) return undefined;

        const paths =
            meta.directoryPaths && meta.directoryPaths.length > 0
                ? meta.directoryPaths
                : meta.directoryPath
                  ? [meta.directoryPath]
                  : [];
        if (paths.length === 0) {
            return onlyBoolean(
                repository.configs?.conversation?.implicitReplies,
            );
        }

        const requested = new Set(paths);
        const matches = (repository.directories ?? []).filter((directory) => {
            const folderPaths = (directory.folders ?? []).map(
                (folder) => folder.path,
            );
            return (
                folderPaths.length === requested.size &&
                folderPaths.every((path) => requested.has(path))
            );
        });
        if (matches.length === 0) return undefined;

        const values = matches.map((directory) =>
            onlyBoolean(directory.configs?.conversation?.implicitReplies),
        );
        const first = values[0];
        if (first === undefined || values.some((value) => value !== first)) {
            return undefined;
        }
        return first;
    }

    private withPreservedImplicitReplies(
        config: KodusConfigFile,
        implicitReplies: boolean,
    ): KodusConfigFile {
        const conversation = config.conversation;
        const block =
            conversation !== null &&
            typeof conversation === 'object' &&
            !Array.isArray(conversation)
                ? conversation
                : {};

        return {
            ...config,
            conversation: { ...block, implicitReplies },
        };
    }

    async removeStaleConfigs(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        configFiles: IConfigFileMeta[];
        actor: {
            organizationId: string;
            source: 'sync' | 'web' | 'cli';
            userEmail: string;
            userId: string;
        };
    }): Promise<{
        success: boolean;
        message: string;
    }> {
        const { organizationAndTeamData, configFiles, actor } = params;


        try {
            const codeReviewConfig = await this.parametersService.findByKey(
                ParametersKey.CODE_REVIEW_CONFIG,
                organizationAndTeamData,
            );

            if (!codeReviewConfig?.configValue) {
                return {
                    success: true,
                    message: 'No config to clean up',
                };
            }

            // An empty discovery would reset the global config
            // (default model / BYOK) to {}, delete every repository config, and
            // wipe custom messages. An empty configFiles set almost always
            // means a failed/empty read, not "the user removed everything" —
            // refuse to reconcile-delete and surface it.
            if (configFiles.length === 0) {
                this.logger.warn({
                    message:
                        'Skipping stale config removal: discovery returned zero config files — refusing to reset global config / delete repo configs / wipe messages (likely a failed read)',
                    context: CentralizedConfigService.name,
                    metadata: { organizationAndTeamData },
                });
                return {
                    success: true,
                    message:
                        'Skipped stale config removal (empty-discovery guard)',
                };
            }

            const desiredHasGlobalConfig = configFiles.some(
                (meta) => !meta.repositoryId,
            );

            // Repository-scope files only: `{repo}/kodus-config.yml`, never a
            // directory scope underneath it. Both spellings are checked
            // because discovery stopped setting `directoryPath` on config-file
            // metas once multi-directory groups landed, and emits
            // `directoryPaths` instead — the singular check alone therefore
            // admits every directory scope. That was invisible while this set
            // only meant "keep"; as an ownership baseline it makes a repository
            // whose sole centralized file is a directory scope look like the
            // owner of a repository-level config, so removing that directory
            // deselects the entire repository.
            const desiredRepositoryConfigs = new Set<string>(
                configFiles
                    .filter(
                        (meta) =>
                            meta.repositoryId &&
                            !meta.directoryPath &&
                            !meta.directoryPaths?.length,
                    )
                    .map((meta) => meta.repositoryId as string),
            );

            // A repository with no `{repo}/kodus-config.yml` is
            // inheriting the global config, NOT asking to be unconfigured.
            // Deriving "stale" from the current discovery alone conflates the
            // two and wipes every repo the config repo simply doesn't mention.
            // Only a repository a previous sync recorded as managed can go
            // stale. With no baseline recorded yet, absence proves nothing:
            // reconcile nothing this round and record the state for the next.
            const centralizedConfigParameter =
                await this.parametersService.findByKey(
                    ParametersKey.CENTRALIZED_CONFIG,
                    organizationAndTeamData,
                );

            const managedBaseline =
                centralizedConfigParameter?.configValue?.managedRepositoryIds;

            const hasManagedBaseline = Array.isArray(managedBaseline);

            const managedRepositoryIds = new Set<string>(
                hasManagedBaseline ? managedBaseline : [],
            );

            const discoveredRepositoryIds = new Set<string>(
                configFiles
                    .filter((meta) => meta.repositoryId)
                    .map((meta) => meta.repositoryId as string),
            );

            // Directory scopes need their own baseline, at their own
            // granularity. `managedRepositoryIds` cannot stand in for it:
            //
            //  - it only records repositories carrying a
            //    `{repo}/kodus-config.yml`, so a repository whose sole
            //    centralized file is a directory scope was in no baseline at
            //    all. Delete that file and discovery and baseline went blank
            //    on the same round, so the reconcile skipped the repository
            //    whose scope it was meant to clean and the scope outlived its
            //    own removal;
            //  - and reconciling by repository is too coarse in the other
            //    direction. `mergeConfigScopes` folds Kody-rule files into the
            //    config scopes, so `{repo}/.kody-rules/review/x.yml` makes the
            //    repository look managed while saying nothing about its
            //    directories — and every directory scope created in the UI
            //    then looked stale.
            //
            // Recording the scopes themselves answers both: a directory is
            // removable only when a previous sync owned THAT directory.
            const managedDirectoryScopes = new Map<string, Set<string>>(
                Object.entries(
                    centralizedConfigParameter?.configValue
                        ?.managedDirectoryScopes ?? {},
                ).map(([repositoryId, groupFolderNames]) => [
                    repositoryId,
                    new Set(
                        Array.isArray(groupFolderNames) ? groupFolderNames : [],
                    ),
                ]),
            );

            /** Owned before, gone now — a genuine removal. */
            const isStaleRepository = (repositoryId: string) =>
                hasManagedBaseline &&
                managedRepositoryIds.has(repositoryId) &&
                !desiredRepositoryConfigs.has(repositoryId);

            if (!hasManagedBaseline) {
                this.logger.log({
                    message:
                        'No managed-repository baseline recorded yet — skipping stale reconciliation and recording the current set',
                    context: CentralizedConfigService.name,
                    metadata: {
                        organizationAndTeamData,
                        discoveredRepositories: discoveredRepositoryIds.size,
                    },
                });
            }

            const desiredDirectoryConfigsByRepository = new Map<
                string,
                Set<string>
            >();

            const desiredGroupFolderNamesByRepository = new Map<
                string,
                Set<string>
            >();

            const repositoriesWithDeletedDirectories = new Set<string>();

            for (const meta of configFiles) {
                if (!meta.repositoryId) {
                    continue;
                }

                if (meta.directoryPaths && meta.directoryPaths.length > 0) {
                    if (
                        !desiredGroupFolderNamesByRepository.has(
                            meta.repositoryId,
                        )
                    ) {
                        desiredGroupFolderNamesByRepository.set(
                            meta.repositoryId,
                            new Set<string>(),
                        );
                    }

                    try {
                        desiredGroupFolderNamesByRepository
                            .get(meta.repositoryId)
                            ?.add(buildGroupFolderName(meta.directoryPaths));
                    } catch {
                        // Skip metas with invalid path sets.
                    }
                }

                if (meta.directoryPath) {
                    if (
                        !desiredDirectoryConfigsByRepository.has(
                            meta.repositoryId,
                        )
                    ) {
                        desiredDirectoryConfigsByRepository.set(
                            meta.repositoryId,
                            new Set<string>(),
                        );
                    }

                    desiredDirectoryConfigsByRepository
                        .get(meta.repositoryId)
                        ?.add(meta.directoryPath);
                }
            }

            // Reuse existing deletion logic for directory scope removals.
            for (const repository of codeReviewConfig.configValue
                .repositories ?? []) {
                // No record of this repository ever having centralized
                // directory scopes — nothing here is ours to reconcile.
                const managedScopes = managedDirectoryScopes.get(repository.id);

                if (!managedScopes?.size) {
                    continue;
                }

                const desiredDirectoryPaths =
                    desiredDirectoryConfigsByRepository.get(repository.id) ??
                    new Set<string>();

                const desiredGroupFolderNames =
                    desiredGroupFolderNamesByRepository.get(repository.id) ??
                    new Set<string>();

                const staleDirectories = (repository.directories ?? []).filter(
                    (directory) => {
                        const primaryPath =
                            directory.folders?.[0]?.path ??
                            (directory as any).path;

                        let dbGroupFolderName: string | null = null;
                        if (
                            directory.folders &&
                            directory.folders.length > 0
                        ) {
                            try {
                                dbGroupFolderName = buildGroupFolderName(
                                    directory.folders.map((f) => f.path),
                                );
                            } catch {
                                dbGroupFolderName = null;
                            }
                        }

                        const isTrackedByGroup =
                            dbGroupFolderName !== null &&
                            desiredGroupFolderNames.has(dbGroupFolderName);
                        const isTrackedByPath =
                            primaryPath &&
                            desiredDirectoryPaths.has(primaryPath);

                        if (isTrackedByGroup || isTrackedByPath) {
                            return false;
                        }

                        // Absent from the config repo now. Only a removal if
                        // a previous sync owned this exact scope; anything
                        // else was created outside the centralized config.
                        return (
                            dbGroupFolderName !== null &&
                            managedScopes.has(dbGroupFolderName)
                        );
                    },
                );

                for (const staleDirectory of staleDirectories) {
                    await this.deleteRepositoryCodeReviewParameterUseCase.execute(
                        {
                            teamId: organizationAndTeamData.teamId,
                            repositoryId: repository.id,
                            directoryId: staleDirectory.id,
                            organizationAndTeamData,
                            actor,
                        },
                    );

                    repositoriesWithDeletedDirectories.add(repository.id);
                }
            }

            let refreshedCodeReviewConfig =
                await this.parametersService.findByKey(
                    ParametersKey.CODE_REVIEW_CONFIG,
                    organizationAndTeamData,
                );

            if (!refreshedCodeReviewConfig?.configValue) {
                return {
                    success: true,
                    message: 'Config cleaned up successfully',
                };
            }

            for (const repository of refreshedCodeReviewConfig.configValue
                .repositories ?? []) {
                // Only a repository that was managed before and is
                // absent now is a genuine removal. Everything else is either
                // still configured or was never ours to unconfigure.
                if (!isStaleRepository(repository.id)) {
                    continue;
                }

                const hasDirectories =
                    (repository.directories ?? []).length > 0;
                if (hasDirectories) {
                    continue;
                }

                const hasRepositoryConfig =
                    Boolean(repository.isSelected) ||
                    Boolean(
                        repository.configs &&
                        Object.keys(repository.configs).length > 0,
                    );

                const shouldTriggerRepositoryRemovalSideEffects =
                    hasRepositoryConfig ||
                    repositoriesWithDeletedDirectories.has(repository.id);

                if (!shouldTriggerRepositoryRemovalSideEffects) {
                    continue;
                }

                await this.deleteRepositoryCodeReviewParameterUseCase.execute({
                    teamId: organizationAndTeamData.teamId,
                    repositoryId: repository.id,
                    organizationAndTeamData,
                    actor,
                });
            }

            refreshedCodeReviewConfig = await this.parametersService.findByKey(
                ParametersKey.CODE_REVIEW_CONFIG,
                organizationAndTeamData,
            );

            if (!refreshedCodeReviewConfig?.configValue) {
                return {
                    success: true,
                    message: 'Config cleaned up successfully',
                };
            }

            let hasChanges = false;

            // Same rule for the global config — only reset it if a
            // previous sync owned a global `kodus-config.yml` that is now gone.
            const globalWasManaged =
                centralizedConfigParameter?.configValue?.managedGlobalConfig ===
                true;

            const shouldKeepGlobalConfig =
                desiredHasGlobalConfig || !globalWasManaged;

            const reconciledConfig: CodeReviewParameter = {
                ...refreshedCodeReviewConfig.configValue,
                configs: shouldKeepGlobalConfig
                    ? refreshedCodeReviewConfig.configValue.configs
                    : {},
                repositories: (
                    refreshedCodeReviewConfig.configValue.repositories ?? []
                ).map((repository) => {
                    const shouldKeepRepositoryConfig =
                        desiredRepositoryConfigs.has(repository.id) ||
                        !isStaleRepository(repository.id);

                    const nextRepository = {
                        ...repository,
                        configs: shouldKeepRepositoryConfig
                            ? repository.configs
                            : {},
                        isSelected:
                            shouldKeepRepositoryConfig ||
                            (repository.directories ?? []).length > 0,
                    };

                    if (
                        !hasChanges &&
                        (nextRepository.isSelected !== repository.isSelected ||
                            JSON.stringify(nextRepository.configs) !==
                                JSON.stringify(repository.configs))
                    ) {
                        hasChanges = true;
                    }

                    return nextRepository;
                }),
            };

            if (
                !hasChanges &&
                JSON.stringify(reconciledConfig.configs) !==
                    JSON.stringify(
                        refreshedCodeReviewConfig.configValue.configs,
                    )
            ) {
                hasChanges = true;
            }

            // Directory ids the centralized config may reconcile: exactly the
            // scopes a previous sync owned, by the same rule the directory
            // loop uses. A scope created in the UI is not Sync's to clean up,
            // and neither are its messages.
            const reconcilableDirectoryIds = new Set<string>(
                (refreshedCodeReviewConfig.configValue.repositories ?? [])
                    .flatMap((repository) => {
                        const managedScopes = managedDirectoryScopes.get(
                            repository.id,
                        );

                        if (!managedScopes?.size) {
                            return [];
                        }

                        return (repository.directories ?? [])
                            .filter((directory) => {
                                if (!directory.folders?.length) {
                                    return false;
                                }

                                try {
                                    return managedScopes.has(
                                        buildGroupFolderName(
                                            directory.folders.map(
                                                (folder) => folder.path,
                                            ),
                                        ),
                                    );
                                } catch (error) {
                                    // Folder paths that cannot be encoded are
                                    // a data anomaly, not a normal outcome.
                                    // Treating the scope as unreconcilable is
                                    // the safe answer, but it must leave a
                                    // trace — otherwise its messages are
                                    // silently skipped forever.
                                    this.logger.warn({
                                        message:
                                            'Skipping directory scope with unencodable folder paths while resolving reconcilable scopes',
                                        context: CentralizedConfigService.name,
                                        metadata: {
                                            organizationAndTeamData,
                                            repositoryId: repository.id,
                                            directoryId: directory.id,
                                            folderPaths: directory.folders.map(
                                                (folder) => folder.path,
                                            ),
                                        },
                                        error,
                                    });

                                    return false;
                                }
                            })
                            .map((directory) => directory.id);
                    }),
            );

            const staleMessagesResult = await this.removeStaleCustomMessages(
                configFiles,
                organizationAndTeamData,
                {
                    isStaleRepository,
                    globalWasManaged,
                    reconcilableDirectoryIds,
                },
            );

            if (!staleMessagesResult.success) {
                this.logger.warn({
                    message: 'Failed to remove stale custom messages',
                    context: CentralizedConfigService.name,
                    metadata: {
                        organizationAndTeamData,
                        removeStaleMessagesMessage: staleMessagesResult.message,
                    },
                });
            }

            // Record what this sync owns so the NEXT one can tell a
            // deleted `kodus-config.yml` from one that never existed. Written
            // even when nothing changed — the baseline is what makes the very
            // first run safe and every later run precise.
            //
            // Re-read before writing. The snapshot taken at the top of this
            // method is stale by now: the delete use case ran once per stale
            // scope in between, each one a round of git and database calls, so
            // a large organization spends seconds to minutes here. This key
            // holds more than the baseline — `enabled`, `repository` and
            // `activePullRequest` live on it, and two other writers touch them
            // meanwhile: CentralizedConfigPrService clears `activePullRequest`
            // from a webhook, and CentralizedConfigInitUseCase flips `enabled`
            // when an admin turns the feature off. Spreading the stale
            // snapshot would resurrect a cleared pull request, or re-enable a
            // configuration the user just disabled.
            const freshCentralizedConfig = await this.parametersService.findByKey(
                ParametersKey.CENTRALIZED_CONFIG,
                organizationAndTeamData,
            );

            // Gone entirely means the organization dropped centralized config
            // mid-sweep. Writing here would recreate the parameter from just
            // the baseline, leaving a record with no `repository` behind it.
            if (!freshCentralizedConfig?.configValue) {
                this.logger.warn({
                    message:
                        'Centralized config parameter disappeared mid-sync; not recording the managed-repository baseline',
                    context: CentralizedConfigService.name,
                    metadata: { organizationAndTeamData },
                });
            } else {
                await this.createOrUpdateParametersUseCase.execute(
                    ParametersKey.CENTRALIZED_CONFIG,
                    {
                        ...freshCentralizedConfig.configValue,
                        managedRepositoryIds: Array.from(
                            desiredRepositoryConfigs,
                        ),
                        managedDirectoryScopes: Object.fromEntries(
                            Array.from(
                                desiredGroupFolderNamesByRepository,
                                ([repositoryId, groupFolderNames]) => [
                                    repositoryId,
                                    Array.from(groupFolderNames),
                                ],
                            ),
                        ),
                        managedGlobalConfig: desiredHasGlobalConfig,
                    },
                    organizationAndTeamData,
                );
            }

            if (!hasChanges) {
                return {
                    success: true,
                    message: 'No stale configs to remove',
                };
            }

            await this.createOrUpdateParametersUseCase.execute(
                ParametersKey.CODE_REVIEW_CONFIG,
                reconciledConfig,
                organizationAndTeamData,
            );

            return {
                success: true,
                message: 'Stale configs removed successfully',
            };
        } catch (error) {
            this.logger.error({
                message: 'Error removing stale configs',
                context: CentralizedConfigService.name,
                metadata: {
                    organizationAndTeamData,
                    configFilesCount: configFiles.length,
                },
                error,
            });

            return {
                success: false,
                message: 'Error removing stale configs',
            };
        }
    }

    private sortConfigFiles(configFiles: IConfigFileMeta[]): IConfigFileMeta[] {
        const getPriority = (configFile: IConfigFileMeta) => {
            if (!configFile.repositoryId) {
                return 0;
            }

            if (!configFile.directoryPath) {
                return 1;
            }

            return 2;
        };

        return [...configFiles].sort((a, b) => {
            const priorityA = getPriority(a);
            const priorityB = getPriority(b);

            if (priorityA !== priorityB) {
                return priorityA - priorityB;
            }

            const depthA =
                a.directoryPath?.split('/').filter(Boolean).length ?? 0;
            const depthB =
                b.directoryPath?.split('/').filter(Boolean).length ?? 0;

            return depthA - depthB;
        });
    }

    private isKodyRulesScope(configFileMeta: IConfigFileMeta): boolean {
        const centralizedDirectoryPath =
            configFileMeta.centralizedDirectoryPath;

        if (!centralizedDirectoryPath) {
            return false;
        }

        return /(^|\/)\.kody-rules\/(review|memories)(\/|$)/.test(
            centralizedDirectoryPath,
        );
    }

    private async resolveGroupIdByExactPaths(
        organizationAndTeamData: OrganizationAndTeamData,
        repositoryId: string,
        paths: string[],
    ): Promise<string | undefined> {
        const param = await this.parametersService.findByKey(
            ParametersKey.CODE_REVIEW_CONFIG,
            organizationAndTeamData,
        );
        const configValue = param?.configValue as
            | CodeReviewParameter
            | undefined;
        const repo = configValue?.repositories?.find(
            (r) => String(r.id) === String(repositoryId),
        );
        if (!repo?.directories) return undefined;

        const normalize = (p: string): string =>
            p.startsWith('/') ? p : `/${p}`;
        const want = [...paths].map(normalize).sort();

        for (const dir of repo.directories) {
            const folders = dir.folders ?? [];
            if (folders.length !== want.length) continue;
            const got = folders.map((f) => normalize(f.path)).sort();
            const match = got.every((p, i) => p === want[i]);
            if (match) return String(dir.id);
        }
        return undefined;
    }

    //#region Custom Messages Sync Helpers
    private async syncCustomMessages(
        configFile: KodusConfigFile,
        configFileMeta: IConfigFileMeta,
        organizationAndTeamData: OrganizationAndTeamData,
        centralizedRepository: { name: string; id: string },
        actor: {
            organizationId: string;
            source: 'web' | 'sync' | 'cli';
            userEmail: string;
            userId: string;
        },
    ): Promise<{
        success: boolean;
        message: string;
    }> {
        const { repositoryId } = configFileMeta;

        // Discovery emits `directoryPaths` and stopped setting `directoryPath`
        // when multi-directory groups landed. Reading only the singular
        // spelling put every directory scope through the REPOSITORY branch
        // below, so a directory's custom messages were written onto the
        // repository — overwriting the repository's own messages, and never
        // producing a directory-level message at all.
        const directoryPath =
            configFileMeta.directoryPath ??
            configFileMeta.directoryPaths?.[0];

        // 1. Determine config level and resolve directory ID FIRST
        let configLevel: ConfigLevel;
        let repositoryIdForMessages: string | undefined;
        let directoryId: string | undefined;

        let targetRepo: { id: string; name: string } | undefined;
        if (repositoryId) {
            const repositories =
                await this.integrationConfigService.findIntegrationConfigFormatted<
                    Repositories[]
                >(IntegrationConfigKey.REPOSITORIES, organizationAndTeamData);

            const foundRepo = repositories?.find(
                (repo) => repo.id === repositoryId,
            );

            if (foundRepo && foundRepo.name) {
                targetRepo = { id: foundRepo.id, name: foundRepo.name };
            }
        }

        if (!repositoryId) {
            configLevel = ConfigLevel.GLOBAL;
            repositoryIdForMessages = 'global';
        } else if (!directoryPath) {
            configLevel = ConfigLevel.REPOSITORY;
            repositoryIdForMessages = repositoryId;
        } else {
            configLevel = ConfigLevel.DIRECTORY;
            repositoryIdForMessages = repositoryId;

            if (!targetRepo) {
                const message =
                    'Could not find target repository for directory ID resolution';
                this.logger.warn({
                    message,
                    context: CentralizedConfigService.name,
                    metadata: {
                        organizationAndTeamData,
                        repositoryId,
                        directoryPath,
                    },
                });
                return { success: false, message };
            }

            try {
                directoryId =
                    await this.codeBaseConfigService.getDirectoryIdForPath(
                        organizationAndTeamData,
                        targetRepo,
                        directoryPath,
                    );

                if (!directoryId) {
                    const message = `Could not resolve directory ID for custom messages`;
                    this.logger.warn({
                        message,
                        context: CentralizedConfigService.name,
                        metadata: {
                            organizationAndTeamData,
                            repositoryId,
                            directoryPath,
                        },
                    });
                    return { success: false, message };
                }
            } catch (error) {
                const message = `Error resolving directory ID for custom messages`;
                this.logger.error({
                    message,
                    context: CentralizedConfigService.name,
                    metadata: {
                        organizationAndTeamData,
                        repositoryId,
                        directoryPath,
                    },
                    error,
                });
                return { success: false, message };
            }
        }

        // 2. Now check if custom messages exist in the file
        const customMessages = configFile.customMessages;

        if (!customMessages) {
            try {
                const existingEntity =
                    await this.pullRequestMessagesService?.findOne({
                        organizationId: organizationAndTeamData.organizationId,
                        configLevel,
                        repositoryId: repositoryIdForMessages,
                        directoryId,
                    });

                if (existingEntity?.uuid) {
                    this.logger.log({
                        message:
                            'Removing orphaned custom messages (file exists but messages block was removed)',
                        context: CentralizedConfigService.name,
                        metadata: {
                            organizationAndTeamData,
                            configLevel,
                            repositoryId: repositoryIdForMessages,
                            directoryId,
                            entityUuid: existingEntity.uuid,
                        },
                    });

                    await this.pullRequestMessagesService.delete(
                        existingEntity.uuid,
                    );

                    return {
                        success: true,
                        message:
                            'Orphaned custom messages removed successfully',
                    };
                }
            } catch (error) {
                this.logger.warn({
                    message:
                        'Failed to check or remove orphaned custom messages',
                    context: CentralizedConfigService.name,
                    metadata: {
                        organizationAndTeamData,
                        configLevel,
                        repositoryId: repositoryIdForMessages,
                    },
                    error,
                });
            }

            return {
                success: true,
                message: 'No custom messages to sync',
            };
        }

        // 3. Proceed with normal creation/updating if custom messages DO exist
        try {
            const resolvedCustomMessages =
                await this.resolveCustomMessagesWithInheritance(
                    organizationAndTeamData,
                    configLevel,
                    targetRepo,
                    repositoryIdForMessages,
                    directoryId,
                    directoryPath,
                    customMessages,
                );

            const pullRequestMessages = {
                organizationId: organizationAndTeamData.organizationId,
                configLevel,
                repositoryId: repositoryIdForMessages,
                directoryId,
                startReviewMessage: resolvedCustomMessages.startReviewMessage,
                endReviewMessage: resolvedCustomMessages.endReviewMessage,
                errorReviewMessage: resolvedCustomMessages.errorReviewMessage,
                globalSettings: resolvedCustomMessages.globalSettings,
            };

            const userInfo = {
                uuid: actor.userId,
                email: actor.userEmail,
                organization: { uuid: actor.organizationId },
            };

            await this.createOrUpdatePullRequestMessagesUseCase.execute(
                userInfo,
                pullRequestMessages,
                {
                    skipAuthorization: true,
                    skipCentralizedPr: true,
                },
            );

            const message = 'Custom messages synced successfully';
            this.logger.log({
                message,
                context: CentralizedConfigService.name,
                metadata: {
                    organizationAndTeamData,
                    configLevel,
                    repositoryId: repositoryIdForMessages,
                    directoryId,
                },
            });

            return { success: true, message };
        } catch (error) {
            const message = 'Failed to sync custom messages';
            this.logger.error({
                message,
                context: CentralizedConfigService.name,
                metadata: {
                    organizationAndTeamData,
                    configLevel,
                    repositoryId: repositoryIdForMessages,
                    directoryId,
                },
                error,
            });

            return { success: false, message };
        }
    }

    private async resolveCustomMessagesWithInheritance(
        organizationAndTeamData: OrganizationAndTeamData,
        configLevel: ConfigLevel,
        targetRepo: { id: string; name: string } | undefined,
        repositoryId: string | undefined,
        directoryId: string | undefined,
        directoryPath: string | undefined,
        customMessagesFromFile: DeepPartial<CustomMessageConfig>,
    ): Promise<CustomMessageConfig> {
        // Get the default custom messages
        const { customMessages: defaultMessages } = getDefaultKodusConfigFile();

        // Get existing parent configs to merge with
        const parentMessages = await this.getResolvedParentCustomMessages(
            organizationAndTeamData,
            configLevel,
            targetRepo,
            repositoryId,
            directoryId,
            directoryPath,
        );

        // Merge: default -> parent -> file overrides
        return this.mergeCustomMessages(
            defaultMessages,
            parentMessages,
            customMessagesFromFile,
        );
    }

    private async getResolvedParentCustomMessages(
        organizationAndTeamData: OrganizationAndTeamData,
        configLevel: ConfigLevel,
        targetRepo: { id: string; name: string } | undefined,
        repositoryId: string | undefined,
        directoryId: string | undefined,
        directoryPath: string | undefined,
    ): Promise<Partial<CustomMessageConfig>> {
        const globalEntity = await this.pullRequestMessagesService?.findOne({
            organizationId: organizationAndTeamData.organizationId,
            configLevel: ConfigLevel.GLOBAL,
        });
        const globalMessages =
            this.extractCustomMessagesFromEntity(globalEntity);

        if (configLevel === ConfigLevel.GLOBAL) {
            return globalMessages;
        }

        const repoEntity = await this.pullRequestMessagesService?.findOne({
            organizationId: organizationAndTeamData.organizationId,
            repositoryId,
            configLevel: ConfigLevel.REPOSITORY,
        });
        const repoMessages = this.extractCustomMessagesFromEntity(repoEntity);

        let mergedMessages = this.mergeCustomMessages(
            {},
            globalMessages,
            repoMessages,
        );

        if (configLevel === ConfigLevel.REPOSITORY) {
            return mergedMessages;
        }

        if (
            configLevel === ConfigLevel.DIRECTORY &&
            directoryPath &&
            targetRepo
        ) {
            // Trim slashes and split path
            const cleanPath = directoryPath.replace(/^\/+|\/+$/g, '');
            const segments = cleanPath.split('/');

            // Traverse parent directories sequentially
            let currentPath = '';
            for (let i = 0; i < segments.length - 1; i++) {
                currentPath = currentPath
                    ? `${currentPath}/${segments[i]}`
                    : segments[i];

                try {
                    const parentDirId =
                        await this.codeBaseConfigService.getDirectoryIdForPath(
                            organizationAndTeamData,
                            targetRepo,
                            currentPath,
                        );

                    if (parentDirId) {
                        const parentDirEntity =
                            await this.pullRequestMessagesService?.findOne({
                                organizationId:
                                    organizationAndTeamData.organizationId,
                                repositoryId,
                                directoryId: parentDirId,
                                configLevel: ConfigLevel.DIRECTORY,
                            });

                        if (parentDirEntity) {
                            const parentDirMessages =
                                this.extractCustomMessagesFromEntity(
                                    parentDirEntity,
                                );
                            mergedMessages = this.mergeCustomMessages(
                                mergedMessages,
                                parentDirMessages,
                            );
                        }
                    }
                } catch (error) {
                    this.logger.warn({
                        message: `Failed to resolve parent directory messages for path: ${currentPath}`,
                        context: CentralizedConfigService.name,
                        metadata: {
                            organizationAndTeamData,
                            repositoryId,
                            directoryPath,
                        },
                        error,
                    });
                }
            }
        }

        return mergedMessages;
    }

    private extractCustomMessagesFromEntity(
        entity: any,
    ): Partial<CustomMessageConfig> {
        if (!entity) {
            return {};
        }

        const json = entity.toJson ? entity.toJson() : entity;
        return {
            startReviewMessage: json?.startReviewMessage,
            endReviewMessage: json?.endReviewMessage,
            errorReviewMessage: json?.errorReviewMessage,
            globalSettings: json?.globalSettings,
        };
    }

    private mergeCustomMessages(
        base: any,
        ...overrides: any[]
    ): CustomMessageConfig {
        const merged = { ...base };

        for (const override of overrides) {
            if (override.startReviewMessage) {
                merged.startReviewMessage = override.startReviewMessage;
            }
            if (override.endReviewMessage) {
                merged.endReviewMessage = override.endReviewMessage;
            }
            if (override.errorReviewMessage) {
                merged.errorReviewMessage = override.errorReviewMessage;
            }
            if (override.globalSettings) {
                merged.globalSettings = {
                    ...merged.globalSettings,
                    ...override.globalSettings,
                };
            }
        }

        let defaultConfigs: DeepPartial<CustomMessageConfig> | undefined;
        if (
            !merged.startReviewMessage ||
            !merged.endReviewMessage ||
            !merged.errorReviewMessage ||
            !merged.globalSettings?.hideComments ||
            !merged.globalSettings?.suggestionCopyPrompt
        ) {
            const defaultConfigFile = getDefaultKodusConfigFile();
            defaultConfigs = defaultConfigFile?.customMessages;

            if (!defaultConfigs) {
                this.logger.warn({
                    message:
                        'Default custom messages are missing from default config file',
                    context: CentralizedConfigService.name,
                });

                throw new Error(
                    'Default custom messages are missing from default config file',
                );
            }
        }

        // Ensure all required fields are present with defaults
        return {
            startReviewMessage:
                merged.startReviewMessage || defaultConfigs?.startReviewMessage,
            endReviewMessage:
                merged.endReviewMessage || defaultConfigs?.endReviewMessage,
            errorReviewMessage:
                merged.errorReviewMessage ||
                defaultConfigs?.errorReviewMessage,
            globalSettings: {
                hideComments:
                    merged.globalSettings?.hideComments ??
                    defaultConfigs?.globalSettings?.hideComments,
                suggestionCopyPrompt:
                    merged.globalSettings?.suggestionCopyPrompt ??
                    defaultConfigs?.globalSettings?.suggestionCopyPrompt,
            },
        };
    }

    /**
     * @param ownership what the centralized config is allowed to reconcile.
     *        Without it this sweep deletes every message whose scope the
     *        current discovery does not mention: a repository inheriting the
     *        global config is not a repository the user unconfigured.
     */
    private async removeStaleCustomMessages(
        configFiles: IConfigFileMeta[],
        organizationAndTeamData: OrganizationAndTeamData,
        ownership: {
            /** Owned by a previous sync and absent now — a genuine removal. */
            isStaleRepository: (repositoryId: string) => boolean;
            /** A previous sync owned a global `kodus-config.yml`. */
            globalWasManaged: boolean;
            /** Directory ids belonging to repositories the config owns. */
            reconcilableDirectoryIds: Set<string>;
        },
    ): Promise<{
        success: boolean;
        message: string;
    }> {
        try {
            const existingMessages =
                await this.pullRequestMessagesService?.find({
                    organizationId: organizationAndTeamData.organizationId,
                });

            if (!existingMessages || existingMessages.length === 0) {
                return {
                    success: true,
                    message: 'No existing custom messages to remove',
                };
            }

            const repositories =
                await this.integrationConfigService.findIntegrationConfigFormatted<
                    Repositories[]
                >(IntegrationConfigKey.REPOSITORIES, organizationAndTeamData);

            const desiredKeys = new Set<string>();

            const repositoriesMap = new Map(
                repositories?.map((repo) => [repo.id, repo]) ?? [],
            );

            // Any directory scope this sweep could not resolve to an id leaves
            // the desired `DIR:` set incomplete, which would read as "these
            // scopes are gone". Fail closed: skip directory messages entirely.
            let directoryScopesFullyResolved = true;

            for (const meta of configFiles) {
                if (!meta.repositoryId) {
                    desiredKeys.add(`GLOBAL`);
                    continue;
                }

                // Discovery stopped setting `directoryPath` when
                // multi-directory groups landed and
                // emits `directoryPaths` instead. Reading only the singular
                // spelling produced an empty desired `DIR:` set on every sync,
                // so every directory-level message was permanently stale.
                const scopePaths = meta.directoryPaths?.length
                    ? meta.directoryPaths
                    : meta.directoryPath
                      ? [meta.directoryPath]
                      : [];

                if (scopePaths.length === 0) {
                    desiredKeys.add(`REPO:${meta.repositoryId}`);
                    continue;
                }

                const targetRepo = repositoriesMap.get(meta.repositoryId);

                if (!targetRepo?.name) {
                    directoryScopesFullyResolved = false;
                    continue;
                }

                for (const scopePath of scopePaths) {
                    try {
                        const directoryId =
                            await this.codeBaseConfigService.getDirectoryIdForPath(
                                organizationAndTeamData,
                                {
                                    id: targetRepo.id,
                                    name: targetRepo.name,
                                },
                                scopePath,
                            );

                        if (directoryId) {
                            desiredKeys.add(`DIR:${directoryId}`);
                        } else {
                            directoryScopesFullyResolved = false;
                        }
                    } catch (error) {
                        directoryScopesFullyResolved = false;

                        this.logger.warn({
                            message: `Failed to resolve directory ID for stale message cleanup for path: ${scopePath}`,
                            context: CentralizedConfigService.name,
                            metadata: {
                                organizationAndTeamData,
                                repositoryId: meta.repositoryId,
                                directoryPath: scopePath,
                            },
                            error,
                        });
                    }
                }
            }

            // 3. Compare and delete stale entities
            for (const message of existingMessages) {
                let key: string | undefined;
                // Absence only means "removed" for a scope the centralized
                // config owned. Everything else in this organization's
                // messages was authored elsewhere and is not Sync's to delete.
                let isOwnedScope = false;

                if (message.configLevel === ConfigLevel.GLOBAL) {
                    key = 'GLOBAL';
                    isOwnedScope = ownership.globalWasManaged;
                } else if (
                    message.configLevel === ConfigLevel.REPOSITORY &&
                    message.repositoryId
                ) {
                    key = `REPO:${message.repositoryId}`;
                    isOwnedScope = ownership.isStaleRepository(
                        message.repositoryId,
                    );
                } else if (
                    message.configLevel === ConfigLevel.DIRECTORY &&
                    message.directoryId
                ) {
                    key = `DIR:${message.directoryId}`;
                    isOwnedScope =
                        directoryScopesFullyResolved &&
                        ownership.reconcilableDirectoryIds.has(
                            message.directoryId,
                        );
                }

                if (key && isOwnedScope && !desiredKeys.has(key)) {
                    // Extract the UUID from the entity
                    const entityUuid = message.uuid;

                    if (!entityUuid) {
                        this.logger.warn({
                            message:
                                'Cannot delete stale message: missing uuid on entity',
                            context: CentralizedConfigService.name,
                            metadata: {
                                organizationAndTeamData,
                                configLevel: message.configLevel,
                                repositoryId: message.repositoryId,
                            },
                        });
                        continue;
                    }

                    this.logger.log({
                        message: 'Removing stale custom message configuration',
                        context: CentralizedConfigService.name,
                        metadata: {
                            organizationAndTeamData,
                            configLevel: message.configLevel,
                            repositoryId: message.repositoryId,
                            directoryId: message.directoryId,
                            entityUuid,
                        },
                    });

                    // Execute deletion using only the uuid
                    await this.pullRequestMessagesService.delete(entityUuid);
                }
            }

            const message = 'Stale custom messages removed successfully';
            this.logger.log({
                message,
                context: CentralizedConfigService.name,
                metadata: {
                    organizationAndTeamData,
                    configFilesCount: configFiles.length,
                },
            });

            return {
                success: true,
                message,
            };
        } catch (error) {
            const message = 'Error removing stale custom messages';
            this.logger.error({
                message,
                context: CentralizedConfigService.name,
                metadata: {
                    organizationAndTeamData,
                    configFilesCount: configFiles.length,
                },
                error,
            });

            return {
                success: false,
                message,
            };
        }
    }
    //#endregion

    //#region Kody Rules Sync Helpers
    async discoverKodyRulesFiles(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        tree?: ICentralizedRepositoryTree;
    }): Promise<IKodyRuleFileMeta[]> {
        const { organizationAndTeamData, repository } = params;

        const ruleFilePaths = await this.scanRepositoryTree<IKodyRuleFileMeta>(
            organizationAndTeamData,
            repository,
            (item, resolvedRepoIds) => {
                const fileName = path.basename(item.path);
                const fileExt = path.extname(fileName).toLowerCase();

                if (!['.yml', '.yaml'].includes(fileExt)) return null;

                const dirName = path.dirname(item.path);

                let ruleType: KodyRulesType;
                if (dirName.includes('.kody-rules/memories')) {
                    ruleType = KodyRulesType.MEMORY;
                } else if (dirName.includes('.kody-rules/review')) {
                    ruleType = KodyRulesType.STANDARD;
                } else {
                    if (dirName.includes('.kody-rules')) {
                        this.logger.warn({
                            message:
                                'Skipping YAML under .kody-rules/ that is not inside review/ or memories/. Move the file into review/ for code review rules or memories/ for memories.',
                            context: CentralizedConfigService.name,
                            metadata: {
                                organizationAndTeamData,
                                filePath: item.path,
                            },
                        });
                    }
                    return null;
                }

                const pathSegments = dirName.split('/');
                const kodyRulesIndex = pathSegments.indexOf('.kody-rules');

                if (
                    kodyRulesIndex === -1 ||
                    pathSegments.length < kodyRulesIndex + 2
                ) {
                    return null;
                }

                let repositoryId: string | undefined;
                let directoryPath: string | undefined;
                let directoryPaths: string[] | undefined;
                let centralizedDirectoryPath: string;
                const rulesSubdir =
                    ruleType === KodyRulesType.MEMORY ? 'memories' : 'review';

                if (kodyRulesIndex === 0) {
                    // Global rules
                    centralizedDirectoryPath = `.kody-rules/${rulesSubdir}`;
                } else {
                    // Repository/Directory-group rules
                    const match = this.matchRepositoryPrefix(
                        pathSegments.slice(0, kodyRulesIndex),
                        resolvedRepoIds,
                    );

                    if (!match) {
                        const repoName = pathSegments[0];
                        this.logger.warn({
                            message: `Could not resolve repository ID for repository name: ${repoName}`,
                            context: CentralizedConfigService.name,
                            metadata: { organizationAndTeamData, repoName },
                        });
                        return null;
                    }

                    const { repoName, remainder: directorySegments } = match;
                    repositoryId = match.repoId;

                    if (directorySegments.length === 0) {
                        centralizedDirectoryPath = `${repoName}/.kody-rules/${rulesSubdir}`;
                    } else if (directorySegments.length === 1) {
                        const decoded = parseGroupFolderName(
                            directorySegments[0],
                        );
                        if (!decoded) {
                            this.logger.warn({
                                message:
                                    'Skipping Kody rule — group folder is not a valid path encoding',
                                context: CentralizedConfigService.name,
                                metadata: {
                                    organizationAndTeamData,
                                    repoName,
                                    folder: directorySegments[0],
                                },
                            });
                            return null;
                        }

                        directoryPaths = decoded.map((p) =>
                            p.startsWith('/') ? p : `/${p}`,
                        );
                        directoryPath = directoryPaths[0];
                        centralizedDirectoryPath = `${repoName}/${directorySegments[0]}/.kody-rules/${rulesSubdir}`;
                    } else {
                        this.logger.warn({
                            message:
                                'Skipping Kody rule at unsupported nested path',
                            context: CentralizedConfigService.name,
                            metadata: {
                                organizationAndTeamData,
                                repoName,
                                path: dirName,
                            },
                        });
                        return null;
                    }
                }

                return {
                    centralizedDirectoryPath,
                    repositoryId,
                    directoryPath,
                    directoryPaths,
                    ruleType,
                    ruleFilePath: item.path,
                    path: item.path,
                };
            },
            params.tree,
        );

        return this.sortKodyRuleFiles(ruleFilePaths);
    }

    private sortKodyRuleFiles(
        ruleFiles: IKodyRuleFileMeta[],
    ): IKodyRuleFileMeta[] {
        const getPriority = (ruleFile: IKodyRuleFileMeta) => {
            if (!ruleFile.repositoryId) {
                return 0; // Global
            }

            if (!ruleFile.directoryPath) {
                return 1; // Repository
            }

            return 2; // Directory
        };

        return [...ruleFiles].sort((a, b) => {
            const priorityA = getPriority(a);
            const priorityB = getPriority(b);

            if (priorityA !== priorityB) {
                return priorityA - priorityB;
            }

            // For same priority, sort by directory depth
            const depthA =
                a.directoryPath?.split('/').filter(Boolean).length ?? 0;
            const depthB =
                b.directoryPath?.split('/').filter(Boolean).length ?? 0;

            return depthA - depthB;
        });
    }

    async fetchKodyRuleFile(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { name: string; id: string };
        filePath: string;
    }): Promise<DeepPartial<IKodyRule> | null> {
        const { organizationAndTeamData, repository, filePath } = params;

        try {
            const defaultBranch =
                await this.codeManagementService.getDefaultBranch({
                    organizationAndTeamData,
                    repository,
                });

            const response =
                await this.codeManagementService.getRepositoryContentFile({
                    organizationAndTeamData,
                    repository,
                    file: { filename: filePath },
                    pullRequest: {
                        head: { ref: defaultBranch },
                        base: { ref: defaultBranch },
                    },
                });

            if (!response || !response.data || !response.data.content) {
                return null;
            }

            let content = response.data.content;

            if (response.data.encoding === 'base64') {
                content = Buffer.from(content, 'base64').toString('utf-8');
            }

            const parsedRule = yaml.load(content);

            return parsedRule;
        } catch (error) {
            this.logger.error({
                message:
                    'Error fetching centralized Kody rule file from repository',
                context: CentralizedConfigService.name,
                metadata: {
                    organizationAndTeamData,
                    repository,
                    filePath,
                },
                error,
            });

            return null;
        }
    }

    /**
     * The write is also what re-runs a rule's reference detection. A rule
     * whose last detection failed (a referenced file not there yet, a
     * provider or model error) is written again, so the next sync retries it
     * as every sync did before. Every rule is asked, not only one with a
     * reference id: a first detection that failed leaves none. A clean
     * detection stores a revision (with its answer), so a rule that
     * references nothing reads as clean and is skipped. When the answer
     * cannot be read, the rule is written, as before.
     */
    private async referenceDetectionFailed(
        rule: Partial<IKodyRule>,
    ): Promise<boolean> {
        if (!rule.uuid) {
            return false;
        }
        try {
            return await this.contextReferenceDetectionService.lastDetectionFailed(
                'kodyRule',
                rule.uuid,
            );
        } catch {
            return true;
        }
    }

    async synchronizeKodyRules(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        ruleFiles: IKodyRuleFileMeta[];
        actor: {
            organizationId: string;
            source: 'web' | 'sync' | 'cli';
            userEmail: string;
            userId: string;
        };
        source?: CentralizedRuleSource;
    }): Promise<{
        success: boolean;
        message: string;
        syncedRuleCount?: number;
        failureDetails?: Array<{ file: string; error: string }>;
    }> {
        const { organizationAndTeamData, ruleFiles, actor } = params;

        try {
            const centralizedRepository =
                await this.getCentralizedConfigRepository(
                    organizationAndTeamData,
                );
            const source =
                params.source ??
                (await this.getCentralizedSource(organizationAndTeamData));

            let syncedCount = 0;
            const failureDetails: Array<{ file: string; error: string }> = [];

            const repositories =
                await this.integrationConfigService.findIntegrationConfigFormatted<
                    Repositories[]
                >(IntegrationConfigKey.REPOSITORIES, organizationAndTeamData);

            const repositoriesMap = new Map<
                string,
                { id: string; name: string }
            >();

            repositories?.forEach((repo) => {
                if (repo.id && repo.name) {
                    repositoriesMap.set(repo.id, {
                        id: repo.id,
                        name: repo.name,
                    });
                }
            });

            const directoryIdCache = new Map<string, string>();

            const existingRulesEntity =
                await this.kodyRulesService.findByOrganizationId(
                    organizationAndTeamData.organizationId,
                );

            const getSourcePathLookupKey = (sourcePath?: string) =>
                (sourcePath || '').split('#')[0];

            const existingRuleBySourcePath = new Map<
                string,
                {
                    uuid: string;
                    status?: KodyRulesStatus;
                    origin?: KodyRulesOrigin;
                    updatedAt?: Date;
                    own: boolean;
                }
            >();

            const existingRuleByUuid = new Map(
                (existingRulesEntity?.rules || [])
                    .filter((rule) => rule.uuid)
                    .map((rule) => [rule.uuid, rule]),
            );

            for (const existingRule of existingRulesEntity?.rules || []) {
                const sourcePathKey = getSourcePathLookupKey(
                    existingRule.centralizedConfig?.path,
                );

                if (!sourcePathKey || !existingRule.uuid) {
                    continue;
                }

                // Another config repository's rule at the same path is not
                // this sync's to update (#2215). A rule synced before sources
                // were recorded is adopted, unless one of its own exists.
                const owner = centralizedRuleOwner(
                    existingRule.centralizedConfig,
                    source,
                );
                if (owner === 'other') {
                    continue;
                }
                const own = owner === 'own';

                const currentMapped =
                    existingRuleBySourcePath.get(sourcePathKey);

                if (!currentMapped || (own && !currentMapped.own)) {
                    existingRuleBySourcePath.set(sourcePathKey, {
                        uuid: existingRule.uuid,
                        status: existingRule.status,
                        origin: existingRule.origin,
                        updatedAt: existingRule.updatedAt,
                        own,
                    });
                    continue;
                }

                if (currentMapped.own && !own) {
                    continue;
                }

                const currentIsDeleted =
                    currentMapped.status === KodyRulesStatus.DELETED;
                const nextIsDeleted =
                    existingRule.status === KodyRulesStatus.DELETED;

                // Prefer non-deleted rules for the same source path to avoid creating duplicates.
                if (currentIsDeleted && !nextIsDeleted) {
                    existingRuleBySourcePath.set(sourcePathKey, {
                        uuid: existingRule.uuid,
                        status: existingRule.status,
                        origin: existingRule.origin,
                        updatedAt: existingRule.updatedAt,
                        own,
                    });
                    continue;
                }

                const currentUpdatedAt =
                    currentMapped.updatedAt instanceof Date
                        ? currentMapped.updatedAt.getTime()
                        : new Date(currentMapped.updatedAt || 0).getTime();
                const nextUpdatedAt =
                    existingRule.updatedAt instanceof Date
                        ? existingRule.updatedAt.getTime()
                        : new Date(existingRule.updatedAt || 0).getTime();

                if (nextUpdatedAt > currentUpdatedAt) {
                    existingRuleBySourcePath.set(sourcePathKey, {
                        uuid: existingRule.uuid,
                        status: existingRule.status,
                        origin: existingRule.origin,
                        updatedAt: existingRule.updatedAt,
                        own,
                    });
                }
            }

            for (const ruleFileMeta of ruleFiles) {
                try {
                    const ruleContent = await this.fetchKodyRuleFile({
                        organizationAndTeamData,
                        repository: centralizedRepository,
                        filePath: ruleFileMeta.ruleFilePath,
                    });

                    if (!ruleContent) {
                        failureDetails.push({
                            file: ruleFileMeta.ruleFilePath,
                            error: 'Could not fetch or parse rule file',
                        });
                        continue;
                    }

                    if (!ruleContent.title || !ruleContent.rule) {
                        failureDetails.push({
                            file: ruleFileMeta.ruleFilePath,
                            error: 'Missing required fields: title and/or rule',
                        });
                        continue;
                    }

                    let directoryId: string | undefined;

                    // Repo-first: when the rule lives under an encoded group
                    // folder (multiple paths), ensure the corresponding group
                    // exists in DB with the exact path set before resolving
                    // its id. This is what creates groups for rule-only
                    // folders (no kodus-config.yml at the group level).
                    if (
                        ruleFileMeta.directoryPaths &&
                        ruleFileMeta.directoryPaths.length > 0 &&
                        ruleFileMeta.repositoryId
                    ) {
                        try {
                            await this.updateOrCreateCodeReviewParameterUseCase.execute(
                                {
                                    actor,
                                    skipAuthorization: true,
                                    configValue: {},
                                    organizationAndTeamData,
                                    repositoryId: ruleFileMeta.repositoryId,
                                    directoryPaths:
                                        ruleFileMeta.directoryPaths,
                                } as any,
                            );

                            directoryId =
                                await this.resolveGroupIdByExactPaths(
                                    organizationAndTeamData,
                                    ruleFileMeta.repositoryId,
                                    ruleFileMeta.directoryPaths,
                                );
                        } catch (error) {
                            this.logger.warn({
                                message:
                                    'Failed to ensure directory group exists for rule; falling back to single-path lookup',
                                context: CentralizedConfigService.name,
                                metadata: {
                                    organizationAndTeamData,
                                    repositoryId: ruleFileMeta.repositoryId,
                                    directoryPaths:
                                        ruleFileMeta.directoryPaths,
                                    filePath: ruleFileMeta.ruleFilePath,
                                },
                                error,
                            });
                        }
                    }

                    if (
                        !directoryId &&
                        ruleFileMeta.directoryPath &&
                        ruleFileMeta.repositoryId
                    ) {
                        const targetRepo = repositoriesMap.get(
                            ruleFileMeta.repositoryId,
                        );

                        if (targetRepo?.name) {
                            directoryId = directoryIdCache.get(
                                ruleFileMeta.directoryPath,
                            );

                            if (!directoryId) {
                                try {
                                    directoryId =
                                        await this.codeBaseConfigService.getDirectoryIdForPath(
                                            organizationAndTeamData,
                                            {
                                                id: targetRepo.id,
                                                name: targetRepo.name,
                                            },
                                            ruleFileMeta.directoryPath,
                                        );

                                    if (directoryId) {
                                        directoryIdCache.set(
                                            ruleFileMeta.directoryPath,
                                            directoryId,
                                        );
                                    }
                                } catch (error) {
                                    this.logger.warn({
                                        message:
                                            'Could not resolve directory ID for rule',
                                        context: CentralizedConfigService.name,
                                        metadata: {
                                            organizationAndTeamData,
                                            repositoryId:
                                                ruleFileMeta.repositoryId,
                                            directoryPath:
                                                ruleFileMeta.directoryPath,
                                            filePath: ruleFileMeta.ruleFilePath,
                                        },
                                        error,
                                    });
                                }
                            }
                        }
                    }

                    const compliance =
                        this.ensureKodyRuleCompliance(ruleContent);

                    if (!compliance.success) {
                        failureDetails.push({
                            file: ruleFileMeta.ruleFilePath,
                            error: `Rule file does not comply with required schema: ${compliance.reason}`,
                        });
                        continue;
                    }
                    const compliantRule = compliance.data;

                    const { enabled, ...ruleFields } = compliantRule;
                    const existingMatch = existingRuleBySourcePath.get(
                        getSourcePathLookupKey(ruleFileMeta.path),
                    );

                    // Sync mirrors content, not the approval lifecycle. Only
                    // already-approved rules (ACTIVE/PAUSED) follow the YAML's
                    // `enabled` flag. A rule in any other lifecycle state
                    // (PENDING approval, REJECTED, ...) keeps its status, so
                    // merging the centralized-config PR can't silently approve
                    // a pending rule or resurrect a rejected one.
                    //
                    // DELETED is not an approval state — stale cleanup
                    // soft-deletes rules whose files are missing from the
                    // default branch. If git has the file again, restore
                    // ACTIVE/PAUSED from `enabled` instead of leaving the
                    // rule hidden in the UI.
                    // Likewise, keep an existing rule's origin instead of
                    // reclassifying it as a repo-file sync.
                    const existingStatus = existingMatch?.status;
                    const isExistingApproved =
                        existingStatus === KodyRulesStatus.ACTIVE ||
                        existingStatus === KodyRulesStatus.PAUSED;
                    const isStaleDeleted =
                        existingStatus === KodyRulesStatus.DELETED;
                    const resolvedStatus =
                        existingStatus &&
                        !isExistingApproved &&
                        !isStaleDeleted
                            ? existingStatus
                            : enabled === false
                              ? KodyRulesStatus.PAUSED
                              : KodyRulesStatus.ACTIVE;

                    const ruleDto = {
                        ...ruleFields,
                        uuid: existingMatch?.uuid,
                        type: ruleFileMeta.ruleType,
                        status: resolvedStatus,
                        repositoryId: ruleFileMeta.repositoryId || 'global',
                        directoryId,
                        centralizedConfig: {
                            path: ruleFileMeta.path,
                            status: KodyRuleCentralizedStatus.SYNCED,
                            ...centralizedSourceStamp(
                                source,
                                existingMatch
                                    ? existingRuleByUuid.get(existingMatch.uuid)
                                          ?.centralizedConfig
                                    : undefined,
                            ),
                        },
                        origin:
                            existingMatch?.origin ??
                            KodyRulesOrigin.REPO_FILE_SYNC,
                    };

                    // Every PR event runs this sync. A file nobody edited
                    // produces the rule already stored, and writing it back
                    // rewrote the organization's whole rules document and
                    // recompiled the rule's detector (an LLM call) each time.
                    const storedRule = existingMatch
                        ? existingRuleByUuid.get(existingMatch.uuid)
                        : undefined;
                    if (
                        storedRule &&
                        syncedRuleIsUnchanged(storedRule, ruleDto) &&
                        !(await this.referenceDetectionFailed(storedRule))
                    ) {
                        syncedCount++;
                        continue;
                    }

                    await this.createOrUpdateKodyRulesUseCase.execute(
                        ruleDto,
                        organizationAndTeamData.organizationId,
                        actor,
                        true,
                        organizationAndTeamData.teamId,
                    );

                    syncedCount++;
                } catch (error) {
                    failureDetails.push({
                        file: ruleFileMeta.ruleFilePath,
                        error:
                            error instanceof Error
                                ? error.message
                                : 'Unknown error',
                    });

                    this.logger.error({
                        message: 'Error syncing individual Kody rule file',
                        context: CentralizedConfigService.name,
                        metadata: {
                            organizationAndTeamData,
                            filePath: ruleFileMeta.ruleFilePath,
                        },
                        error,
                    });
                }
            }

            const hasFailures = failureDetails.length > 0;
            const message = hasFailures
                ? `Kody rules sync incomplete — synced ${syncedCount}, failed ${failureDetails.length}`
                : `Kody rules synchronized successfully. Synced: ${syncedCount}, Failed: 0`;

            if (failureDetails.length > 0) {
                this.logger.warn({
                    message,
                    context: CentralizedConfigService.name,
                    metadata: {
                        organizationAndTeamData,
                        syncedCount,
                        failureCount: failureDetails.length,
                        failureDetails,
                    },
                });
            } else {
                this.logger.log({
                    message,
                    context: CentralizedConfigService.name,
                    metadata: {
                        organizationAndTeamData,
                        syncedCount,
                    },
                });
            }

            return {
                // A partial sync must NOT report success — the use-case
                // surfaces this so the caller sees the real state (not a
                // success-shaped result), and removeStale* does not run on an
                // incomplete materialization.
                success: !hasFailures,
                message,
                syncedRuleCount: syncedCount,
                failureDetails: hasFailures ? failureDetails : undefined,
            };
        } catch (error) {
            this.logger.error({
                message: 'Error synchronizing Kody rules',
                context: CentralizedConfigService.name,
                metadata: {
                    organizationAndTeamData,
                    ruleFilesCount: ruleFiles.length,
                },
                error,
            });

            return {
                success: false,
                message: 'Error synchronizing Kody rules',
                failureDetails: [
                    {
                        file: 'general',
                        error:
                            error instanceof Error
                                ? error.message
                                : 'Unknown error',
                    },
                ],
            };
        }
    }

    private ensureKodyRuleCompliance(ruleContent: any) {
        const result = kodyRuleSchema
            .pick({
                title: true,
                rule: true,
                severity: true,
                examples: true,
                inheritance: true,
                scope: true,
                path: true,
            })
            .extend({
                // Rule files may say `High`; severity is stored in lowercase.
                severity: z
                    .preprocess(
                        (value) =>
                            typeof value === 'string'
                                ? value.toLowerCase()
                                : value,
                        z.enum(KodyRuleSeverity),
                    )
                    .default(KodyRuleSeverity.MEDIUM),
                examples: z.array(kodyRulesExampleSchema).default([]),
                path: z.string().default('**/*'),
                scope: z.enum(KodyRulesScope).default(KodyRulesScope.FILE),
                inheritance: kodyRulesInheritanceSchema.default({
                    inheritable: true,
                    include: [],
                    exclude: [],
                }),
                enabled: z.boolean().default(true),
            })
            .safeParse(ruleContent);

        if (result.success) {
            return { success: true as const, data: result.data };
        }
        // Name the field and why, so the owner knows what to change in the
        // YAML; a bare "does not comply" left them guessing.
        const reason = result.error.issues
            .map((issue) =>
                issue.path.length
                    ? `${issue.path.join('.')}: ${issue.message}`
                    : issue.message,
            )
            .join('; ');
        return { success: false as const, reason };
    }

    async removeStaleKodyRules(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        ruleFiles: IKodyRuleFileMeta[];
        /**
         * Config files found by the SAME repository-tree read that produced
         * `ruleFiles`. A configured centralized repository always holds at
         * least the root `kodus-config.yml`, so finding any config file is
         * proof the read worked — which is what tells "the user deleted the
         * last rule" apart from "the tree came back empty".
         */
        configFiles?: IConfigFileMeta[];
        /**
         * Files the read that found `ruleFiles` returned. Any file proves the
         * read worked, also in a Git connection's own config, which holds no
         * root `kodus-config.yml`.
         */
        repositoryFileCount?: number;
        actor: {
            organizationId: string;
            source: 'sync' | 'web' | 'cli';
            userEmail: string;
            userId: string;
        };
        source?: CentralizedRuleSource;
    }): Promise<{
        success: boolean;
        message: string;
        removedRuleCount?: number;
    }> {
        const {
            organizationAndTeamData,
            ruleFiles,
            configFiles,
            repositoryFileCount,
            actor,
        } = params;

        try {
            const source =
                params.source ??
                (await this.getCentralizedSource(organizationAndTeamData));
            let singleSource: boolean | undefined;
            const ownsRule = async (
                centralizedConfig: IKodyRule['centralizedConfig'],
            ) => {
                const owner = centralizedRuleOwner(centralizedConfig, source);
                if (owner !== 'unstamped') return owner === 'own';
                singleSource ??= await this.hasSingleCentralizedSource(
                    organizationAndTeamData.organizationId,
                );
                return singleSource;
            };

            let teamRepositoryIds: Set<string> | undefined;
            const discoverableHere = async (repositoryId?: string) => {
                if (!repositoryId || repositoryId === 'global') return true;
                teamRepositoryIds ??= new Set(
                    (
                        (await this.integrationConfigService.findIntegrationConfigFormatted<
                            Array<{ id: string | number }>
                        >(
                            IntegrationConfigKey.REPOSITORIES,
                            organizationAndTeamData,
                        )) ?? []
                    ).map((repository) => String(repository?.id)),
                );
                return teamRepositoryIds.has(String(repositoryId));
            };

            const existingEntity =
                await this.kodyRulesService.findByOrganizationId(
                    organizationAndTeamData.organizationId,
                );

            if (!existingEntity) {
                return {
                    success: true,
                    message: 'No existing Kody rules to check for staleness',
                };
            }

            const currentSourcePaths = new Set(
                ruleFiles.map((meta) => meta.path),
            );

            let removedCount = 0;

            const existingRules = existingEntity?.toJson?.()?.rules || [];

            // An empty discovery (currentSourcePaths empty) while
            // centralized rules exist would delete every synced rule, and a
            // failed read looks exactly like that.
            //
            // Unqualified, though, this guard also made the LAST rule
            // undeletable: removing one of two propagated, removing the
            // survivor did not, because "none left" and "read failed" are the
            // same zero. The read breaks the tie: any file it returned proves
            // it worked and the rules really are gone. A config file counts
            // too, for callers that pass no file count. A Git connection's own
            // config holds no root `kodus-config.yml`, so there only the file
            // count can tell.
            const centralizedRuleCount = existingRules.filter(
                (rule) =>
                    rule.centralizedConfig?.path &&
                    centralizedRuleOwner(rule.centralizedConfig, source) !==
                        'other',
            ).length;
            const treeReadProven =
                (repositoryFileCount ?? 0) > 0 ||
                (configFiles?.length ?? 0) > 0;
            if (
                currentSourcePaths.size === 0 &&
                centralizedRuleCount > 0 &&
                !treeReadProven
            ) {
                this.logger.warn({
                    message:
                        'Skipping stale Kody rule removal: discovery returned zero rule files but centralized rules exist — refusing to wipe (likely a failed read)',
                    context: CentralizedConfigService.name,
                    metadata: {
                        organizationAndTeamData,
                        centralizedRuleCount,
                        repositoryFileCount,
                    },
                });
                return {
                    success: true,
                    message:
                        'Skipped stale Kody rule removal (empty-discovery guard)',
                    removedRuleCount: 0,
                };
            }

            for (const rule of existingRules) {
                const sourcePath = rule.centralizedConfig?.path;

                // Only rules that were actually synced from a centralized file
                // can go stale. A rule without a path was never exported (e.g.
                // a pending/rejected rule, or a manual rule created while the
                // centralized PR is open) — deleting it here would wipe data
                // the centralized config never owned.
                if (!sourcePath) {
                    continue;
                }

                // A deleted rule keeps its centralized path, so it is "absent
                // from the repository" on every later sync too. Deleting it
                // again changed nothing and cost three passes over the whole
                // rules document (read it, re-read it, write it back) per rule,
                // per sync.
                if (rule.status === KodyRulesStatus.DELETED) {
                    continue;
                }

                if (!currentSourcePaths.has(sourcePath)) {
                    // Only this config repository's rules can go stale here;
                    // another team's or connection's are reconciled by its
                    // own sync (#2215).
                    if (!(await ownsRule(rule.centralizedConfig))) {
                        continue;
                    }
                    // Discovery only resolves folders of the syncing team's
                    // repositories: another team reading the same config
                    // repository keeps the rules of the ones it lists.
                    if (!(await discoverableHere(rule.repositoryId))) {
                        continue;
                    }

                    const centralizedStatus = rule.centralizedConfig?.status;
                    // The file for an in-flight mutation lives on the open
                    // PR, not the default branch that sync reads. Deleting
                    // it here is what made rules disappear from the UI when
                    // another rule was added. PENDING_DELETE is the opposite:
                    // after the delete PR merges the file is gone and this
                    // cleanup must still run.
                    if (
                        centralizedStatus ===
                            KodyRuleCentralizedStatus.PENDING_ADD ||
                        centralizedStatus ===
                            KodyRuleCentralizedStatus.PENDING_EDIT
                    ) {
                        continue;
                    }

                    try {
                        await this.deleteRuleInOrganizationByIdKodyRulesUseCase.execute(
                            rule.uuid,
                            actor,
                        );

                        removedCount++;

                        this.logger.log({
                            message:
                                'Marked stale centralized Kody rule as deleted',
                            context: CentralizedConfigService.name,
                            metadata: {
                                organizationAndTeamData,
                                ruleId: rule.uuid,
                                sourcePath,
                                title: rule.title,
                            },
                        });
                    } catch (error) {
                        this.logger.error({
                            message: 'Error marking stale Kody rule as deleted',
                            context: CentralizedConfigService.name,
                            metadata: {
                                organizationAndTeamData,
                                ruleId: rule.uuid,
                                sourcePath,
                            },
                            error,
                        });
                    }
                }
            }

            const message =
                removedCount > 0
                    ? `Removed ${removedCount} stale Kody rules`
                    : 'No stale Kody rules to remove';

            this.logger.log({
                message,
                context: CentralizedConfigService.name,
                metadata: {
                    organizationAndTeamData,
                    removedCount,
                },
            });

            return {
                success: true,
                message,
                removedRuleCount: removedCount,
            };
        } catch (error) {
            this.logger.error({
                message: 'Error removing stale Kody rules',
                context: CentralizedConfigService.name,
                metadata: {
                    organizationAndTeamData,
                    ruleFilesCount: ruleFiles.length,
                },
                error,
            });

            return {
                success: false,
                message: 'Error removing stale Kody rules',
            };
        }
    }

    //#region Helpers
    async scanRepositoryTree<T>(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: string },
        matcher: (
            item: TreeItem,
            resolvedRepoIds: Map<string, string>,
        ) => T | null,
        tree?: ICentralizedRepositoryTree,
    ): Promise<T[]> {
        const { files, resolvedRepoIds } =
            tree ??
            (await this.readRepositoryTree(
                organizationAndTeamData,
                repository,
            ));

        const results: T[] = [];
        for (const item of files) {
            const matched = matcher(item, resolvedRepoIds);
            if (matched) results.push(matched);
        }
        return results;
    }

    async readRepositoryTree(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: string },
    ): Promise<ICentralizedRepositoryTree> {
        const repoTree = await this.codeManagementService.getRepositoryTree({
            organizationAndTeamData,
            repositoryId: repository.id,
        });
        const repositories =
            await this.integrationConfigService.findIntegrationConfigFormatted<
                Repositories[]
            >(IntegrationConfigKey.REPOSITORIES, organizationAndTeamData);

        if (!repositories || !Array.isArray(repositories)) {
            // A missing/failed repositories mapping is a READ FAILURE, not
            // "zero files". Returning [] here made discovery indistinguishable
            // from an empty repo, which then drove removeStale* to wipe every
            // rule and reset the org's global config. Throw so
            // the sync aborts before any deletion runs.
            this.logger.error({
                message:
                    'Could not load repositories integration config during tree scan — aborting discovery to avoid a destructive empty result',
                context: CentralizedConfigService.name,
                metadata: { organizationAndTeamData },
            });
            throw new Error(
                'Centralized config discovery: repositories integration config unavailable',
            );
        }

        const resolvedRepoIds = new Map(
            repositories.flatMap((repo) =>
                [
                    [repo.name?.toLowerCase(), repo.id] as const,
                    [repo.full_name?.toLowerCase(), repo.id] as const,
                ].filter(Boolean),
            ),
        );

        return {
            files: (repoTree ?? []).filter((item) => item.type !== 'directory'),
            resolvedRepoIds,
        };
    }
}
