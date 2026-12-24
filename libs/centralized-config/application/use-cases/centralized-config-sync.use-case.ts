import { createLogger } from '@libs/core/log/logger';
import {
    CENTRALIZED_CONFIG_SERVICE_TOKEN,
    IConfigFileMeta,
    ICentralizedConfigService,
    IKodyRuleFileMeta,
} from '@libs/centralized-config/domain/contracts/CentralizedConfigService.contract';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { Inject, Injectable } from '@nestjs/common';

@Injectable()
export class CentralizedConfigSyncUseCase implements IUseCase {
    private readonly logger = createLogger(CentralizedConfigSyncUseCase.name);

    constructor(
        @Inject(CENTRALIZED_CONFIG_SERVICE_TOKEN)
        private readonly centralizedConfigService: ICentralizedConfigService,
    ) {}

    async execute(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository?: { name: string; id: string };
    }): Promise<{
        success: boolean;
        message: string;
    }> {
        const { organizationAndTeamData } = params;

        try {
            // Validate centralized config is enabled and configured
            const validation =
                await this.centralizedConfigService.validateCentralizedConfig(
                    params,
                );
            if (!validation.success) {
                return validation;
            }

            this.logger.log({
                message: 'Starting centralized config sync',
                context: CentralizedConfigSyncUseCase.name,
                metadata: {
                    organizationAndTeamData,
                },
            });

            const actor = {
                organizationId: organizationAndTeamData.organizationId,
                source: 'sync' as const,
                userEmail: 'kody@kodus.io',
                userId: 'kody',
            };

            // Get the centralized config repository
            const repository =
                await this.centralizedConfigService.getCentralizedConfigRepository(
                    organizationAndTeamData,
                );

            // One read for both discoveries: its file count is what tells the
            // stale rule cleanup that the read worked.
            const tree = await this.centralizedConfigService.readRepositoryTree(
                organizationAndTeamData,
                repository,
            );

            // Discover config files in the repository
            const configFilesMeta =
                await this.centralizedConfigService.discoverConfigFiles({
                    organizationAndTeamData,
                    repository,
                    tree,
                });

            // Discover Kody rule files in the repository
            const ruleFilesMeta =
                await this.centralizedConfigService.discoverKodyRulesFiles({
                    organizationAndTeamData,
                    repository,
                    tree,
                });

            // A Git connection's own centralized config covers only its
            // repositories: its root kodus-config.yml would overwrite the
            // workspace defaults every connection shares.
            const source =
                await this.centralizedConfigService.getCentralizedSource(
                    organizationAndTeamData,
                );
            const appliedConfigFiles = source.connectionScoped
                ? configFilesMeta.filter((meta) => meta.repositoryId)
                : configFilesMeta;
            if (appliedConfigFiles.length < configFilesMeta.length) {
                this.logger.warn({
                    message: 'centralized_root_config_ignored',
                    context: CentralizedConfigSyncUseCase.name,
                    metadata: {
                        organizationAndTeamData,
                        repositoryId: repository?.id,
                    },
                });
            }

            // Its global rule files still sync as rules, but never as a
            // global config scope: that scope rebuilds the workspace's
            // global level and custom messages from the file.
            const mergedScopes = this.mergeConfigScopes(
                appliedConfigFiles,
                ruleFilesMeta,
            );
            const configScopesToSync = source.connectionScoped
                ? mergedScopes.filter((scope) => scope.repositoryId)
                : mergedScopes;

            // Synchronize configs
            const syncResult =
                await this.centralizedConfigService.synchronizeConfigs({
                    organizationAndTeamData,
                    configFiles: configScopesToSync,
                    actor,
                });

            if (!syncResult.success) {
                this.logger.error({
                    message: 'Failed to synchronize configs',
                    context: CentralizedConfigSyncUseCase.name,
                    metadata: {
                        organizationAndTeamData,
                        message: syncResult.message,
                    },
                });

                return {
                    success: false,
                    message: `Failed to synchronize configs: ${syncResult.message}`,
                };
            }

            // Synchronize Kody rules
            const syncRulesResult =
                await this.centralizedConfigService.synchronizeKodyRules({
                    organizationAndTeamData,
                    ruleFiles: ruleFilesMeta,
                    actor,
                    source,
                });

            if (!syncRulesResult.success) {
                // Files the repository got wrong (schema, unreadable) are the
                // org's to fix: a warning carrying each file's reason. A sync
                // that threw is reported under the `general` entry — still an
                // error, like a failure that names no file at all.
                const rejectedFiles =
                    syncRulesResult.failureDetails?.length &&
                    !syncRulesResult.failureDetails.some(
                        (detail) => detail.file === 'general',
                    );
                this.logger[rejectedFiles ? 'warn' : 'error']({
                    message: 'Failed to synchronize Kody rules',
                    context: CentralizedConfigSyncUseCase.name,
                    metadata: {
                        organizationAndTeamData,
                        message: syncRulesResult.message,
                        ...(rejectedFiles && {
                            failureDetails: syncRulesResult.failureDetails,
                        }),
                    },
                });

                return {
                    success: false,
                    message: `Failed to synchronize Kody rules: ${syncRulesResult.message}`,
                };
            }

            // Remove stale Kody rules
            const cleanupRulesResult =
                await this.centralizedConfigService.removeStaleKodyRules({
                    organizationAndTeamData,
                    ruleFiles: ruleFilesMeta,
                    // Same tree read as the rules: proof the repository was
                    // reachable, so an empty rule set means the user deleted
                    // them rather than the read having failed.
                    configFiles: configFilesMeta,
                    repositoryFileCount: tree.files.length,
                    actor,
                    source,
                });

            if (!cleanupRulesResult.success) {
                this.logger.error({
                    message: 'Failed to remove stale Kody rules',
                    context: CentralizedConfigSyncUseCase.name,
                    metadata: {
                        organizationAndTeamData,
                        message: cleanupRulesResult.message,
                    },
                });

                return {
                    success: false,
                    message: `Failed to remove stale Kody rules: ${cleanupRulesResult.message}`,
                };
            }

            // Remove stale configs
            const cleanupResult =
                await this.centralizedConfigService.removeStaleConfigs({
                    organizationAndTeamData,
                    configFiles: configScopesToSync,
                    actor,
                });

            if (!cleanupResult.success) {
                this.logger.error({
                    message: 'Failed to remove stale configs',
                    context: CentralizedConfigSyncUseCase.name,
                    metadata: {
                        organizationAndTeamData,
                        message: cleanupResult.message,
                    },
                });

                return {
                    success: false,
                    message: `Failed to remove stale configs: ${cleanupResult.message}`,
                };
            }

            return {
                success: true,
                message: 'Centralized config sync completed successfully',
            };
        } catch (error) {
            this.logger.error({
                message: 'Error syncing centralized config',
                context: CentralizedConfigSyncUseCase.name,
                metadata: {
                    organizationAndTeamData,
                },
                error,
            });

            return {
                success: false,
                message: 'Error syncing centralized config',
            };
        }
    }

    private mergeConfigScopes(
        configFiles: IConfigFileMeta[],
        ruleFiles: IKodyRuleFileMeta[],
    ): IConfigFileMeta[] {
        const buildScopeKey = (scope: {
            repositoryId?: string;
            directoryPath?: string;
            directoryPaths?: string[];
        }) => {
            const repoKey = scope.repositoryId ?? 'global';
            // Directory-group scopes are identified by their full path set
            // (sorted to be order-invariant) — using `directoryPath` alone
            // collapses every group into the same bucket as the repo-level
            // config because discovery now leaves `directoryPath` empty for
            // groups.
            if (
                scope.directoryPaths &&
                scope.directoryPaths.length > 0
            ) {
                return `${repoKey}::group::${[...scope.directoryPaths].sort().join('|')}`;
            }
            return `${repoKey}::${scope.directoryPath ?? ''}`;
        };

        const mergedByScope = new Map<string, IConfigFileMeta>();

        for (const configFile of configFiles) {
            mergedByScope.set(buildScopeKey(configFile), configFile);
        }

        for (const ruleFile of ruleFiles) {
            const ruleScope: IConfigFileMeta = {
                repositoryId: ruleFile.repositoryId,
                directoryPath: ruleFile.directoryPath,
                directoryPaths: ruleFile.directoryPaths,
                centralizedDirectoryPath: ruleFile.centralizedDirectoryPath,
            };

            const scopeKey = buildScopeKey(ruleScope);
            if (!mergedByScope.has(scopeKey)) {
                mergedByScope.set(scopeKey, ruleScope);
            }
        }

        return Array.from(mergedByScope.values());
    }
}
