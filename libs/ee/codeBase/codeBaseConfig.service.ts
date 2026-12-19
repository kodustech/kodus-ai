import { createLogger } from '@libs/core/log/logger';
import { forwardRef, Inject, Injectable } from '@nestjs/common';

import { LanguageValue } from '@libs/core/domain/enums/language-parameter.enum';

import {
    ICodeBaseConfigService,
    KodusConfigFileReadError,
} from '@libs/code-review/domain/contracts/CodeBaseConfigService.contract';
import { isTransientProviderError } from '@libs/platform/infrastructure/adapters/services/transient-provider-error';
import { GlobalParametersKey } from '@libs/core/domain/enums/global-parameters-key.enum';
import { IntegrationCategory } from '@libs/core/domain/enums/integration-category.enum';
import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import { ParametersKey } from '@libs/core/domain/enums/parameters-key.enum';
import {
    CodeReviewConfig,
    CodeReviewConfigWithoutLLMProvider,
    FileChange,
    KodusConfigFile,
    ReviewModeConfig,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import {
    CodeReviewParameter,
    DirectoryCodeReviewConfig,
    RepositoryCodeReviewConfig,
} from '@libs/core/infrastructure/config/types/general/codeReviewConfig.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { ConfigLevel } from '@libs/core/infrastructure/config/types/general/pullRequestMessages.type';
import * as yaml from 'js-yaml';

import { decrypt } from '@libs/common/utils/crypto';
import { ValidateCodeManagementIntegration } from '@libs/common/utils/decorators/validate-code-management-integration.decorator';
import { deepMerge } from '@libs/common/utils/deep';
import { withDirectoryAgentLists } from '@libs/code-review/domain/custom-agents/directory-cascade';
import {
    resolveReviewSettings,
    resolveRiskActivation,
} from '@libs/code-review/domain/approval/migrate-review-settings';
import {
    riskCriteriaInputSchema,
    riskReviewRoutingSchema,
} from '@libs/core/infrastructure/config/types/general/risk-assessment';
import { unavailableReviewSettings } from '@libs/code-review/domain/approval/unavailable-review-settings';
import {
    buildDefaultGlobalCodeReviewConfig,
    getDefaultKodusConfigFile,
    validateRiskApprovalSettings,
} from '@libs/common/utils/validateCodeReviewConfigFile';
import { CacheService } from '@libs/core/cache/cache.service';
import { PermissionValidationService } from '@libs/ee/shared/services/permissionValidation.service';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import {
    IIntegrationService,
    INTEGRATION_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrations/contracts/integration.service.contracts';
import {
    IKodyRulesService,
    KODY_RULES_SERVICE_TOKEN,
} from '@libs/kodyRules/domain/contracts/kodyRules.service.contract';
import {
    GLOBAL_PARAMETERS_SERVICE_TOKEN,
    IGlobalParametersService,
} from '@libs/organization/domain/global-parameters/contracts/global-parameters.service.contract';
import {
    IOrganizationParametersService,
    ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/organizationParameters/contracts/organizationParameters.service.contract';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { KodyRulesValidationService } from '../kodyRules/service/kody-rules-validation.service';
import { approvalPolicyProviderError } from '@libs/code-review/domain/approval/approval-policy-provider';
import { approvalPoliciesSchema } from '@libs/core/infrastructure/config/types/general/approval-policies';

const IP_E2B_CACHE_KEY = 'global:ip_e2b';
const IP_E2B_CACHE_TTL = 604800000; // 1 week

/** `typeof null` is `object`, and arrays are objects too. */
function implicitRepliesValueType(value: unknown): string {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    return typeof value;
}

@Injectable()
export default class CodeBaseConfigService implements ICodeBaseConfigService {
    private readonly logger = createLogger(CodeBaseConfigService.name);
    private readonly DEFAULT_CONFIG: CodeReviewConfig;

    constructor(
        @Inject(INTEGRATION_SERVICE_TOKEN)
        private readonly integrationService: IIntegrationService,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,
        // Unused since fine-tuning left; kept so the evals that build this
        // service by position keep the same arguments on both sides.
        @Inject(ORGANIZATION_PARAMETERS_SERVICE_TOKEN)
        private readonly organizationParametersService: IOrganizationParametersService,
        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parametersService: IParametersService,
        @Inject(forwardRef(() => KODY_RULES_SERVICE_TOKEN))
        private readonly kodyRulesService: IKodyRulesService,
        @Inject(GLOBAL_PARAMETERS_SERVICE_TOKEN)
        private readonly globalParametersService: IGlobalParametersService,
        private readonly codeManagementService: CodeManagementService,
        private readonly kodyRulesValidationService: KodyRulesValidationService,
        private readonly permissionValidationService: PermissionValidationService,
        private readonly cacheService: CacheService,
    ) {
        this.DEFAULT_CONFIG = this.getDefaultConfigs();
    }

    @ValidateCodeManagementIntegration()
    async getApprovalLabelConfig(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: string },
        files: Pick<FileChange, 'filename'>[],
    ) {
        const parameter = await this.parametersService.findOne({
            configKey: ParametersKey.CODE_REVIEW_CONFIG,
            team: { uuid: organizationAndTeamData.teamId },
            active: true,
        });
        // Resolve the branch lazily inside getKodusConfigFile only for file-backed settings.
        return this.getMergedCodeReviewConfigs(
            organizationAndTeamData,
            repository,
            parameter?.configValue,
            undefined,
            files,
        );
    }

    @ValidateCodeManagementIntegration({ repositoryArgIndex: 1 })
    async getConfig(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: string },
        preliminaryFiles?: Pick<FileChange, 'filename'>[],
    ): Promise<CodeReviewConfig> {
        try {
            const [
                parameters,
                language,
                defaultBranch,
                kodyRulesEntity,
                reviewModeConfig,
            ] = await Promise.all([
                this.parametersService.findOne({
                    configKey: ParametersKey.CODE_REVIEW_CONFIG,
                    team: { uuid: organizationAndTeamData.teamId },
                    active: true,
                }),
                this.parametersService.findByKey(
                    ParametersKey.LANGUAGE_CONFIG,
                    organizationAndTeamData,
                ),
                this.getDefaultBranch(organizationAndTeamData, repository),
                // The review never applies a deleted rule, and deleted rules
                // stay in the document: they are left on the server.
                this.kodyRulesService.findLiveRulesByOrganizationId(
                    organizationAndTeamData.organizationId,
                ),
                this.getReviewModeConfigParameter(organizationAndTeamData),
            ]);

            // Self-heal: a team can reach a review without its
            // `code_review_config` row (created too late in onboarding, or a
            // creation write that failed). Persist the default global config so
            // this review — and every one after it — runs on a real row instead
            // of only the in-memory DEFAULT_CONFIG. Best-effort: if the write
            // fails, getMergedCodeReviewConfigs still falls back to DEFAULT_CONFIG.
            let codeReviewConfigValue = parameters?.configValue;
            if (!parameters) {
                codeReviewConfigValue =
                    await this.ensureDefaultCodeReviewConfig(
                        organizationAndTeamData,
                    );
            }

            const mergedConfigs = await this.getMergedCodeReviewConfigs(
                organizationAndTeamData,
                repository,
                codeReviewConfigValue,
                defaultBranch,
                preliminaryFiles || [],
            );

            const limited =
                await this.permissionValidationService.shouldLimitResources(
                    organizationAndTeamData,
                    CodeBaseConfigService.name,
                );

            // Fail-safe: reconcile the rules' lock state with the current plan
            // before the review uses them, in case the plan-change webhook was
            // missed. Reuses the entity + `limited` already resolved above so
            // it's a no-op (no extra lookup, no write) when already in sync.
            const syncedEntity =
                await this.kodyRulesService.syncRulesWithPlanLimit(
                    organizationAndTeamData,
                    { entity: kodyRulesEntity, limited },
                );
            const effectiveRules =
                (syncedEntity ?? kodyRulesEntity)?.toObject()?.rules || [];

            const { standardRules, memoryRules } =
                this.kodyRulesValidationService.filterKodyRules(
                    effectiveRules,
                    repository.id,
                    mergedConfigs.directoryId,
                    limited,
                    organizationAndTeamData.integrationId,
                ) || { standardRules: [], memoryRules: [] };

            const fullConfig = {
                ...mergedConfigs,
                languageResultPrompt:
                    language?.configValue ??
                    this.DEFAULT_CONFIG.languageResultPrompt,
                baseBranchDefault: defaultBranch,
                kodyRules: standardRules,
                kodyMemoryRules: memoryRules,
                reviewModeConfig,
                // v2-only prompt overrides (categories and severity guidance). Read from repo/global parameters.
                v2PromptOverrides: this.sanitizeV2PromptOverrides(
                    mergedConfigs.v2PromptOverrides,
                ),
            };

            return fullConfig;
        } catch (error) {
            this.logger.error({
                message: 'Error getting code review config parameters',
                context: CodeBaseConfigService.name,
                error,
                metadata: { organizationAndTeamData },
            });
            throw new Error('Error getting code review config parameters', {
                cause: error,
            });
        }
    }

    async getSimpleConfig(
        organizationAndTeamData: OrganizationAndTeamData,
        params: {
            repositoryId?: string;
            directoryId?: string;
            preliminaryFiles?: FileChange[];
        },
    ): Promise<CodeReviewConfigWithoutLLMProvider> {
        try {
            const parameter = await this.parametersService.findOne({
                configKey: ParametersKey.CODE_REVIEW_CONFIG,
                team: { uuid: organizationAndTeamData.teamId },
                active: true,
            });

            if (!parameter?.configValue) {
                return this.mergeReviewSettings();
            }

            const globalDelta = parameter.configValue?.configs;

            const repoConfig = params.repositoryId
                ? parameter.configValue?.repositories?.find(
                      (repo) => repo.id === params.repositoryId,
                  )
                : undefined;

            const repoDelta = repoConfig?.configs;

            const directoryConfig = params.directoryId
                ? repoConfig?.directories?.find(
                      (directory) => directory.id === params.directoryId,
                  )
                : repoConfig
                  ? this.resolveConfigByDirectories(
                        organizationAndTeamData,
                        repoConfig,
                        this.extractUniqueDirectoryPaths(
                            params.preliminaryFiles || [],
                        ),
                    )
                  : undefined;

            const directoryDelta = directoryConfig?.configs;

            const merged = withDirectoryAgentLists(
                this.mergeReviewSettings(
                    globalDelta || {},
                    repoDelta || {},
                    directoryDelta || {},
                ),
                this.mergeReviewSettings(globalDelta || {}, repoDelta || {}),
                directoryDelta,
            );

            let configLevel = ConfigLevel.GLOBAL;
            let directoryId: string | undefined = undefined;
            let directoryPath: string | undefined = undefined;

            if (directoryDelta) {
                configLevel = ConfigLevel.DIRECTORY;
                directoryId = directoryConfig?.id;
                directoryPath = this.getDirectoryPrimaryPath(directoryConfig);
            } else if (repoDelta) {
                configLevel = ConfigLevel.REPOSITORY;
            }

            return {
                ...merged,
                configLevel,
                directoryId,
                directoryPath,
                directoryFolders: this.getDirectoryFolders(directoryConfig),
                v2PromptOverrides: this.sanitizeV2PromptOverrides(
                    merged.v2PromptOverrides,
                ),
            } as CodeReviewConfigWithoutLLMProvider;
        } catch (error) {
            this.logger.error({
                message: 'Error getting simple code review config parameters',
                context: CodeBaseConfigService.name,
                error,
                metadata: { organizationAndTeamData, params },
            });
            throw new Error(
                'Error getting simple code review config parameters',
                { cause: error },
            );
        }
    }

    private sanitizeV2PromptOverrides(
        overrides: CodeReviewConfig['v2PromptOverrides'],
    ): CodeReviewConfig['v2PromptOverrides'] {
        if (!overrides) return undefined;

        const sanitizeString = (value: any): string | undefined => {
            if (typeof value === 'string' && value.trim().length > 0) {
                return value.trim();
            }
            return undefined;
        };

        const categories = overrides.categories?.descriptions
            ? {
                  descriptions: {
                      bug: sanitizeString(
                          overrides.categories.descriptions.bug,
                      ),
                      performance: sanitizeString(
                          overrides.categories.descriptions.performance,
                      ),
                      security: sanitizeString(
                          overrides.categories.descriptions.security,
                      ),
                  },
              }
            : undefined;

        const severity = overrides.severity?.flags
            ? {
                  flags: {
                      critical: sanitizeString(
                          overrides.severity.flags.critical,
                      ),
                      high: sanitizeString(overrides.severity.flags.high),
                      medium: sanitizeString(overrides.severity.flags.medium),
                      low: sanitizeString(overrides.severity.flags.low),
                  },
              }
            : undefined;

        const generation = overrides.generation
            ? {
                  main: sanitizeString(overrides.generation.main),
              }
            : undefined;

        return {
            categories,
            severity,
            generation,
        };
    }

    /**
     * Persist and return the default global `code_review_config` for a team
     * that reached a review without one. Best-effort: a write failure logs and
     * returns the in-memory default so the review still proceeds.
     */
    private async ensureDefaultCodeReviewConfig(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<CodeReviewParameter> {
        const defaultConfig = buildDefaultGlobalCodeReviewConfig();

        try {
            // Insert-if-absent (not deactivate-and-insert): if a concurrent
            // writer already populated the config between our read and here,
            // this is a no-op and returns THEIR config — so a review-time
            // self-heal can never clobber a populated config with the empty
            // default.
            const ensured =
                await this.parametersService.createActiveVersionIfAbsent(
                    ParametersKey.CODE_REVIEW_CONFIG,
                    organizationAndTeamData.teamId,
                    defaultConfig,
                );

            if (ensured?.configValue) {
                this.logger.log({
                    message:
                        'Ensured code_review_config exists at review time for a team without one',
                    context: CodeBaseConfigService.name,
                    metadata: { organizationAndTeamData },
                });
                return ensured.configValue as CodeReviewParameter;
            }
        } catch (error) {
            this.logger.warn({
                message:
                    'Failed to persist default code_review_config at review time; using in-memory default',
                context: CodeBaseConfigService.name,
                error:
                    error instanceof Error ? error : new Error(String(error)),
                metadata: { organizationAndTeamData },
            });
        }

        return defaultConfig;
    }

    /**
     * The settings that decide whether a skip is told on the PR, resolved as
     * the review resolves them (global, repository, kodus-config.yml,
     * directory). Read-only, unlike getConfig: no default config row is
     * written and Kody Rules are not synced. A provider failure on the file
     * or its default branch throws KodusConfigFileReadError.
     */
    async getSkipFeedbackSettings(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: string },
        preliminaryFiles: Pick<FileChange, 'filename'>[],
    ): Promise<
        Pick<CodeReviewConfig, 'showStatusFeedback' | 'automatedReviewActive'>
    > {
        const parameters = await this.parametersService.findOne({
            configKey: ParametersKey.CODE_REVIEW_CONFIG,
            team: { uuid: organizationAndTeamData.teamId },
            active: true,
        });

        // No default branch given: it is looked up, strictly, only when a
        // kodus-config.yml applies.
        const merged = await this.getMergedCodeReviewConfigs(
            organizationAndTeamData,
            repository,
            parameters?.configValue,
            '',
            preliminaryFiles,
            { throwOnReadError: true },
        );

        return {
            showStatusFeedback: merged.showStatusFeedback,
            automatedReviewActive: merged.automatedReviewActive,
        };
    }

    async getMergedCodeReviewConfigs(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: string },
        parameter: CodeReviewParameter,
        defaultBranch: string,
        preliminaryFiles?: Pick<FileChange, 'filename'>[],
        options?: { throwOnReadError?: boolean },
    ): Promise<CodeReviewConfigWithoutLLMProvider> {
        if (!parameter) {
            const config = this.mergeReviewSettings();
            return {
                ...config,
                riskAssessmentMayBeActive: config.riskAssessmentActive === true,
            };
        }

        const globalDelta = parameter?.configs;

        const repoConfig =
            parameter?.repositories?.find(
                (repo) => repo.id === repository.id,
            ) || ({} as RepositoryCodeReviewConfig);

        const repoDelta = repoConfig?.configs;

        const affectedPaths = this.extractUniqueDirectoryPaths(
            preliminaryFiles || [],
        );

        const directoryConfig = this.resolveConfigByDirectories(
            organizationAndTeamData,
            repoConfig,
            affectedPaths,
        );

        const directoryDelta = directoryConfig?.configs;

        // Keys the file loader dropped, kept so the review can name the ones
        // a team writes expecting them to work (customAgents, knowledge).
        const droppedFileKeys = new Set<string>();
        const onDroppedKeys = (keys: string[]) =>
            keys.forEach((key) => droppedFileKeys.add(key));

        const repositoryFileDelta = await this.getKodusConfigFile({
            organizationAndTeamData,
            repository,
            defaultBranch,
            overrideConfig: this.getFileOverridePreference(repoConfig),
            tolerateReviewSettingsErrors: true,
            onDroppedKeys,
            throwOnReadError: options?.throwOnReadError,
        });

        // Without a directory config this read has no directory to resolve and
        // would fetch the root file a second time (and label it DIRECTORY).
        const directoryFileDelta = directoryConfig
            ? await this.getKodusConfigFile({
                  organizationAndTeamData,
                  repository,
                  directoryId: directoryConfig.id,
                  defaultBranch,
                  overrideConfig: this.getFileOverridePreference(
                      repoConfig,
                      directoryConfig,
                  ),
                  onDroppedKeys,
                  tolerateReviewSettingsErrors: true,
                  throwOnReadError: options?.throwOnReadError,
              })
            : undefined;

        // kodus-config.yml never carries customAgents or knowledge (the file
        // loader drops them), so the directory's stored delta is their only
        // directory-level source.
        const merged = withDirectoryAgentLists(
            this.mergeReviewSettings(
                globalDelta || {},
                repoDelta || {},
                repositoryFileDelta || {},
                directoryDelta || {},
                directoryFileDelta || {},
            ),
            this.mergeReviewSettings(
                globalDelta || {},
                repoDelta || {},
                repositoryFileDelta || {},
            ),
            directoryDelta,
        );
        if (merged.reviewSettingsError)
            this.logger.warn({
                message: 'Invalid risk or approval settings',
                context: CodeBaseConfigService.name,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: repository.id,
                    repositoryName: repository.name,
                    defaultBranch,
                    directoryId: directoryConfig?.id,
                },
            });

        let configLevel = ConfigLevel.GLOBAL;
        let directoryId: string | undefined = undefined;
        let directoryPath: string | undefined = undefined;
        if (directoryDelta || directoryFileDelta) {
            configLevel = ConfigLevel.DIRECTORY;
            directoryId = directoryConfig?.id;
            directoryPath = this.getDirectoryPrimaryPath(directoryConfig);
        } else if (repoDelta || repositoryFileDelta) {
            configLevel = ConfigLevel.REPOSITORY;
        }

        return {
            ...merged,
            approvalSettingsMayVaryByDirectory: (
                repoConfig.directories ?? []
            ).some(
                (directory) =>
                    this.getFileOverridePreference(repoConfig, directory) ||
                    [
                        'pullRequestApprovalActive',
                        'approvalPolicies',
                        'approvalLabels',
                        'approvalAuthors',
                        'humanReviewLabelEnabled',
                        'humanReviewLabelName',
                        'approvalSensitivePaths',
                    ].some((key) => directory.configs?.[key] !== undefined),
            ),
            // A later incremental push may no longer touch a risk-enabled
            // directory. Inspect possible scopes before omitting the full diff.
            riskAssessmentMayBeActive:
                !!merged.reviewSettingsError ||
                merged.riskAssessmentActive === true ||
                (repoConfig.directories ?? []).some((directory) => {
                    if (this.getFileOverridePreference(repoConfig, directory))
                        return true;
                    const delta = directory.configs || {};
                    // Only a directory's own fields need validation here;
                    // common policies/agents were already resolved once above.
                    if (
                        (delta.riskCriteria !== undefined &&
                            !riskCriteriaInputSchema.safeParse(
                                delta.riskCriteria,
                            ).success) ||
                        (delta.riskReviewRouting !== undefined &&
                            !riskReviewRoutingSchema.safeParse(
                                delta.riskReviewRouting,
                            ).success)
                    )
                        return true;
                    try {
                        return resolveRiskActivation(
                            this.DEFAULT_CONFIG,
                            globalDelta || {},
                            repoDelta || {},
                            repositoryFileDelta || {},
                            delta,
                        ).active;
                    } catch {
                        return true;
                    }
                }),
            configLevel,
            directoryId,
            directoryPath,
            directoryFolders: this.getDirectoryFolders(directoryConfig),
            ...(droppedFileKeys.size && {
                kodusConfigFileDroppedKeys: [...droppedFileKeys],
            }),
        } as CodeReviewConfigWithoutLLMProvider;
    }

    private getFileOverridePreference(
        repoConfig: RepositoryCodeReviewConfig,
        directoryConfig?: DirectoryCodeReviewConfig,
    ): boolean {
        if (
            directoryConfig &&
            directoryConfig?.configs?.kodusConfigFileOverridesWebPreferences !==
                undefined
        ) {
            return directoryConfig.configs
                .kodusConfigFileOverridesWebPreferences;
        }

        if (
            repoConfig &&
            repoConfig?.configs?.kodusConfigFileOverridesWebPreferences !==
                undefined
        ) {
            return repoConfig.configs.kodusConfigFileOverridesWebPreferences;
        }

        return this.DEFAULT_CONFIG.kodusConfigFileOverridesWebPreferences;
    }

    private mergeReviewSettings(...sources: object[]): CodeReviewConfig {
        try {
            return resolveReviewSettings(this.DEFAULT_CONFIG, ...sources);
        } catch (error) {
            const reason = `Risk or approval settings are invalid: ${error instanceof Error ? error.message : 'Invalid configuration.'}`;
            return resolveReviewSettings(
                this.DEFAULT_CONFIG,
                ...sources.map((source) =>
                    unavailableReviewSettings(source, reason),
                ),
            );
        }
    }

    private getDefaultConfigs(): CodeReviewConfig {
        try {
            const kodusConfigYMLfile = getDefaultKodusConfigFile();

            const DEFAULT_CONFIG = {
                ...kodusConfigYMLfile,
                languageResultPrompt: LanguageValue.ENGLISH,
                kodyRules: [],
            };

            return DEFAULT_CONFIG as CodeReviewConfig;
        } catch (error) {
            this.logger.error({
                message: 'Error getting default config file!',
                context: CodeBaseConfigService.name,
                error,
            });
        }
    }

    @ValidateCodeManagementIntegration()
    async getCodeManagementAuthenticationPlatform(
        organizationAndTeamData: OrganizationAndTeamData,
    ) {
        try {
            const integration = await this.integrationService.findOne({
                organization: { uuid: organizationAndTeamData.organizationId },
                team: { uuid: organizationAndTeamData.teamId },
                integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
                status: true,
            });

            const platform = integration.platform.toLowerCase() as
                'github' | 'gitlab';
            const authDetails = integration?.authIntegration?.authDetails;
            const accessToken = await this.getAccessToken(
                platform,
                authDetails,
                organizationAndTeamData,
            );
            const integrationConfig = await this.getIntegrationConfig(
                integration.uuid,
                organizationAndTeamData.teamId,
            );

            return {
                codeManagementPat:
                    integrationConfig?.configValue || accessToken,
                platform,
            };
        } catch (error) {
            this.logger.error({
                message: 'Error getting code management pat config',
                context: CodeBaseConfigService.name,
                error,
                metadata: { organizationAndTeamData },
            });
            throw new Error('Error getting code management pat config', {
                cause: error,
            });
        }
    }

    @ValidateCodeManagementIntegration()
    async getCodeManagementPatConfigAndRepositories(
        organizationAndTeamData: OrganizationAndTeamData,
    ) {
        const config = await this.getCodeManagementBaseConfig(
            organizationAndTeamData,
        );
        return { ...config, codeManagementPat: config.codeManagementPat };
    }

    @ValidateCodeManagementIntegration()
    async getCodeManagementConfigAndRepositories(
        organizationAndTeamData: OrganizationAndTeamData,
    ) {
        const { platform, repositories } =
            await this.getCodeManagementBaseConfig(organizationAndTeamData);
        return { platform, repositories };
    }

    private async getCodeManagementBaseConfig(
        organizationAndTeamData: OrganizationAndTeamData,
    ) {
        try {
            const integration = await this.integrationService.findOne({
                organization: { uuid: organizationAndTeamData.organizationId },
                team: { uuid: organizationAndTeamData.teamId },
                integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
                status: true,
            });

            const platform = integration.platform.toLowerCase() as
                'github' | 'gitlab';
            const authDetails = integration?.authIntegration?.authDetails;
            const accessToken = await this.getAccessToken(
                platform,
                authDetails,
                organizationAndTeamData,
            );

            const [integrationConfig, integrationConfigRepositories] =
                await Promise.all([
                    this.getIntegrationConfig(
                        integration.uuid,
                        organizationAndTeamData.teamId,
                    ),
                    this.integrationConfigService.findOne({
                        integration: { uuid: integration.uuid },
                        configKey: IntegrationConfigKey.REPOSITORIES,
                        team: { uuid: organizationAndTeamData.teamId },
                    }),
                ]);

            const repositories = await this.processRepositories(
                integrationConfigRepositories?.configValue || [],
                platform,
                integration,
            );

            return {
                codeManagementPat:
                    integrationConfig?.configValue || accessToken,
                platform,
                repositories,
            };
        } catch (error) {
            this.logger.error({
                message:
                    'Error getting code management config with repositories',
                context: CodeBaseConfigService.name,
                error,
                metadata: { organizationAndTeamData },
            });
            throw new Error(
                'Error getting code management config with repositories',
                { cause: error },
            );
        }
    }

    private async getAccessToken(
        platform: 'github' | 'gitlab',
        authDetails: any,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<string> {
        if (platform === 'github') {
            return authDetails.authMode === AuthMode.TOKEN
                ? decrypt(authDetails?.authToken)
                : await this.codeManagementService.getAuthenticationOAuthToken({
                      organizationAndTeamData,
                  });
        }

        if (platform === 'gitlab') {
            return authDetails.authMode === AuthMode.TOKEN
                ? decrypt(authDetails?.accessToken)
                : authDetails.accessToken;
        }

        return '';
    }

    private async getIntegrationConfig(
        integrationUuid: string,
        teamId: string,
    ) {
        return this.integrationConfigService.findOne({
            integration: { uuid: integrationUuid },
            configKey: IntegrationConfigKey.CODE_MANAGEMENT_PAT,
            team: { uuid: teamId },
        });
    }

    private async processRepositories(
        repositories: any[],
        platform: string,
        integration: any,
    ) {
        return Promise.all(
            repositories.map(async (repository) => {
                const repositoryPath =
                    platform === 'gitlab'
                        ? repository.name.replace(/\s+/g, '')
                        : `${(integration?.authIntegration?.authDetails?.org || 'NOT FOUND').replace(/\s+/g, '')}/${repository.name.replace(/\s+/g, '')}`;

                return { ...repository, repositoryPath };
            }),
        );
    }

    async getDefaultBranch(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: string },
    ): Promise<string> {
        const defaultBranch = await this.codeManagementService.getDefaultBranch(
            { organizationAndTeamData, repository },
        );

        return defaultBranch;
    }

    /** `strict` keeps Bitbucket and Forgejo from guessing a branch when the lookup fails. */
    private async getDefaultBranchOrReadError(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: string },
    ): Promise<string> {
        try {
            return await this.codeManagementService.getDefaultBranch({
                organizationAndTeamData,
                repository,
                strict: true,
            });
        } catch (error) {
            if (isTransientProviderError(error)) {
                throw new KodusConfigFileReadError(error);
            }
            throw error;
        }
    }

    async getKodusConfigFile(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        overrideConfig?: boolean;
        directoryPath?: string;
        directoryId?: string;
        defaultBranch?: string;
        removeProperties?: boolean;
        /** Told the top-level keys stripped from the file as unknown. */
        onDroppedKeys?: (keys: string[]) => void;
        /** Pipeline reads isolate policy errors; settings editing stays strict. */
        tolerateReviewSettingsErrors?: boolean;
        /** A non-boolean `conversation.implicitReplies` was dropped. */
        onRejectedImplicitReplies?: () => void;
        throwOnReadError?: boolean;
    }): Promise<KodusConfigFile | undefined> {
        const {
            organizationAndTeamData,
            repository,
            directoryPath,
            directoryId,
            defaultBranch,
            overrideConfig = true,
            removeProperties = true,
        } = params;

        if (!overrideConfig) {
            return;
        }

        const hasIntegration =
            await this.codeManagementService.getTypeIntegration(
                organizationAndTeamData,
                { id: repository.id, name: repository.name },
            );
        if (!hasIntegration) return;

        const defaultBranchName =
            defaultBranch ||
            (params.throwOnReadError
                ? await this.getDefaultBranchOrReadError(
                      organizationAndTeamData,
                      repository,
                  )
                : await this.getDefaultBranch(
                      organizationAndTeamData,
                      repository,
                  ));

        const kodusConfigFileContent = await this.getConfigurationFile(
            organizationAndTeamData,
            repository,
            defaultBranchName,
            directoryPath,
            directoryId,
            params.throwOnReadError,
        );

        if (!kodusConfigFileContent) {
            return;
        }

        const parsedConfig = yaml.load(kodusConfigFileContent);
        let kodusConfigYMLfile =
            parsedConfig && typeof parsedConfig === 'object'
                ? (parsedConfig as KodusConfigFile)
                : ({} as KodusConfigFile);

        // strip properties not in default config
        const droppedKeys: string[] = [];
        for (const key in kodusConfigYMLfile) {
            if (!(key in this.DEFAULT_CONFIG)) {
                droppedKeys.push(key);
                delete kodusConfigYMLfile[key as keyof KodusConfigFile];
            }
        }
        if (droppedKeys.length) params.onDroppedKeys?.(droppedKeys);

        kodusConfigYMLfile = this.withoutInvalidConversation(
            kodusConfigYMLfile,
            (valueType) => {
                // The value comes from repository YAML. Log its type only:
                // the field can hold an arbitrary string or object.
                this.logger.warn({
                    message:
                        'Ignoring an invalid conversation.implicitReplies in kodus-config.yml: the stored setting applies',
                    context: CodeBaseConfigService.name,
                    metadata: {
                        organizationAndTeamData,
                        repository,
                        valueType,
                    },
                });
                params.onRejectedImplicitReplies?.();
            },
        );

        const contractErrors = validateRiskApprovalSettings(kodusConfigYMLfile);
        let settingsError = contractErrors.length
            ? `Invalid code review settings in kodus-config.yml: ${contractErrors.map((error) => error.instancePath).join(', ')}`
            : undefined;
        if (
            !settingsError &&
            kodusConfigYMLfile.approvalPolicies !== undefined
        ) {
            const providerError = approvalPolicyProviderError(
                approvalPoliciesSchema.parse(
                    kodusConfigYMLfile.approvalPolicies,
                ),
                hasIntegration,
            );
            if (providerError) settingsError = providerError;
        }
        if (settingsError) {
            if (!params.tolerateReviewSettingsErrors)
                throw new Error(settingsError);
            kodusConfigYMLfile = unavailableReviewSettings(
                kodusConfigYMLfile,
                settingsError,
            );
        }

        if (removeProperties) {
            delete kodusConfigYMLfile.version;
            delete kodusConfigYMLfile.kodusConfigFileOverridesWebPreferences;
        }

        return kodusConfigYMLfile;
    }

    /**
     * `conversation.implicitReplies` (#2576) is only meaningful as a boolean.
     * Any other value (a quoted "false", YAML 1.2 `no`, `0`, an empty key) is
     * dropped, so a reply reads the file as if the key were missing. `onRejected`
     * tells sync, which would otherwise treat the missing key as a deletion of
     * a boolean already stored for that scope.
     */
    private withoutInvalidConversation(
        file: KodusConfigFile,
        onRejected: (valueType: string) => void,
    ): KodusConfigFile {
        const conversation: unknown = file.conversation;
        if (conversation === undefined) return file;

        const block =
            conversation !== null &&
            typeof conversation === 'object' &&
            !Array.isArray(conversation)
                ? (conversation as Record<string, unknown>)
                : undefined;
        if (
            block &&
            (block.implicitReplies === undefined ||
                typeof block.implicitReplies === 'boolean')
        ) {
            return file;
        }

        onRejected(
            implicitRepliesValueType(
                block ? block.implicitReplies : conversation,
            ),
        );

        const { conversation: _, ...rest } = file;
        if (!block) return rest as KodusConfigFile;
        const { implicitReplies: __, ...validConversation } = block;
        return { ...rest, conversation: validConversation } as KodusConfigFile;
    }

    private async getConfigurationFile(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { id: string; name: string },
        defaultBranchName = 'main',
        directoryPath?: string,
        directoryId?: string,
        throwOnReadError = false,
    ): Promise<string | null> {
        const configFileName = 'kodus-config.yml';
        let fullPath = configFileName;

        // Directory groups override config through the centralized config
        // repo only — there is no managed-repo override file at a group level.
        if (directoryId && !directoryPath) {
            return null;
        }

        if (directoryPath) {
            const normalizedPath = directoryPath.endsWith('/')
                ? directoryPath
                : `${directoryPath}/`;
            fullPath = `${normalizedPath}${configFileName}`;
        }

        let response: any;
        try {
            response =
                await this.codeManagementService.getRepositoryContentFile({
                    organizationAndTeamData,
                    repository: { id: repository.id, name: repository.name },
                    file: { filename: fullPath },
                    pullRequest: {
                        head: { ref: defaultBranchName },
                        base: { ref: defaultBranchName },
                    },
                    throwOnReadError,
                });
        } catch (error) {
            if (throwOnReadError && isTransientProviderError(error)) {
                throw new KodusConfigFileReadError(error);
            }
            throw error;
        }

        if (!response || !response.data || !response.data.content) {
            return null;
        }

        let content = response.data.content;

        if (response.data.encoding === 'base64') {
            content = Buffer.from(content, 'base64').toString('utf-8');
        }

        return content;
    }

    private async getReviewModeConfigParameter(
        _organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<ReviewModeConfig> {
        return ReviewModeConfig.HEAVY_MODE;
    }

    async getE2BIpAddress(): Promise<string | null> {
        try {
            const cachedData = await this.cacheService.getFromCache<{
                ip: string;
                updatedAt: string;
            }>(IP_E2B_CACHE_KEY);

            if (cachedData) {
                const dbUpdatedAt =
                    await this.globalParametersService.findUpdatedAtByKey(
                        GlobalParametersKey.IP_E2B,
                    );

                if (
                    !dbUpdatedAt ||
                    new Date(cachedData.updatedAt) >= new Date(dbUpdatedAt)
                ) {
                    return cachedData.ip;
                }
            }

            const globalParameters =
                await this.globalParametersService.findByKey(
                    GlobalParametersKey.IP_E2B,
                );

            if (globalParameters?.configValue?.ip) {
                const ip = globalParameters.configValue.ip as string;

                await this.cacheService.addToCache(
                    IP_E2B_CACHE_KEY,
                    {
                        ip,
                        updatedAt:
                            globalParameters.updatedAt?.toISOString() ??
                            new Date().toISOString(),
                    },
                    IP_E2B_CACHE_TTL,
                );

                return ip;
            }

            return null;
        } catch (error) {
            this.logger.error({
                message: 'Error getting E2B IP address',
                context: CodeBaseConfigService.name,
                error,
            });

            return null;
        }
    }

    /**
     * Extracts the primary path from a directory config, supporting both
     * the new `folders[]` format and the legacy `path` field.
     */
    private getDirectoryPrimaryPath(
        directoryConfig: DirectoryCodeReviewConfig | undefined,
    ): string | undefined {
        if (!directoryConfig) return undefined;
        return (
            directoryConfig.folders?.[0]?.path ??
            (directoryConfig as any).path ??
            undefined
        );
    }

    /**
     * Extracts folders from a directory config, supporting both
     * the new `folders[]` format and the legacy `path` field.
     */
    private getDirectoryFolders(
        directoryConfig: DirectoryCodeReviewConfig | undefined,
    ): Array<{ id: string; name: string; path: string }> | undefined {
        if (!directoryConfig) return undefined;
        if (directoryConfig.folders?.length > 0) return directoryConfig.folders;
        const legacyPath = (directoryConfig as any).path;
        if (legacyPath) {
            return [
                {
                    id: directoryConfig.id,
                    name: directoryConfig.name,
                    path: legacyPath,
                },
            ];
        }
        return undefined;
    }

    private resolveConfigByDirectories(
        organizationAndTeamData: OrganizationAndTeamData,
        repoConfig: RepositoryCodeReviewConfig,
        affectedPaths: string[] = [],
    ): DirectoryCodeReviewConfig | undefined {
        try {
            if (!repoConfig?.directories) {
                return;
            }

            const normalizePath = (path: string): string => {
                return path.startsWith('/') ? path.substring(1) : path;
            };

            const isPathCoveredByDirectory = (
                normalizedDir: string,
                normalizedFile: string,
            ): boolean => {
                if (normalizedDir === '') {
                    return true;
                }

                return (
                    normalizedFile === normalizedDir ||
                    normalizedFile.startsWith(normalizedDir + '/')
                );
            };

            // Build matchers from each group's folders (with legacy `path` fallback)
            const groupMatchers = repoConfig.directories.flatMap(
                (group: any) => {
                    const folders =
                        group.folders?.length > 0
                            ? group.folders
                            : group.path
                              ? [{ path: group.path }]
                              : [];
                    return folders.map((folder: any) => ({
                        group,
                        normalizedPath: normalizePath(folder.path),
                    }));
                },
            );

            const matchingEntries = groupMatchers.filter(({ normalizedPath }) =>
                affectedPaths.some((filePath: string) => {
                    const normalizedFile = normalizePath(filePath);

                    return isPathCoveredByDirectory(
                        normalizedPath,
                        normalizedFile,
                    );
                }),
            );

            // Deduplicate by group id
            const matchingGroupIds = new Set(
                matchingEntries.map(({ group }) => group.id),
            );
            const matchingGroups = repoConfig.directories.filter((g: any) =>
                matchingGroupIds.has(g.id),
            );

            // If exactly 1 group matches, use its config
            // (files outside any group don't invalidate the match)
            // If 2+ groups match, fall back to repository config
            if (matchingGroups.length === 1) {
                return matchingGroups[0];
            }

            return;
        } catch (error) {
            this.logger.error({
                message: 'Error resolving config by directories',
                context: CodeBaseConfigService.name,
                error,
                metadata: { organizationAndTeamData, affectedPaths },
            });

            return;
        }
    }

    async getDirectoryIdForPath(
        organizationAndTeamData: OrganizationAndTeamData,
        repository: { name: string; id: string },
        affectedPath: string,
    ): Promise<string | undefined> {
        try {
            const parameters = await this.parametersService.findByKey(
                ParametersKey.CODE_REVIEW_CONFIG,
                organizationAndTeamData,
            );

            const repoConfig = parameters?.configValue?.repositories?.find(
                (repo) => repo.id === repository.id,
            );

            if (!repoConfig || !repoConfig.directories) {
                return;
            }

            const normalizePath = (path: string): string => {
                return path.startsWith('/') ? path.substring(1) : path;
            };

            const normalizedAffectedPath = normalizePath(affectedPath);

            // Build a flat list of { groupId, folderPath } from all groups (with legacy `path` fallback)
            const allFolderEntries = repoConfig.directories.flatMap((group) => {
                const folders =
                    group.folders?.length > 0
                        ? group.folders
                        : (group as any).path
                          ? [{ path: (group as any).path }]
                          : [];
                return folders.map((folder) => ({
                    groupId: group.id,
                    folderPath: folder.path,
                }));
            });

            const matchingFolders = allFolderEntries.filter(
                ({ folderPath }) => {
                    const normalizedDirPath = normalizePath(folderPath);

                    if (normalizedDirPath === '') {
                        return true;
                    }

                    return (
                        normalizedAffectedPath === normalizedDirPath ||
                        normalizedAffectedPath.startsWith(
                            normalizedDirPath + '/',
                        )
                    );
                },
            );

            if (matchingFolders.length === 0) {
                return;
            }

            const mostSpecific = matchingFolders.reduce((bestMatch, current) =>
                current.folderPath.length > bestMatch.folderPath.length
                    ? current
                    : bestMatch,
            );

            return mostSpecific.groupId;
        } catch (error) {
            this.logger.error({
                message: 'Error resolving the most specific config for a path',
                context: CodeBaseConfigService.name,
                error,
                metadata: { organizationAndTeamData, affectedPath, repository },
            });

            return;
        }
    }

    private extractUniqueDirectoryPaths(
        files: Pick<FileChange, 'filename'>[] = [],
    ): string[] {
        const paths = new Set<string>();

        (files || []).forEach(({ filename }) => {
            const lastSlashIndex = filename.lastIndexOf('/');

            if (lastSlashIndex > 0) {
                const directoryPath = filename.substring(0, lastSlashIndex);
                paths.add(directoryPath);
            }
        });

        return Array.from(paths);
    }
}
