import { isHumanReviewLabelName } from '@libs/code-review/domain/approval/human-review-label-name';
import { isDeepStrictEqual } from 'node:util';
import { CreateOrUpdateParametersUseCase } from '@libs/organization/application/use-cases/parameters/create-or-update-use-case';
import {
    BadRequestException,
    ConflictException,
    ForbiddenException,
    Inject,
    Injectable,
    Optional,
} from '@nestjs/common';

import { produce } from 'immer';
import { v4 as uuidv4 } from 'uuid';
import { DeepPartial } from 'typeorm';

import { createLogger, extractErrorProps } from '@libs/core/log/logger';
import {
    CentralizedConfigPrService,
    CentralizedPrMetadata,
} from '@libs/centralized-config/infrastructure/adapters/services/centralized-config-pr.service';
import {
    IPromptExternalReferenceManagerService,
    PROMPT_EXTERNAL_REFERENCE_MANAGER_SERVICE_TOKEN,
} from '@libs/ai-engine/domain/prompt/contracts/promptExternalReferenceManager.contract';
import { PromptSourceType } from '@libs/ai-engine/domain/prompt/interfaces/promptExternalReference.interface';
import {
    CODE_REVIEW_CONTEXT_PATTERNS,
    extractDependenciesFromValue,
    pathToKey,
    resolveSourceTypeFromPath,
} from '@libs/ai-engine/infrastructure/adapters/services/context/code-review-context.utils';
import {
    ContextDetectionField,
    ContextReferenceDetectionService,
} from '@libs/ai-engine/infrastructure/adapters/services/context/context-reference-detection.service';
import { deepDifference, deepMerge } from '@libs/common/utils/deep';
import { encryptCliSecret } from '@libs/code-review/domain/custom-agents/cli-secret-cipher';
import {
    CliSecretMissingError,
    effectiveStoredCustomAgents,
    maskCliSecrets,
    sealCustomAgentSecrets,
    storedConfigsAtLevel,
    storedCustomAgentsAtLevel,
} from '@libs/code-review/domain/custom-agents/cli-secrets';
import { withDirectoryAgentLists } from '@libs/code-review/domain/custom-agents/directory-cascade';
import {
    assertCustomAgentsRevisions,
    CUSTOM_AGENTS_FIELDS,
    StaleCustomAgentsError,
} from '@libs/code-review/domain/custom-agents/revision';
import { convertTiptapJSONToText } from '@libs/common/utils/tiptap-json';
import { alignPromptOverridesWithParent } from './align-prompt-overrides';
import { getDefaultKodusConfigFile } from '@libs/common/utils/validateCodeReviewConfigFile';
import { IntegrationConfigKey, ParametersKey } from '@libs/core/domain/enums';
import {
    CodeReviewConfigWithoutLLMProvider,
    CodeReviewVersion,
    CustomAgentConfig,
    customAgentSlugClashMessage,
    knowledgeLinkProblems,
    knowledgeSourceProblems,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';
import {
    CodeReviewParameter,
    DirectoryCodeReviewConfig,
    ICodeRepository,
    RepositoryCodeReviewConfig,
} from '@libs/core/infrastructure/config/types/general/codeReviewConfig.type';
import {
    ActionType,
    ConfigLevel,
} from '@libs/core/infrastructure/config/types/general/codeReviewSettingsLog.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';

/**
 * A partial code-review config, i.e. the delta shape that `deepDifference` and
 * `deepMerge` produce and that the mutation pipeline threads around. Distinct
 * from the request DTO (`CreateOrUpdateCodeReviewParameterDto['configValue']`),
 * which is the full, validated payload.
 */
type ConfigDelta = DeepPartial<CodeReviewConfigWithoutLLMProvider>;
import { AuditLogEvents } from '@libs/ee/codeReviewSettingsLog/events/audit-log.events';
import { RequestUserContext } from '@libs/identity/domain/user/types/request-user-context.type';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import { PermissionValidationService } from '@libs/ee/shared/services/permissionValidation.service';
import { LLM_TASK } from '@libs/llm/byok-config';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import { ParametersEntity } from '@libs/organization/domain/parameters/entities/parameters.entity';
import { CreateOrUpdateCodeReviewParameterDto } from '@libs/organization/dtos/create-or-update-code-review-parameter.dto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { buildKodusConfigCentralizedMutationRequest } from '@libs/centralized-config/utils/kodus-config-centralized-pr.builder';
import { formatRuleToYaml } from '@libs/centralized-config/utils/kody-rules-centralized-pr.builder';
import {
    IKodyRulesService,
    KODY_RULES_SERVICE_TOKEN,
} from '@libs/kodyRules/domain/contracts/kodyRules.service.contract';
import { KodyRulesType } from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import { createKodyLearningSettingsResolver } from '@libs/common/utils/kody-rules/kody-learning-settings';
import { GenerateInitialKodyRulesUseCase } from '@libs/kodyRules/application/use-cases/generate-initial-kody-rules.use-case';
import {
    InvalidGroupPathError,
    validateGroupPaths,
} from '@libs/centralized-config/utils/path-encoder';
import {
    ILicenseService,
    LICENSE_SERVICE_TOKEN,
} from '@libs/ee/license/interfaces/license.interface';
import { isTeamsOrEnterpriseTierAllowed } from '@libs/ee/license/tier/teams-or-enterprise-tier-policy';
import { isCustomAgentsPlanAllowed } from '@libs/code-review/infrastructure/agents/custom-agents/custom-agents-plan';
import {
    HEAVY_MODE_SAVE_PLAN_REQUIRED,
    isHeavyModePlanAllowed,
} from '@libs/ee/heavy-mode/heavy-mode-plan';
import {
    ultraReviewPlanAccess,
    resolveUltraTrio,
    ultraTrioRefusal,
} from '@libs/ee/ultra-review/ultra-review-plan';
import { ultraSaveRefusalMessage } from '@libs/ee/ultra-review/ultra-review-messages';
import { TelemetryService } from '@libs/telemetry/application/services/telemetry.service';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { approvalPolicyProviderError } from '@libs/code-review/domain/approval/approval-policy-provider';
import {
    migratedReviewSettings,
    resolveReviewSettings,
} from '@libs/code-review/domain/approval/migrate-review-settings';
import { routesForLegacyMode } from '@libs/code-review/domain/review-mode';
import { UltraReviewGate } from '@libs/ee/ultra-review/ultra-review-gate';
import {
    approvalPoliciesSchema,
    type NamedApprovalPolicy,
} from '@libs/core/infrastructure/config/types/general/approval-policies';
import { REVIEW_SETTINGS_INHERITABLE_FIELDS } from '@libs/core/infrastructure/config/types/general/risk-assessment';
import { findingDismissalSchema } from '@libs/core/infrastructure/config/types/general/finding-dismissal';
import { findingDismissalProviderError } from '@libs/code-review/domain/dismissal/finding-dismissal-provider';
import {
    hasRetiredSuggestionControl,
    withoutRetiredSuggestionControl,
} from '@libs/common/utils/codeReview/retired-suggestion-control';

const INHERITABLE_REVIEW_FIELDS = new Set<string>(
    REVIEW_SETTINGS_INHERITABLE_FIELDS,
);
const LEGACY_REVIEW_FIELDS: Readonly<Record<string, readonly string[]>> = {
    riskAssessmentActive: ['approvalRiskActive'],
    riskCriteria: ['approvalRiskInstructions'],
    approvalPolicies: ['approvalLabels', 'approvalAuthors'],
};

@Injectable()
export class UpdateOrCreateCodeReviewParameterUseCase {
    private readonly logger = createLogger(
        UpdateOrCreateCodeReviewParameterUseCase.name,
    );

    constructor(
        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parametersService: IParametersService,
        private readonly createOrUpdateParametersUseCase: CreateOrUpdateParametersUseCase,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,
        private readonly eventEmitter: EventEmitter2,
        private readonly authorizationService: AuthorizationService,
        private readonly contextReferenceDetectionService: ContextReferenceDetectionService,
        @Inject(PROMPT_EXTERNAL_REFERENCE_MANAGER_SERVICE_TOKEN)
        private readonly promptReferenceManager: IPromptExternalReferenceManagerService,
        private readonly centralizedConfigPrService: CentralizedConfigPrService,
        @Inject(KODY_RULES_SERVICE_TOKEN)
        private readonly kodyRulesService: IKodyRulesService,
        private readonly permissionValidationService: PermissionValidationService,
        private readonly generateInitialKodyRulesUseCase: GenerateInitialKodyRulesUseCase,
        @Inject(LICENSE_SERVICE_TOKEN)
        private readonly licenseService: ILicenseService,
        private readonly telemetry: TelemetryService,
        private readonly codeManagement: CodeManagementService,
        // Without it no Ultra mode is saved: Ultra is in alpha.
        @Optional() private readonly ultraReviewGate?: UltraReviewGate,
    ) {}

    async execute(
        body: CreateOrUpdateCodeReviewParameterDto & {
            actor?: {
                source?: 'cli' | 'web' | 'sync';
                organizationId?: string;
                userId?: string;
                userEmail?: string;
            };
            skipAuthorization?: boolean;
            requestUser?: RequestUserContext;
        },
    ): Promise<
        | ParametersEntity<ParametersKey.CODE_REVIEW_CONFIG>
        | boolean
        | CentralizedPrMetadata
    > {
        try {
            const { organizationAndTeamData, configValue, repositoryId } = body;
            if (
                configValue.humanReviewLabelName !== undefined &&
                !isHumanReviewLabelName(configValue.humanReviewLabelName)
            ) {
                throw new BadRequestException(
                    'Use a GitHub label of 1–50 characters on one line without leading or trailing spaces.',
                );
            }
            if (
                body.inheritFields !== undefined &&
                (!Array.isArray(body.inheritFields) ||
                    (body.inheritFields.length &&
                        (!repositoryId || repositoryId === 'global')) ||
                    body.inheritFields.length >
                        REVIEW_SETTINGS_INHERITABLE_FIELDS.length ||
                    body.inheritFields.some(
                        (field) => !INHERITABLE_REVIEW_FIELDS.has(field),
                    ))
            )
                throw new BadRequestException(
                    'Invalid scoped review settings to inherit.',
                );
            if (body.inheritFields?.length) {
                const aliases = new Set(
                    body.inheritFields.flatMap(
                        (field) => LEGACY_REVIEW_FIELDS[field] ?? [],
                    ),
                );
                if (
                    Object.entries(configValue).some(
                        ([key, value]) =>
                            value !== undefined && aliases.has(key),
                    )
                )
                    throw new BadRequestException(
                        'Do not combine inheritance with legacy review overrides.',
                    );
            }
            // An empty ID explicitly requests inheritance; pairing it with a
            // legacy model name is still a contradictory write.
            if (
                configValue.byokModelId !== undefined &&
                configValue.byokModel
            ) {
                throw new BadRequestException(
                    'Use byokModelId or byokModel, not both.',
                );
            }
            if (
                (body.directoryId || body.directoryPath) &&
                (configValue.runtimeEnabled !== undefined ||
                    configValue.runtimePolicy !== undefined ||
                    body.inheritFields?.includes('runtimeEnabled') ||
                    body.inheritFields?.includes('runtimePolicy.mode') ||
                    body.inheritFields?.includes('runtimePolicy.riskUnavailable'))
            ) {
                throw new BadRequestException('Runtime is configured at the global or repository scope.');
            }
            // #2952: the list judges a whole PR's threads, so it is set where
            // a PR is: the workspace or a repository.
            if (configValue.findingDismissal !== undefined) {
                if (
                    !findingDismissalSchema.safeParse(
                        configValue.findingDismissal,
                    ).success
                ) {
                    throw new BadRequestException(
                        'The list of who can dismiss findings is invalid.',
                    );
                }
                if (
                    body.directoryId ||
                    (body.directoryPath && body.directoryPath !== '/') ||
                    body.directoryPaths?.length
                ) {
                    throw new BadRequestException(
                        'Who can dismiss findings is set for the workspace or a repository, not a directory.',
                    );
                }
            }
            let directoryPath = body.directoryPath;
            let directoryId = body.directoryId;
            let previousFolders: Array<{ path: string }> | undefined;
            let previousRulesFileNames:
                | {
                      review?: Array<{ fileName: string; content: string }>;
                      memories?: Array<{
                          fileName: string;
                          content: string;
                      }>;
                  }
                | undefined;

            // Resolve directoryPaths: prefer array, fallback to single path
            const resolvedPaths: string[] | undefined =
                body.directoryPaths?.length > 0
                    ? body.directoryPaths
                    : directoryPath &&
                        directoryPath !== '/' &&
                        directoryPath !== ''
                      ? [directoryPath]
                      : undefined;

            if (resolvedPaths) {
                directoryPath = undefined; // handled via resolvedPaths
                try {
                    validateGroupPaths(resolvedPaths);
                } catch (error) {
                    if (error instanceof InvalidGroupPathError) {
                        throw new BadRequestException(error.message);
                    }
                    throw error;
                }
            }

            if (directoryPath === '/' || directoryPath === '') {
                directoryPath = undefined;
            }

            if (!organizationAndTeamData.organizationId) {
                organizationAndTeamData.organizationId =
                    body.actor?.organizationId ??
                    body.requestUser?.organization?.uuid;
            }

            // Linked repositories (cross-repo context) is Teams/Enterprise only.
            // Strip non-empty links on free so other settings can still save,
            // and free orgs never accumulate a paid-only config payload.
            await this.stripLinkedRepositoriesIfPlanNotAllowed(
                organizationAndTeamData,
                configValue,
            );

            // Custom agents and their skills and docs are Teams/Enterprise
            // too, but a plan change must not lose them: on another plan the
            // save leaves both lists out, so the stored ones stay as they are
            // and the other settings still save.
            await this.keepCustomAgentsIfPlanNotAllowed(
                organizationAndTeamData,
                configValue,
            );

            // Heavy mode is Teams/Enterprise only: on another plan a save
            // asking for it is refused, and a kodus-config.yml sync leaves the
            // review mode as it was so the file's other settings still save.
            await this.leaveHeavyOutIfPlanNotAllowed(
                organizationAndTeamData,
                configValue,
                body.actor?.source,
                { repositoryId, directoryId, directoryPaths: resolvedPaths },
                body.inheritFields,
            );

            if (!body.skipAuthorization) {
                await this.authorizationService.ensure({
                    user: body.requestUser,
                    action: Action.Create,
                    resource: ResourceType.CodeReviewSettings,
                    repoIds: [repositoryId],
                });
            }

            let approvalPolicies: NamedApprovalPolicy[] | undefined;
            if (configValue.approvalPolicies !== undefined) {
                const parsed = approvalPoliciesSchema.safeParse(
                    configValue.approvalPolicies,
                );
                if (!parsed.success)
                    throw new BadRequestException(
                        'Approval policies are invalid.',
                    );
                approvalPolicies = parsed.data;
            }

            const codeReviewConfigs = await this.getCodeReviewConfigs(
                organizationAndTeamData,
                body.expectedConfigId,
            );

            const codeRepositories = await this.getFormattedRepositories(
                organizationAndTeamData,
            );

            if (
                approvalPolicies?.some(
                    (policy) =>
                        policy.labels?.length || policy.authorTeams?.length,
                )
            ) {
                // At a repository its id picks the connection that lists
                // it, so a team with GitHub and GitLab connected is not
                // ambiguous there. Only the id is sent: listings match on it
                // alone, and an id two connections list stays ambiguous and
                // is refused rather than resolved to one of them.
                const repository =
                    repositoryId && repositoryId !== 'global'
                        ? { id: repositoryId }
                        : undefined;
                const provider = await this.codeManagement.getTypeIntegration(
                    organizationAndTeamData,
                    repository,
                );
                const error = approvalPolicyProviderError(
                    approvalPolicies,
                    provider,
                );
                if (error) throw new BadRequestException(error);
            }

            if (configValue.findingDismissal?.teams?.length) {
                const provider = await this.codeManagement.getTypeIntegration(
                    organizationAndTeamData,
                    repositoryId && repositoryId !== 'global'
                        ? { id: repositoryId }
                        : undefined,
                );
                const error = findingDismissalProviderError(provider);
                if (error) throw new BadRequestException(error);
            }

            if (Array.isArray(configValue?.customAgents)) {
                const atDirectory =
                    !!repositoryId && (!!directoryId || !!resolvedPaths);
                // At a directory, the repository's agents it adds its own to.
                const inheritedAgents = atDirectory
                    ? effectiveStoredCustomAgents(codeReviewConfigs, {
                          repositoryId,
                      })
                    : [];

                // A directory agent with an inherited id replaces that agent
                // (an override); one with another id runs next to it, so its
                // name must not give the same slug.
                if (atDirectory) {
                    // Stored agents, read whole: they carry their names.
                    const inherited = {
                        customAgents: inheritedAgents as CustomAgentConfig[],
                    };
                    const slugClash = customAgentSlugClashMessage(
                        withDirectoryAgentLists(inherited, inherited, {
                            customAgents: configValue.customAgents,
                        }).customAgents,
                    );
                    if (slugClash) {
                        throw new BadRequestException(slugClash);
                    }
                }

                // A knowledge link must name an agent the saved level runs:
                // one this save configures or, at a directory, one of the
                // repository's agents the directory adds to. A dangling link
                // would never load, and would start loading if an agent with
                // that id were created. The screen saves agents and knowledge
                // together; a payload without agents is not checked.
                if (Array.isArray(configValue?.knowledge)) {
                    const problems = knowledgeLinkProblems(
                        configValue.knowledge,
                        [...inheritedAgents, ...configValue.customAgents],
                    );
                    if (problems.length > 0) {
                        throw new BadRequestException(problems.join('; '));
                    }
                }
            }

            if (Array.isArray(configValue?.knowledge)) {
                const problems = knowledgeSourceProblems(configValue.knowledge);
                if (problems.length > 0) {
                    throw new BadRequestException(problems.join('; '));
                }
            }

            // The custom agents and knowledge are written as whole lists: a
            // save made from a copy someone else replaced since would drop
            // their changes, so it is refused and the screen asks to reload.
            try {
                assertCustomAgentsRevisions(
                    codeReviewConfigs,
                    {
                        repositoryId,
                        directoryId,
                        directoryPaths: resolvedPaths,
                    },
                    configValue as Record<string, unknown>,
                    body.expectedRevisions,
                );
            } catch (error) {
                if (error instanceof StaleCustomAgentsError) {
                    throw new ConflictException(error.message);
                }
                throw error;
            }

            // CLI secrets are write-only: encrypt what was typed and keep
            // what the screen echoed back masked, before anything is stored.
            // Only the level being saved can supply a kept secret, so a
            // secret never moves to another repository or level.
            if (Array.isArray(configValue?.customAgents)) {
                try {
                    configValue.customAgents = sealCustomAgentSecrets(
                        configValue.customAgents,
                        storedCustomAgentsAtLevel(codeReviewConfigs, {
                            repositoryId,
                            directoryId,
                            directoryPaths: resolvedPaths,
                        }),
                        encryptCliSecret,
                    );
                } catch (error) {
                    if (error instanceof CliSecretMissingError) {
                        throw new BadRequestException(error.message);
                    }
                    throw error;
                }
            }

            const filteredRepositoryInfo =
                this.filterRepositoryInfo(codeRepositories);

            if (!codeReviewConfigs || !codeReviewConfigs.configs) {
                const createdGlobalConfig = await this.createNewGlobalConfig(
                    organizationAndTeamData,
                    configValue,
                    filteredRepositoryInfo,
                    body.actor,
                );

                void this.telemetry.codeReviewSettingsUpdated({
                    organizationId: organizationAndTeamData.organizationId,
                    teamId: organizationAndTeamData.teamId,
                    actorUserId: body.actor?.userId ?? body.requestUser?.uuid,
                    configLevel: ConfigLevel.GLOBAL,
                });

                return createdGlobalConfig;
            }

            this.mergeRepositories(codeReviewConfigs, filteredRepositoryInfo);

            if (resolvedPaths) {
                if (!repositoryId) {
                    throw new Error(
                        'Repository ID is required when directory paths are provided',
                    );
                }

                const repoIndex = codeReviewConfigs.repositories.findIndex(
                    (r) => r.id === repositoryId,
                );

                if (repoIndex === -1) {
                    throw new Error('Repository configuration not found');
                }

                const targetRepo = codeReviewConfigs.repositories[repoIndex];
                if (!targetRepo.directories) {
                    targetRepo.directories = [];
                }

                if (directoryId) {
                    // Edit mode: update folders of an existing group
                    const existingGroup = targetRepo.directories.find(
                        (g) => g.id === directoryId,
                    );

                    if (!existingGroup) {
                        throw new Error(
                            'Directory group not found for editing',
                        );
                    }

                    // Ensure no path is already used in a DIFFERENT group
                    const otherUsedPaths = new Set<string>();
                    for (const group of targetRepo.directories) {
                        if (group.id !== directoryId) {
                            for (const f of group.folders || []) {
                                otherUsedPaths.add(f.path);
                            }
                        }
                    }

                    for (const path of resolvedPaths) {
                        if (otherUsedPaths.has(path)) {
                            throw new Error(
                                `Path "${path}" is already covered by another directory group`,
                            );
                        }
                    }

                    // Snapshot the pre-edit folder set so the PR builder can
                    // delete the old encoded folder when the path list changes.
                    previousFolders = (existingGroup.folders || []).map(
                        (f) => ({
                            path: f.path,
                        }),
                    );

                    // Keep existing folder IDs for paths that haven't changed
                    const existingFoldersByPath = new Map(
                        (existingGroup.folders || []).map((f) => [f.path, f]),
                    );

                    existingGroup.folders = resolvedPaths.map((p) => {
                        const existing = existingFoldersByPath.get(p);
                        return (
                            existing ?? {
                                id: uuidv4(),
                                name: p.split('/').pop() || '',
                                path: p,
                            }
                        );
                    });

                    existingGroup.name = existingGroup.folders[0]?.name ?? '';

                    const pathsChanged =
                        previousFolders.length !==
                            existingGroup.folders.length ||
                        previousFolders.some(
                            (prev) =>
                                !existingGroup.folders.some(
                                    (curr) => curr.path === prev.path,
                                ),
                        );

                    if (pathsChanged) {
                        previousRulesFileNames =
                            await this.collectGroupRuleFileNames(
                                organizationAndTeamData.organizationId!,
                                repositoryId,
                                existingGroup.id,
                            );
                    } else {
                        previousFolders = undefined;
                    }
                } else {
                    // Create mode: check for existing group with exact same paths
                    const existingGroup = targetRepo.directories.find(
                        (group) =>
                            group.folders &&
                            group.folders.length === resolvedPaths.length &&
                            resolvedPaths.every((p) =>
                                group.folders.some((f) => f.path === p),
                            ),
                    );

                    if (existingGroup) {
                        directoryId = existingGroup.id;
                    } else {
                        // Find groups that partially overlap with the
                        // requested path set (any shared path).
                        const overlappingGroups = targetRepo.directories.filter(
                            (group) =>
                                (group.folders || []).some((f) =>
                                    resolvedPaths.includes(f.path),
                                ),
                        );

                        const isSyncActor = body.actor?.source === 'sync';

                        if (overlappingGroups.length > 0) {
                            // Repo-first sync: when the centralized repo
                            // declares a different path set for a group, treat
                            // it as authoritative and absorb a single partially
                            // overlapping group (keep its id + rules linked).
                            // Anything beyond one overlap is ambiguous (merging
                            // configs/rules across many groups isn't safe), so
                            // fall back to the original conflict error.
                            if (isSyncActor && overlappingGroups.length === 1) {
                                const absorbed = overlappingGroups[0];
                                const existingFoldersByPath = new Map(
                                    (absorbed.folders || []).map((f) => [
                                        f.path,
                                        f,
                                    ]),
                                );
                                absorbed.folders = resolvedPaths.map((p) => {
                                    const existing =
                                        existingFoldersByPath.get(p);
                                    return (
                                        existing ?? {
                                            id: uuidv4(),
                                            name: p.split('/').pop() || '',
                                            path: p,
                                        }
                                    );
                                });
                                absorbed.name = absorbed.folders[0]?.name ?? '';
                                directoryId = absorbed.id;
                            } else {
                                throw new Error(
                                    `Path "${overlappingGroups[0].folders.find((f) => resolvedPaths.includes(f.path))?.path}" is already covered by another directory group`,
                                );
                            }
                        } else {
                            const firstName =
                                resolvedPaths[0].split('/').pop() || '';

                            const newGroup: DirectoryCodeReviewConfig = {
                                id: uuidv4(),
                                name: firstName,
                                isSelected: true,
                                configs: {},
                                folders: resolvedPaths.map((p) => ({
                                    id: uuidv4(),
                                    name: p.split('/').pop() || '',
                                    path: p,
                                })),
                            };

                            targetRepo.directories.push(newGroup);
                            directoryId = newGroup.id;
                        }
                    }
                }
            } else if (directoryPath) {
                // Legacy single-path support (CLI, sync)
                if (directoryId) {
                    throw new Error(
                        'Directory ID should not be provided when directory path is provided',
                    );
                }

                if (!repositoryId) {
                    throw new Error(
                        'Repository ID is required when directory path is provided',
                    );
                }

                const repoIndex = codeReviewConfigs.repositories.findIndex(
                    (r) => r.id === repositoryId,
                );

                if (repoIndex === -1) {
                    throw new Error('Repository configuration not found');
                }

                const targetRepo = codeReviewConfigs.repositories[repoIndex];
                if (!targetRepo.directories) {
                    targetRepo.directories = [];
                }

                // Find existing group that contains this path
                const existingGroup = targetRepo.directories.find((group) =>
                    group.folders?.some((f) => f.path === directoryPath),
                );

                if (existingGroup) {
                    directoryId = existingGroup.id;
                } else {
                    const segments = directoryPath.split('/');
                    const name = segments[segments.length - 1];

                    const newGroup: DirectoryCodeReviewConfig = {
                        id: uuidv4(),
                        name,
                        isSelected: true,
                        configs: {},
                        folders: [
                            {
                                id: uuidv4(),
                                name,
                                path: directoryPath,
                            },
                        ],
                    };

                    targetRepo.directories.push(newGroup);
                    directoryId = newGroup.id;
                }
            }

            const { result, updatedConfig } = await this.handleConfigUpdate(
                organizationAndTeamData,
                codeReviewConfigs,
                configValue,
                body.actor,
                repositoryId,
                directoryId,
                body.requestUser,
                previousFolders,
                previousRulesFileNames,
                body.inheritFields,
                body.expectedConfigId,
            );

            if (!directoryId) {
                this.applyKodyLearningTransitions({
                    organizationAndTeamData,
                    previousConfig: codeReviewConfigs,
                    updatedConfig,
                    repositoryId,
                    generatorEnabledInPayload:
                        configValue?.kodyRulesGeneratorEnabled === true,
                });
            }

            void this.telemetry.codeReviewSettingsUpdated({
                organizationId: organizationAndTeamData.organizationId,
                teamId: organizationAndTeamData.teamId,
                actorUserId: body.actor?.userId ?? body.requestUser?.uuid,
                configLevel:
                    directoryId && repositoryId
                        ? ConfigLevel.DIRECTORY
                        : repositoryId
                          ? ConfigLevel.REPOSITORY
                          : ConfigLevel.GLOBAL,
                repositoryId,
            });

            return result;
        } catch (error) {
            if (
                error instanceof BadRequestException ||
                error instanceof ConflictException
            ) {
                // A refused save (validation, stale revision): the reason
                // names agents, paths or secret names, never values.
                this.logger.warn({
                    message: `Code review settings save refused (${error.getStatus()}): ${error.message}`,
                    context: UpdateOrCreateCodeReviewParameterUseCase.name,
                    metadata: {
                        organizationId:
                            body.organizationAndTeamData?.organizationId,
                        teamId: body.organizationAndTeamData?.teamId,
                        repositoryId: body.repositoryId,
                        directoryId: body.directoryId,
                        directoryPath: body.directoryPath,
                        status: error.getStatus(),
                        reason: error.message,
                        source: body.actor?.source,
                    },
                });
                throw error;
            }
            if (error instanceof ForbiddenException) {
                throw error;
            }

            this.handleError(error, body);
            throw new Error('Error creating or updating parameters', {
                cause: error,
            });
        }
    }

    private async getCodeReviewConfigs(
        organizationAndTeamData: OrganizationAndTeamData,
        expectedConfigId?: string,
    ): Promise<CodeReviewParameter> {
        const codeReviewConfig = await this.parametersService.findByKey(
            ParametersKey.CODE_REVIEW_CONFIG,
            organizationAndTeamData,
        );

        if (
            expectedConfigId !== undefined &&
            codeReviewConfig?.uuid !== expectedConfigId
        ) {
            throw new ConflictException(
                'Code review settings changed. Reload them and try again.',
            );
        }
        return codeReviewConfig?.configValue;
    }

    private async getFormattedRepositories(
        organizationAndTeamData: OrganizationAndTeamData,
    ) {
        return await this.integrationConfigService.findIntegrationConfigFormatted<
            ICodeRepository[]
        >(IntegrationConfigKey.REPOSITORIES, organizationAndTeamData);
    }

    private filterRepositoryInfo(
        codeRepositories: ICodeRepository[] | null | undefined,
    ) {
        return (codeRepositories ?? []).map((repository) => ({
            id: repository.id,
            name: repository.name,
            isSelected: false,
            directories: repository.directories ?? [],
            configs: {},
        }));
    }

    /**
     * Linked repositories are Teams/Enterprise only. Free (and other
     * non-allowed) plans get non-empty values stripped so a paid-only field
     * cannot be persisted via API/CLI/yml sync.
     */
    private async stripLinkedRepositoriesIfPlanNotAllowed(
        organizationAndTeamData: OrganizationAndTeamData,
        configValue:
            CreateOrUpdateCodeReviewParameterDto['configValue'] | undefined,
    ): Promise<void> {
        if (!configValue) return;
        const links = (configValue as { linkedRepositories?: unknown })
            .linkedRepositories;
        if (!Array.isArray(links) || links.length === 0) {
            return;
        }

        let allowed = false;
        try {
            const license =
                await this.licenseService.validateOrganizationLicense(
                    organizationAndTeamData,
                );
            allowed = isTeamsOrEnterpriseTierAllowed(license);
        } catch (error) {
            this.logger.warn({
                message:
                    'linkedRepositories plan check failed on save — stripping links',
                context: UpdateOrCreateCodeReviewParameterUseCase.name,
                metadata: {
                    organizationId: organizationAndTeamData?.organizationId,
                    error:
                        error instanceof Error ? error.message : String(error),
                },
            });
            allowed = false;
        }

        if (allowed) return;

        (configValue as { linkedRepositories?: unknown }).linkedRepositories =
            [];
        this.logger.log({
            message:
                'Stripped linkedRepositories — plan is not Teams/Enterprise',
            context: UpdateOrCreateCodeReviewParameterUseCase.name,
            metadata: {
                organizationId: organizationAndTeamData?.organizationId,
                attemptedCount: links.length,
            },
        });
    }

    /**
     * The review modes a plan or the org's models lock: Heavy on a plan
     * without it, Ultra without the plan or three of the team's own models
     * set for it. Checked wherever a mode is saved, the review mode and both
     * risk routes. The trio is checked only on a mode the save changes to:
     * a field sent with the Ultra this scope already runs leaves the other
     * settings free to save while a model is unavailable. The plan is checked
     * on every one. A field the save inherits is not checked: nothing is
     * stored for it. A save from the web or the API is refused with the
     * reason (400); a kodus-config.yml sync leaves the locked fields out and
     * saves the rest.
     */
    private async leaveHeavyOutIfPlanNotAllowed(
        organizationAndTeamData: OrganizationAndTeamData,
        configValue:
            CreateOrUpdateCodeReviewParameterDto['configValue'] | undefined,
        source: string | undefined,
        level: {
            repositoryId?: string;
            directoryId?: string;
            directoryPaths?: string[];
        },
        inheritFields: string[] = [],
    ): Promise<void> {
        if (!configValue) return;
        const own = (field: string, mode: string | undefined) =>
            inheritFields.includes(field) ? undefined : mode;
        const sent = [
            own('reviewMode', configValue.reviewMode),
            own(
                'riskReviewRouting.noRisk',
                configValue.riskReviewRouting?.noRisk,
            ),
            own(
                'riskReviewRouting.riskFound',
                configValue.riskReviewRouting?.riskFound,
            ),
        ];
        if (!sent.some((mode) => mode === 'heavy' || mode === 'ultra')) {
            return;
        }
        // The modes this scope runs now: its own, else inherited. Read only
        // for the trio check.
        const stored = sent.includes('ultra')
            ? await this.getCodeReviewConfigs(organizationAndTeamData)
            : undefined;
        const chain = [
            storedConfigsAtLevel(stored, level),
            storedConfigsAtLevel(stored, { repositoryId: level.repositoryId }),
            stored?.configs,
        ];
        const current = (
            read: (configs: any) => string | undefined,
        ): string | undefined =>
            chain.map((configs) => read(configs)).find((mode) => !!mode);
        const modes = (): Array<{
            mode: string | undefined;
            current: string | undefined;
            clear: () => void;
        }> => [
            {
                mode: own('reviewMode', configValue.reviewMode),
                current: current((c) => c?.reviewMode),
                clear: () => delete configValue.reviewMode,
            },
            {
                mode: own(
                    'riskReviewRouting.noRisk',
                    configValue.riskReviewRouting?.noRisk,
                ),
                current: current((c) => c?.riskReviewRouting?.noRisk),
                clear: () => delete configValue.riskReviewRouting!.noRisk,
            },
            {
                mode: own(
                    'riskReviewRouting.riskFound',
                    configValue.riskReviewRouting?.riskFound,
                ),
                current: current((c) => c?.riskReviewRouting?.riskFound),
                clear: () => delete configValue.riskReviewRouting!.riskFound,
            },
        ];
        const asks = (mode: 'heavy' | 'ultra') =>
            modes().some((m) => m.mode === mode);
        const changesTo = (mode: 'ultra') =>
            modes().some((m) => m.mode === mode && m.current !== mode);

        const refusals: Array<{
            mode: 'heavy' | 'ultra';
            reason: string;
            /** Refused only where the save changes the mode to it. */
            changedOnly?: boolean;
        }> = [];
        if (
            asks('heavy') &&
            !(await isHeavyModePlanAllowed(
                this.licenseService,
                organizationAndTeamData,
                UpdateOrCreateCodeReviewParameterUseCase.name,
            ))
        ) {
            refusals.push({
                mode: 'heavy',
                reason: HEAVY_MODE_SAVE_PLAN_REQUIRED,
            });
        }
        if (
            asks('ultra') &&
            (await this.ultraReviewGate?.isEnabledFor(
                organizationAndTeamData.organizationId,
            )) !== true
        ) {
            refusals.push({
                mode: 'ultra',
                reason: ultraSaveRefusalMessage('not_enabled'),
            });
        } else if (asks('ultra')) {
            const planAccess = await ultraReviewPlanAccess(
                this.licenseService,
                organizationAndTeamData,
                UpdateOrCreateCodeReviewParameterUseCase.name,
            );
            if (planAccess !== 'allowed') {
                refusals.push({
                    mode: 'ultra',
                    reason: ultraSaveRefusalMessage(
                        planAccess === 'unknown' ? 'plan_unreadable' : 'plan',
                    ),
                });
            } else if (changesTo('ultra')) {
                const refusal = ultraTrioRefusal(
                    resolveUltraTrio(
                        await this.permissionValidationService.getBYOKConfig(
                            organizationAndTeamData,
                        ),
                        { forSave: true },
                    ),
                );
                if (refusal) {
                    refusals.push({
                        mode: 'ultra',
                        reason: ultraSaveRefusalMessage(refusal),
                        changedOnly: true,
                    });
                }
            }
        }
        if (!refusals.length) return;

        const logMeta = {
            organizationId: organizationAndTeamData.organizationId,
            teamId: organizationAndTeamData.teamId,
            source,
            modes: refusals.map((r) => r.mode),
        };
        if (source !== 'sync') {
            this.logger.log({
                message: `Refused a save asking for a locked review mode (${refusals.map((r) => r.mode).join(', ')})`,
                context: UpdateOrCreateCodeReviewParameterUseCase.name,
                metadata: logMeta,
            });
            // 400, like the other refused saves: the web shows its reason.
            throw new BadRequestException(refusals[0].reason);
        }

        const locked = new Set(refusals.map((r) => r.mode));
        for (const m of modes()) {
            const refusal = refusals.find((r) => r.mode === m.mode);
            if (refusal && !(refusal.changedOnly && m.mode === m.current)) {
                m.clear();
            }
        }
        this.logger.log({
            message: `Left a locked review mode out of the sync (${[...locked].join(', ')})`,
            context: UpdateOrCreateCodeReviewParameterUseCase.name,
            metadata: logMeta,
        });
    }

    private async keepCustomAgentsIfPlanNotAllowed(
        organizationAndTeamData: OrganizationAndTeamData,
        configValue:
            CreateOrUpdateCodeReviewParameterDto['configValue'] | undefined,
    ): Promise<void> {
        if (
            configValue?.customAgents === undefined &&
            configValue?.knowledge === undefined
        ) {
            return;
        }
        if (
            await isCustomAgentsPlanAllowed(
                this.licenseService,
                organizationAndTeamData,
                UpdateOrCreateCodeReviewParameterUseCase.name,
            )
        ) {
            return;
        }

        delete configValue.customAgents;
        delete configValue.knowledge;
        this.logger.log({
            message:
                'Left customAgents and knowledge out of the save — plan is not Teams/Enterprise',
            context: UpdateOrCreateCodeReviewParameterUseCase.name,
            metadata: {
                organizationId: organizationAndTeamData?.organizationId,
            },
        });
    }

    private async createNewGlobalConfig(
        organizationAndTeamData: OrganizationAndTeamData,
        configValue: CreateOrUpdateCodeReviewParameterDto['configValue'],
        filteredRepositoryInfo: RepositoryCodeReviewConfig[],
        actor?: {
            source?: 'cli' | 'web' | 'sync';
            organizationId?: string;
            userId?: string;
            userEmail?: string;
        },
    ) {
        const defaultConfig: ConfigDelta = getDefaultKodusConfigFile();

        const { config: sanitizedConfigValue, alignedPaths } =
            alignPromptOverridesWithParent(
                // The DTO still accepts the retired suggestionControl keys;
                // past the strip the value is a plain config delta.
                this.stripUnstoredKeysFromConfig(configValue) as ConfigDelta,
                defaultConfig,
            );
        this.logAlignedPromptOverrides(
            alignedPaths,
            organizationAndTeamData,
            'global',
        );

        const updatedConfigValue = this.stripUnstoredKeysFromConfig(
            deepDifference(defaultConfig, sanitizedConfigValue),
        );
        this.preserveCanonicalReviewChoices(
            updatedConfigValue,
            sanitizedConfigValue,
        );

        const centralizedPr = await this.createCentralizedMutationIfEnabled({
            organizationAndTeamData,
            actor,
            level: ConfigLevel.GLOBAL,
            oldDelta: {},
            newDelta: updatedConfigValue,
        });

        await this.processExternalReferencesInline(
            updatedConfigValue,
            organizationAndTeamData,
            'global',
            undefined,
            'global',
        );

        const updatedConfig = {
            id: 'global',
            name: 'Global',
            isSelected: true,
            configs: updatedConfigValue,
            repositories: filteredRepositoryInfo,
        } as CodeReviewParameter;

        const persisted = await this.createOrUpdateParametersUseCase.execute(
            ParametersKey.CODE_REVIEW_CONFIG,
            updatedConfig,
            organizationAndTeamData,
        );

        // Surface the PR metadata when one was opened so the UI can link to it.
        return centralizedPr ?? persisted;
    }

    private mergeRepositories(
        codeReviewConfigs: CodeReviewParameter,
        filteredRepositoryInfo: RepositoryCodeReviewConfig[],
    ) {
        const existingRepoIds = new Set(
            (codeReviewConfigs.repositories || []).map((repo) => repo.id),
        );

        const updatedRepositories = [
            ...(codeReviewConfigs.repositories || []),
            ...filteredRepositoryInfo.filter(
                (repo) => !existingRepoIds.has(repo.id),
            ),
        ];

        codeReviewConfigs.repositories = updatedRepositories;
    }

    // Canonical choices retain precedence over legacy aliases even when they
    // equal the raw parent. Only explicit inheritance removes ownership.
    private preserveCanonicalReviewChoices(
        delta: ConfigDelta,
        owned: Pick<
            ConfigDelta,
            | 'riskAssessmentActive'
            | 'approvalPolicies'
            | 'riskCriteria'
            | 'riskReviewRouting'
            | 'reviewMode'
            | 'runtimeEnabled'
            | 'runtimePolicy'
        >,
    ) {
        for (const key of [
            'riskAssessmentActive',
            'approvalPolicies',
            'riskCriteria',
            'riskReviewRouting',
            'reviewMode',
            'runtimeEnabled',
            'runtimePolicy',
        ] as const) {
            if (owned[key] !== undefined)
                Object.assign(delta, { [key]: owned[key] });
        }
    }

    private withoutInheritedReviewOverrides(
        config: object,
        fields: string[],
    ): ConfigDelta {
        const next = { ...config };
        for (const field of fields) {
            const [key, leaf] = field.split('.');
            if (leaf) {
                next[key] = { ...next[key] };
                delete next[key][leaf];
                // An empty canonical routing object inherits both routes without
                // reactivating the legacy reviewMode-to-route mapping.
                if (
                    !Object.keys(next[key]).length &&
                    key !== 'riskReviewRouting'
                )
                    delete next[key];
            } else delete next[key];
            for (const alias of LEGACY_REVIEW_FIELDS[field] ?? [])
                delete next[alias];
        }
        return next;
    }

    /** A prompt sent back unchanged is not stored as the team's own text; record when that happens. */
    private logAlignedPromptOverrides(
        alignedPaths: string[],
        organizationAndTeamData: OrganizationAndTeamData,
        level: 'global' | 'repository' | 'directory',
        repositoryId?: string,
    ) {
        if (!alignedPaths.length) return;
        this.logger.log({
            message: `Not storing ${alignedPaths.length} prompt override(s) identical to the inherited text`,
            context: UpdateOrCreateCodeReviewParameterUseCase.name,
            metadata: {
                organizationAndTeamData,
                level,
                repositoryId,
                alignedPaths,
            },
        });
    }

    private async handleConfigUpdate(
        organizationAndTeamData: OrganizationAndTeamData,
        codeReviewConfigs: CodeReviewParameter,
        newConfigValue: CreateOrUpdateCodeReviewParameterDto['configValue'],
        actor?: {
            source?: 'cli' | 'web' | 'sync';
            organizationId?: string;
            userId?: string;
            userEmail?: string;
        },
        repositoryId?: string,
        directoryId?: string,
        requestUser?: RequestUserContext,
        previousFolders?: Array<{ path: string }>,
        previousRulesFileNames?: {
            review?: Array<{ fileName: string; content: string }>;
            memories?: Array<{ fileName: string; content: string }>;
        },
        inheritFields: string[] = [],
        expectedConfigId?: string,
    ) {
        const resolver = new ConfigResolver(codeReviewConfigs);

        const parentConfig = this.stripUnstoredKeysFromConfig(
            await resolver.getResolvedParentConfig(repositoryId, directoryId),
        );

        const { config: sanitizedIncomingConfig, alignedPaths } =
            alignPromptOverridesWithParent(
                this.stripUnstoredKeysFromConfig(newConfigValue),
                parentConfig,
            );
        this.logAlignedPromptOverrides(
            alignedPaths,
            organizationAndTeamData,
            directoryId ? 'directory' : repositoryId ? 'repository' : 'global',
            repositoryId,
        );

        let oldConfig: ConfigDelta;
        let level: ConfigLevel;
        let repository: RepositoryCodeReviewConfig | undefined;
        let directory: DirectoryCodeReviewConfig | undefined;
        let isCreation = false;

        if (directoryId && repositoryId) {
            level = ConfigLevel.DIRECTORY;
            repository = resolver.findRepository(repositoryId);
            directory = resolver.findDirectory(repository, directoryId);
            oldConfig = this.stripUnstoredKeysFromConfig(
                directory.configs ?? {},
            );
            isCreation = !directory.isSelected;
        } else if (repositoryId) {
            level = ConfigLevel.REPOSITORY;
            repository = resolver.findRepository(repositoryId);
            oldConfig = this.stripUnstoredKeysFromConfig(
                repository.configs ?? {},
            );
            isCreation = !repository.isSelected;
        } else {
            level = ConfigLevel.GLOBAL;
            oldConfig = this.stripUnstoredKeysFromConfig(
                codeReviewConfigs.configs ?? {},
            );
        }

        const storedLevelConfig =
            level === ConfigLevel.DIRECTORY
                ? directory?.configs
                : level === ConfigLevel.REPOSITORY
                  ? repository?.configs
                  : codeReviewConfigs.configs;
        if (hasRetiredSuggestionControl(storedLevelConfig)) {
            this.logger.debug({
                message: 'Dropping retired suggestionControl keys on save',
                context: UpdateOrCreateCodeReviewParameterUseCase.name,
                metadata: {
                    organizationId: organizationAndTeamData?.organizationId,
                    teamId: organizationAndTeamData?.teamId,
                    level,
                    repositoryId,
                    directoryId,
                },
            });
        }

        // During sync the centralized config file is the source of truth, so
        // we ignore the previous database state and rebuild the resolved config
        // from the file content plus the parent defaults. This ensures that
        // properties removed from the file are also removed from the database.
        // Custom agents and knowledge are the exception: the file never carries
        // them, so the stored ones are kept.
        // Split the legacy default/mode mapping before editing either route.
        // Restoring or editing one route must leave the other route unchanged.
        const ownsLegacyMode =
            oldConfig.reviewMode !== undefined &&
            oldConfig.riskReviewRouting === undefined;
        const editsRouting =
            sanitizedIncomingConfig.riskReviewRouting !== undefined ||
            inheritFields.some((field) =>
                field.startsWith('riskReviewRouting.'),
            );
        const ancestorRouting =
            !ownsLegacyMode || !editsRouting || level === ConfigLevel.GLOBAL
                ? undefined
                : deepMerge(
                      codeReviewConfigs.configs ?? {},
                      ...(level === ConfigLevel.DIRECTORY
                          ? [repository!.configs ?? {}]
                          : []),
                  ).riskReviewRouting;
        // Each route is seeded with what the legacy mode ran on it, unless
        // an ancestor sets that route: the scope inherits that one.
        const legacyRoutes = routesForLegacyMode(oldConfig.reviewMode);
        const seededRouting =
            ownsLegacyMode && editsRouting
                ? {
                      ...(ancestorRouting?.noRisk === undefined && {
                          noRisk: legacyRoutes.noRisk,
                      }),
                      ...(ancestorRouting?.riskFound === undefined && {
                          riskFound: legacyRoutes.riskFound,
                      }),
                  }
                : undefined;
        const oldReviewConfig =
            seededRouting && Object.keys(seededRouting).length
                ? { ...oldConfig, riskReviewRouting: seededRouting }
                : oldConfig;
        const mergeOldConfig = this.withoutInheritedReviewOverrides(
            oldReviewConfig,
            inheritFields,
        );
        const mergeIncomingConfig = this.withoutInheritedReviewOverrides(
            sanitizedIncomingConfig,
            inheritFields,
        );
        const newResolvedConfig = this.stripUnstoredKeysFromConfig(
            actor?.source === 'sync'
                ? deepMerge(
                      parentConfig,
                      this.withStoredAppOnlyFields(
                          mergeIncomingConfig,
                          oldConfig,
                      ),
                  )
                : deepMerge(parentConfig, mergeOldConfig, mergeIncomingConfig),
        );

        const newDelta = this.stripUnstoredKeysFromConfig(
            deepDifference(parentConfig, newResolvedConfig),
        );
        this.preserveCanonicalReviewChoices(
            newDelta,
            actor?.source === 'sync'
                ? mergeIncomingConfig
                : deepMerge(mergeOldConfig, mergeIncomingConfig),
        );

        // An empty byok model override means "inherit" — it must never be stored
        // as a scope-level key. deepDifference keeps it (parent has no key, so
        // "" !== undefined), which would persist a phantom override: the value
        // correctly inherits, but the settings badge reads the leftover repo/dir
        // key as "Overridden". Drop the empty leaves so clearing truly inherits.
        for (const key of ['byokModelId', 'byokModel'] as const) {
            if ((newDelta as Record<string, unknown>)[key] === '') {
                delete (newDelta as Record<string, unknown>)[key];
            }
        }
        if (sanitizedIncomingConfig.byokModelId !== undefined)
            delete newDelta.byokModel;

        // Changing approval never changes the independent engine seen by the user.
        // Keep even an explicit false: diffing against an old default could otherwise erase it.
        if (
            actor?.source !== 'sync' &&
            !inheritFields.includes('riskAssessmentActive') &&
            sanitizedIncomingConfig.pullRequestApprovalActive !== undefined &&
            sanitizedIncomingConfig.riskAssessmentActive === undefined
        ) {
            newDelta.riskAssessmentActive = resolveReviewSettings(
                getDefaultKodusConfigFile(),
                codeReviewConfigs.configs ?? {},
                repository?.configs ?? {},
                directory?.configs ?? {},
            ).riskAssessmentActive;
        }

        const pathsChanged = !!previousFolders && previousFolders.length > 0;
        // A parent edit must not invalidate legacy restrictions in its children.
        const defaults = getDefaultKodusConfigFile();
        const globalDelta =
            level === ConfigLevel.GLOBAL
                ? newDelta
                : (codeReviewConfigs.configs ?? {});
        try {
            resolveReviewSettings(
                defaults,
                globalDelta,
                ...(level !== ConfigLevel.GLOBAL
                    ? [
                          level === ConfigLevel.REPOSITORY
                              ? newDelta
                              : (repository!.configs ?? {}),
                      ]
                    : []),
                ...(level === ConfigLevel.DIRECTORY ? [newDelta] : []),
            );
            const approvalChanged = [
                'approvalPolicies',
                'approvalLabels',
                'approvalAuthors',
            ].some((key) => !isDeepStrictEqual(oldConfig[key], newDelta[key]));
            const repositoriesToValidate = !approvalChanged
                ? []
                : level === ConfigLevel.GLOBAL
                  ? (codeReviewConfigs.repositories ?? [])
                  : [repository!];
            for (const childRepo of repositoriesToValidate) {
                const repoDelta =
                    level === ConfigLevel.REPOSITORY
                        ? newDelta
                        : (childRepo.configs ?? {});
                resolveReviewSettings(defaults, globalDelta, repoDelta);
                for (const childDir of level === ConfigLevel.DIRECTORY
                    ? directory
                        ? [directory]
                        : []
                    : (childRepo.directories ?? [])) {
                    resolveReviewSettings(
                        defaults,
                        globalDelta,
                        repoDelta,
                        level === ConfigLevel.DIRECTORY
                            ? newDelta
                            : (childDir.configs ?? {}),
                    );
                }
            }
        } catch (error) {
            throw new BadRequestException(error.message);
        }
        const isSelectionOnlyPayload =
            inheritFields.length === 0 &&
            this.isSelectionOnlyConfigPayload(sanitizedIncomingConfig) &&
            level !== ConfigLevel.GLOBAL &&
            !pathsChanged;

        const createCentralizedMutation = () =>
            isSelectionOnlyPayload
                ? null
                : this.createCentralizedMutationIfEnabled({
                      organizationAndTeamData,
                      actor,
                      level,
                      repository,
                      directory,
                      oldDelta: oldConfig,
                      newDelta,
                      previousFolders,
                      previousRulesFileNames,
                  });
        let centralizedPr =
            expectedConfigId === undefined
                ? await createCentralizedMutation()
                : null;

        // Every UI-triggered change (structural or config) lands in the DB
        // immediately and the centralized PR is best-effort. If the user
        // closes the PR without merging, the next sync brings the repo
        // state back over the DB (repo wins via sync). This keeps the UI
        // responsive while preserving "centralized repo as source of truth"
        // on the next reconciliation.
        // (`centralizedPr` is still surfaced at the end so the UI can link
        // to the PR.)

        await this.processExternalReferencesInline(
            newDelta,
            organizationAndTeamData,
            repositoryId,
            directoryId,
            repository?.name ?? repositoryId ?? 'global',
        );

        const updater = resolver.createUpdater(
            newDelta,
            repositoryId,
            directoryId,
        );

        const updatedCodeReviewConfigValue = produce(
            codeReviewConfigs,
            updater,
        );

        const precondition: [expectedConfigId?: string] =
            expectedConfigId === undefined ? [] : [expectedConfigId];
        await this.createOrUpdateParametersUseCase.execute(
            ParametersKey.CODE_REVIEW_CONFIG,
            updatedCodeReviewConfigValue,
            organizationAndTeamData,
            ...precondition,
        );
        if (expectedConfigId !== undefined) {
            try {
                centralizedPr = await createCentralizedMutation();
            } catch (error) {
                const { code, status, statusCode } =
                    error instanceof Error ? extractErrorProps(error) : {};
                this.logger.warn({
                    message:
                        'Saved code review settings, but could not create the centralized config pull request',
                    context: UpdateOrCreateCodeReviewParameterUseCase.name,
                    error:
                        error instanceof Error
                            ? new Error(error.message)
                            : undefined,
                    metadata: {
                        organizationAndTeamData,
                        repositoryId,
                        directoryId,
                        providerErrorCode:
                            typeof code === 'string' ? code : undefined,
                        providerStatus:
                            typeof status === 'number'
                                ? status
                                : typeof statusCode === 'number'
                                  ? statusCode
                                  : undefined,
                    },
                });
            }
        }

        await this.logConfigUpdate({
            actor,
            organizationAndTeamData,
            oldConfig,
            newConfig: newDelta,
            parentConfig,
            level,
            repository,
            directory,
            isCreation,
            requestUser,
        });

        return {
            result: centralizedPr ?? true,
            updatedConfig: updatedCodeReviewConfigValue,
        };
    }

    /**
     * Learning settings resolve default → global → repository, so one save can
     * change the effective value of many repositories (a global save) or of
     * one that only inherited it (a repository save). Each repository whose
     * coding-agent instructions setting changes is logged; the setting imports
     * no rules, so there is nothing to clean up. Turning the generator on in a repository save seeds that
     * repository right away. After a global save, the weekly cron backfills.
     */
    private applyKodyLearningTransitions(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        previousConfig: CodeReviewParameter;
        updatedConfig: CodeReviewParameter;
        repositoryId?: string;
        generatorEnabledInPayload: boolean;
    }) {
        const {
            organizationAndTeamData,
            previousConfig,
            updatedConfig,
            repositoryId,
        } = params;
        const level = repositoryId
            ? ConfigLevel.REPOSITORY
            : ConfigLevel.GLOBAL;
        const repositoryIds = repositoryId
            ? [repositoryId]
            : (updatedConfig?.repositories ?? []).map((repo) =>
                  String(repo.id),
              );

        const resolveBefore =
            createKodyLearningSettingsResolver(previousConfig);
        const resolveAfter = createKodyLearningSettingsResolver(updatedConfig);

        for (const id of repositoryIds) {
            const before = resolveBefore(id);
            const after = resolveAfter(id);

            if (
                before.repoInstructionsEnabled !== after.repoInstructionsEnabled
            ) {
                this.logger.log({
                    message: `Coding-agent instructions in review turned ${after.repoInstructionsEnabled ? 'on' : 'off'} for repository`,
                    context: UpdateOrCreateCodeReviewParameterUseCase.name,
                    metadata: {
                        organizationAndTeamData,
                        repositoryId: id,
                        level,
                    },
                });
            }

            if (
                before.kodyRulesGeneratorEnabled !==
                after.kodyRulesGeneratorEnabled
            ) {
                this.logger.log({
                    message: `Kody Rules generator turned ${after.kodyRulesGeneratorEnabled ? 'on' : 'off'} for repository`,
                    context: UpdateOrCreateCodeReviewParameterUseCase.name,
                    metadata: {
                        organizationAndTeamData,
                        repositoryId: id,
                        level,
                        seedsNow:
                            level === ConfigLevel.REPOSITORY &&
                            after.kodyRulesGeneratorEnabled &&
                            params.generatorEnabledInPayload,
                    },
                });
            }

            // Seeding is idempotent (it skips when past-review rules already
            // exist), so re-saving an already-enabled repo is a no-op. Fired
            // detached so it never blocks the settings save (issue #1506).
            if (
                level === ConfigLevel.REPOSITORY &&
                after.kodyRulesGeneratorEnabled &&
                params.generatorEnabledInPayload
            ) {
                this.seedInitialKodyRules(organizationAndTeamData, id);
            }
        }
    }

    private seedInitialKodyRules(
        organizationAndTeamData: OrganizationAndTeamData,
        repositoryId: string,
    ) {
        void this.generateInitialKodyRulesUseCase
            .execute({ organizationAndTeamData, repositoryId })
            .catch((error) => {
                this.logger.error({
                    message: 'Failed to start initial Kody Rules generation',
                    context: UpdateOrCreateCodeReviewParameterUseCase.name,
                    error:
                        error instanceof Error
                            ? error
                            : new Error(String(error)),
                    metadata: { organizationAndTeamData, repositoryId },
                });
            });
    }

    private async createCentralizedMutationIfEnabled(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        actor?: {
            source?: 'cli' | 'web' | 'sync';
            organizationId?: string;
            userId?: string;
            userEmail?: string;
        };
        level: ConfigLevel;
        oldDelta?: ConfigDelta;
        newDelta: ConfigDelta;
        repository?: RepositoryCodeReviewConfig;
        directory?: DirectoryCodeReviewConfig;
        previousFolders?: Array<{ path: string }>;
        previousRulesFileNames?: {
            review?: Array<{ fileName: string; content: string }>;
            memories?: Array<{ fileName: string; content: string }>;
        };
    }): Promise<CentralizedPrMetadata | null> {
        if (params.actor?.source === 'sync') {
            return null;
        }

        // Check if centralized config is actually enabled before proceeding.
        const centralizedRepository =
            await this.centralizedConfigPrService?.getCentralizedRepositoryIfEnabled(
                params.organizationAndTeamData,
            );

        if (!centralizedRepository) {
            return null;
        }

        const existingScopedConfigFileContent =
            await this.centralizedConfigPrService?.getScopedKodusConfigFileContent(
                {
                    organizationAndTeamData: params.organizationAndTeamData,
                    repositoryId:
                        params.level === ConfigLevel.GLOBAL
                            ? undefined
                            : params.repository?.id,
                    directoryPath:
                        params.level === ConfigLevel.DIRECTORY
                            ? params.directory?.folders?.[0]?.path
                            : undefined,
                },
            );

        const existingScopedConfigWithoutCustomMessages =
            this.stripUnstoredKeysFromConfig(
                (existingScopedConfigFileContent ||
                    {}) as CreateOrUpdateCodeReviewParameterDto['configValue'],
            );

        const oldDeltaWithoutCustomMessages = this.stripUnstoredKeysFromConfig(
            params.oldDelta || {},
        );

        const configBaseWithRemovals = this.applyDeltaKeyRemovals({
            existingScopedConfig:
                (existingScopedConfigWithoutCustomMessages as Record<
                    string,
                    any
                >) || {},
            oldDelta:
                (oldDeltaWithoutCustomMessages as Record<string, any>) || {},
            nextDelta: (params.newDelta as Record<string, any>) || {},
        });

        const mergedConfigFileContent = this.withoutAppOnlyFields(
            this.stripUnstoredKeysFromConfig(
                deepMerge(configBaseWithRemovals || {}, params.newDelta || {}),
            ),
        );

        const configFileContent: Record<string, any> = {
            ...((mergedConfigFileContent as Record<string, any>) || {}),
        };

        const existingCustomMessages =
            existingScopedConfigFileContent?.customMessages;

        if (
            existingCustomMessages &&
            typeof existingCustomMessages === 'object' &&
            !Array.isArray(existingCustomMessages) &&
            Object.keys(existingCustomMessages).length > 0
        ) {
            configFileContent.customMessages = existingCustomMessages;
        }

        const folderRenamePending =
            params.previousFolders && params.previousFolders.length > 0;

        if (
            !folderRenamePending &&
            // Retired keys alone are no reason to open a PR: they drop out
            // with the next real change.
            this.hasNoScopedConfigChanges(
                withoutRetiredSuggestionControl(
                    existingScopedConfigFileContent,
                ),
                configFileContent,
                params.level === ConfigLevel.GLOBAL,
            )
        ) {
            return {
                mode: 'centralized-pr',
                pending: true,
                message:
                    'No centralized changes detected for this scope. The file already contains this configuration.',
            };
        }

        const repositoryLabel = params.repository?.name || 'global';
        const directoryLabel = params.directory?.folders?.[0]?.path || 'root';

        const isDirectoryGroup =
            params.level === ConfigLevel.DIRECTORY &&
            !!params.directory?.folders &&
            params.directory.folders.length > 0;

        const pr =
            await this.centralizedConfigPrService?.createMutationPullRequestIfEnabled(
                buildKodusConfigCentralizedMutationRequest({
                    centralizedConfigPrService: this.centralizedConfigPrService,
                    organizationAndTeamData: params.organizationAndTeamData,
                    repositoryId:
                        params.level === ConfigLevel.GLOBAL
                            ? undefined
                            : params.repository?.id,
                    directoryPath: isDirectoryGroup
                        ? undefined
                        : params.level === ConfigLevel.DIRECTORY
                          ? params.directory?.folders?.[0]?.path
                          : undefined,
                    folders: isDirectoryGroup
                        ? params.directory?.folders
                        : undefined,
                    previousFolders: isDirectoryGroup
                        ? params.previousFolders
                        : undefined,
                    previousRulesFileNames: isDirectoryGroup
                        ? params.previousRulesFileNames
                        : undefined,
                    configFileContent:
                        Object.keys(configFileContent).length > 0
                            ? configFileContent
                            : null,
                    title: `Update Kodus config for ${repositoryLabel}${params.level === ConfigLevel.DIRECTORY ? ` (${directoryLabel})` : ''}`,
                    description:
                        'This pull request proposes a code review configuration change in centralized config mode.',
                    commitMessage: `update code review config for ${repositoryLabel}`,
                    sourceBranchPrefix: `kodus-centralized-config-${params.level}`,
                    centralizedModeMessage:
                        'Centralized config is enabled. Code review settings change proposed through a pull request.',
                }),
            );

        if (!pr || pr.mode !== 'centralized-pr') {
            return null;
        }

        return pr;
    }

    private async collectGroupRuleFileNames(
        organizationId: string,
        repositoryId: string,
        directoryId: string,
    ): Promise<{
        review: Array<{ fileName: string; content: string }>;
        memories: Array<{ fileName: string; content: string }>;
    }> {
        const review: Array<{ fileName: string; content: string }> = [];
        const memories: Array<{ fileName: string; content: string }> = [];

        if (!organizationId || !repositoryId || !directoryId) {
            return { review, memories };
        }

        try {
            const entities = await this.kodyRulesService.find({
                organizationId,
                rules: [
                    {
                        repositoryId,
                        directoryId,
                    },
                ],
            } as any);

            if (!Array.isArray(entities)) {
                return { review, memories };
            }

            for (const entity of entities) {
                for (const rule of (entity as any)?.rules ?? []) {
                    if (
                        !rule ||
                        rule.repositoryId !== repositoryId ||
                        rule.directoryId !== directoryId ||
                        !rule.title
                    ) {
                        continue;
                    }

                    const fileName = `${this.centralizedConfigPrService.sanitizeFileName(
                        rule.title,
                        'rule',
                    )}.yml`;

                    const content = formatRuleToYaml(rule);
                    const entry = { fileName, content };

                    if (rule.type === KodyRulesType.MEMORY) {
                        memories.push(entry);
                    } else {
                        review.push(entry);
                    }
                }
            }
        } catch {
            // Fall through with whatever was collected; missing deletes are
            // not fatal — the next sync will reconcile stale files.
        }

        return { review, memories };
    }

    private async processExternalReferencesInline(
        configValue: ConfigDelta,
        organizationAndTeamData: OrganizationAndTeamData,
        repositoryId?: string,
        directoryId?: string,
        repositoryName?: string,
    ): Promise<void> {
        const { summaryText, overrides, contextTarget, nestedTarget } =
            this.resolveOverridesForContext(configValue);

        const baseConsumerId = this.resolveBaseConsumerId(configValue);

        const normalizedFields: Array<{
            path: string[];
            text: string;
            sourceType: PromptSourceType;
        }> = [];

        const resolvePromptText = (value: unknown): string => {
            if (value === undefined || value === null) {
                return '';
            }

            if (typeof value === 'string') {
                return convertTiptapJSONToText(value).trim();
            }

            if (typeof value === 'object') {
                if ('value' in value) {
                    return resolvePromptText(
                        (value as { value?: unknown }).value,
                    );
                }

                return convertTiptapJSONToText(
                    value as Record<string, unknown>,
                ).trim();
            }

            return '';
        };

        // Extrair todos os campos de texto dos prompts
        if (summaryText !== undefined) {
            const text = resolvePromptText(summaryText);
            if (text) {
                normalizedFields.push({
                    path: ['summary', 'customInstructions'],
                    text,
                    sourceType: PromptSourceType.CUSTOM_INSTRUCTION,
                });
            }
        }

        const v2 = overrides ?? {};

        if (v2.categories?.descriptions) {
            for (const [key, value] of Object.entries(
                v2.categories.descriptions,
            )) {
                const text = resolvePromptText(value);
                if (!text) continue;

                const sourceType = resolveSourceTypeFromPath([
                    'v2PromptOverrides',
                    'categories',
                    'descriptions',
                    key,
                ]);
                if (!sourceType) continue;

                normalizedFields.push({
                    path: [
                        'v2PromptOverrides',
                        'categories',
                        'descriptions',
                        key,
                    ],
                    text,
                    sourceType,
                });
            }
        }

        if (v2.severity?.flags) {
            for (const [key, value] of Object.entries(v2.severity.flags)) {
                const text = resolvePromptText(value);
                if (!text) continue;

                const sourceType = resolveSourceTypeFromPath([
                    'v2PromptOverrides',
                    'severity',
                    'flags',
                    key,
                ]);
                if (!sourceType) continue;

                normalizedFields.push({
                    path: ['v2PromptOverrides', 'severity', 'flags', key],
                    text,
                    sourceType,
                });
            }
        }

        const generationOverride = v2.generation?.main;

        if (generationOverride !== undefined) {
            const text = resolvePromptText(generationOverride);
            if (text) {
                const sourceType = resolveSourceTypeFromPath([
                    'v2PromptOverrides',
                    'generation',
                    'main',
                ]);

                if (sourceType) {
                    normalizedFields.push({
                        path: ['v2PromptOverrides', 'generation', 'main'],
                        text,
                        sourceType,
                    });
                }
            }
        }

        if (!normalizedFields.length) {
            return;
        }

        const detectionFields: ContextDetectionField[] = normalizedFields.map(
            (field) => {
                const pathKey = pathToKey(field.path);
                const { markers } = extractDependenciesFromValue(
                    field.text,
                    CODE_REVIEW_CONTEXT_PATTERNS,
                );

                return {
                    fieldId: pathKey,
                    path: field.path,
                    sourceType: field.sourceType,
                    text: field.text,
                    inlineMarkers: markers,
                    metadata: {
                        sourceSnippet: field.text,
                    },
                    consumerKind: 'prompt_section',
                    consumerName: pathKey,
                    conversationIdOverride: `${baseConsumerId}#${pathKey}`,
                    requestDomain: 'general',
                    taskIntent: 'Process codeReviewConfig references',
                } satisfies ContextDetectionField;
            },
        );

        this.logger.log({
            message: `🔧 Processing ${detectionFields.length} prompt sections for context references`,
            context: UpdateOrCreateCodeReviewParameterUseCase.name,
            metadata: {
                baseConsumerId,
                organizationId: organizationAndTeamData.organizationId,
            },
        });

        const contextEntityId = this.buildContextReferenceEntityId(
            organizationAndTeamData,
            repositoryId ?? 'global',
            directoryId,
        );

        // native slot for the reference-detection chain (codeReview task).
        const [byokConfig, subscriptionStatus] = await Promise.all([
            this.permissionValidationService.resolveTaskSlot(
                organizationAndTeamData,
                LLM_TASK.codeReview,
            ),
            this.permissionValidationService.getSubscriptionStatus(
                organizationAndTeamData,
            ),
        ]);

        const contextReferenceId =
            await this.contextReferenceDetectionService.detectAndSaveReferences(
                {
                    entityType: 'codeReviewConfig',
                    entityId: contextEntityId,
                    fields: detectionFields,
                    repositoryId: repositoryId ?? 'global',
                    repositoryName: repositoryName ?? repositoryId ?? 'global',
                    organizationAndTeamData,
                    byokConfig: byokConfig ?? undefined,
                    subscriptionStatus,
                },
            );

        this.logger.log({
            message: `✅ Context references persisted for codeReviewConfig`,
            context: UpdateOrCreateCodeReviewParameterUseCase.name,
            metadata: {
                baseConsumerId,
                contextReferenceId,
                organizationId: organizationAndTeamData.organizationId,
            },
        });

        if (contextReferenceId) {
            contextTarget.contextReferenceId = contextReferenceId;
            if (nestedTarget) {
                nestedTarget.contextReferenceId = contextReferenceId;
            }
        }
    }

    private resolveOverridesForContext(config: ConfigDelta): {
        summaryText?: string;
        overrides: PromptOverrides | undefined;
        contextTarget: Record<string, any>;
        nestedTarget?: Record<string, any>;
    } {
        const contextTarget = config as Record<string, any>;
        let nestedTarget: Record<string, any> | undefined;
        let overrides: PromptOverrides | undefined;

        const maybeNested =
            config &&
            typeof config === 'object' &&
            'configs' in config &&
            (config as Record<string, unknown>).configs &&
            typeof (config as Record<string, unknown>).configs === 'object'
                ? ((config as Record<string, unknown>).configs as Record<
                      string,
                      unknown
                  >)
                : undefined;

        if (config?.v2PromptOverrides) {
            overrides = config.v2PromptOverrides as PromptOverrides;
        } else if (
            maybeNested &&
            typeof maybeNested.v2PromptOverrides === 'object' &&
            maybeNested.v2PromptOverrides
        ) {
            overrides = maybeNested.v2PromptOverrides as PromptOverrides;
            nestedTarget = maybeNested as Record<string, any>;
        }

        const summaryFromContext =
            contextTarget?.summary &&
            typeof contextTarget.summary === 'object' &&
            contextTarget.summary !== null &&
            typeof contextTarget.summary.customInstructions === 'string'
                ? (contextTarget.summary.customInstructions as string)
                : undefined;

        const summaryFromNested =
            nestedTarget?.summary &&
            typeof nestedTarget.summary === 'object' &&
            nestedTarget.summary !== null &&
            typeof nestedTarget.summary.customInstructions === 'string'
                ? (nestedTarget.summary.customInstructions as string)
                : undefined;

        return {
            summaryText: summaryFromContext ?? summaryFromNested ?? undefined,
            overrides,
            contextTarget,
            nestedTarget,
        };
    }

    private resolveBaseConsumerId(config: ConfigDelta): string {
        if (config?.codeReviewVersion === CodeReviewVersion.v2) {
            return 'code-review-v2';
        }

        if (config?.codeReviewVersion === CodeReviewVersion.LEGACY) {
            return 'code-review-legacy';
        }

        return 'code-review';
    }

    private async logConfigUpdate(options: {
        actor?: {
            source?: 'cli' | 'web' | 'sync';
            organizationId?: string;
            userId?: string;
            userEmail?: string;
        };
        organizationAndTeamData: OrganizationAndTeamData;
        oldConfig: ConfigDelta;
        newConfig: ConfigDelta;
        parentConfig?: ConfigDelta;
        level: ConfigLevel;
        repository?: RepositoryCodeReviewConfig;
        directory?: DirectoryCodeReviewConfig;
        isCreation?: boolean;
        requestUser?: RequestUserContext;
    }) {
        const {
            organizationAndTeamData,
            oldConfig,
            newConfig,
            parentConfig,
            level,
            repository,
            directory,
            isCreation,
        } = options;

        try {
            const actor = options.actor ?? {
                source: 'web',
                organizationId: options.requestUser?.organization?.uuid,
                userId: options.requestUser?.uuid,
                userEmail: options.requestUser?.email,
            };

            if (!actor.organizationId || !actor.userId || !actor.userEmail) {
                return;
            }

            this.eventEmitter.emit(AuditLogEvents.CODE_REVIEW_CONFIG, {
                organizationAndTeamData: {
                    ...organizationAndTeamData,
                    organizationId: actor.organizationId,
                },
                userInfo: {
                    userId: actor.userId,
                    userEmail: actor.userEmail,
                },
                // The audit log is readable from the settings history: CLI
                // secrets go in masked, like on every other read path.
                oldConfig: maskCliSecrets(oldConfig),
                newConfig: maskCliSecrets(newConfig),
                parentConfig: maskCliSecrets(parentConfig),
                actionType: ActionType.EDIT,
                configLevel: level,
                repository: maskCliSecrets(repository),
                directory: maskCliSecrets(directory),
                isCreation,
            });
        } catch (error) {
            this.logger.error({
                message: `Error saving code review settings log for ${level.toLowerCase()} level`,
                error: this.normalizeError(error),
                context: UpdateOrCreateCodeReviewParameterUseCase.name,
                metadata: {
                    organizationAndTeamData: organizationAndTeamData,
                },
            });
        }
    }

    private handleError(
        error: any,
        body: CreateOrUpdateCodeReviewParameterDto,
    ) {
        this.logger.error({
            message:
                'Error creating or updating code review configuration parameter',
            context: UpdateOrCreateCodeReviewParameterUseCase.name,
            error: error,
            metadata: {
                parametersKey: ParametersKey.CODE_REVIEW_CONFIG,
                // Only which settings were sent: their values carry prompts,
                // instructions and other content written by the customer.
                configKeys: Object.keys(body.configValue ?? {}),
                organizationAndTeamData: body.organizationAndTeamData,
            },
        });
    }

    private normalizeError(error: unknown): Error {
        return error instanceof Error ? error : new Error(String(error));
    }

    private buildContextReferenceEntityId(
        organizationAndTeamData: OrganizationAndTeamData,
        repositoryId: string,
        directoryId?: string,
    ): string {
        return this.promptReferenceManager.buildConfigKey(
            organizationAndTeamData,
            repositoryId,
            directoryId,
        );
    }

    /**
     * Keys a config level never stores: `customMessages` (kept elsewhere) and
     * the retired `suggestionControl` keys, which old configs and old CLI
     * versions still send.
     */
    private stripUnstoredKeysFromConfig<T>(config: T): T {
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            return config;
        }

        const { customMessages: _ignored, ...rest } = config as Record<
            string,
            unknown
        >;

        return withoutRetiredSuggestionControl(rest) as T;
    }

    /**
     * Custom agents and their knowledge are configured in the app: the
     * kodus-config.yml loader drops both keys, so the file never carries them.
     */
    private withoutAppOnlyFields<T>(config: T): T {
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            return config;
        }

        const rest = { ...(config as Record<string, unknown>) };
        for (const field of CUSTOM_AGENTS_FIELDS) delete rest[field];
        return rest as T;
    }

    /**
     * A sync rebuilds a scope from kodus-config.yml, which never carries the
     * app-only fields, so the ones stored at the scope are kept.
     */
    private withStoredAppOnlyFields<T>(incoming: T, stored: unknown): T {
        if (!stored || typeof stored !== 'object') return incoming;

        const kept = { ...(incoming as Record<string, unknown>) };
        for (const field of CUSTOM_AGENTS_FIELDS) {
            const value = (stored as Record<string, unknown>)[field];
            if (kept[field] === undefined && value !== undefined) {
                kept[field] = value;
            }
        }
        return kept as T;
    }

    private isSelectionOnlyConfigPayload(
        config: CreateOrUpdateCodeReviewParameterDto['configValue'],
    ): boolean {
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            return false;
        }

        return this.hasOnlyUndefinedValues(config as Record<string, unknown>);
    }

    private hasOnlyUndefinedValues(obj: Record<string, unknown>): boolean {
        const entries = Object.entries(obj);

        if (entries.length === 0) {
            return true;
        }

        for (const [, value] of entries) {
            if (value === undefined) {
                continue;
            }

            if (
                value &&
                typeof value === 'object' &&
                !Array.isArray(value) &&
                this.hasOnlyUndefinedValues(value as Record<string, unknown>)
            ) {
                continue;
            }

            return false;
        }

        return true;
    }

    private applyDeltaKeyRemovals(params: {
        existingScopedConfig: Record<string, any>;
        oldDelta: Record<string, any>;
        nextDelta: Record<string, any>;
    }): Record<string, any> {
        const clonedExisting = JSON.parse(
            JSON.stringify(params.existingScopedConfig || {}),
        );

        this.pruneRemovedDeltaKeysRecursively(
            clonedExisting,
            params.oldDelta || {},
            params.nextDelta || {},
        );

        return clonedExisting;
    }

    private pruneRemovedDeltaKeysRecursively(
        target: Record<string, any>,
        oldDeltaNode: Record<string, any>,
        nextDeltaNode: Record<string, any>,
    ): void {
        if (!this.isPlainObject(target) || !this.isPlainObject(oldDeltaNode)) {
            return;
        }

        for (const key of Object.keys(oldDeltaNode)) {
            const hasNextKey =
                this.isPlainObject(nextDeltaNode) &&
                Object.prototype.hasOwnProperty.call(nextDeltaNode, key);

            if (!hasNextKey) {
                delete target[key];
                continue;
            }

            const oldChild = oldDeltaNode[key];
            const nextChild = nextDeltaNode[key];
            const targetChild = target[key];

            if (
                this.isPlainObject(oldChild) &&
                this.isPlainObject(nextChild) &&
                this.isPlainObject(targetChild)
            ) {
                this.pruneRemovedDeltaKeysRecursively(
                    targetChild,
                    oldChild,
                    nextChild,
                );

                if (
                    this.isPlainObject(targetChild) &&
                    Object.keys(targetChild).length === 0 &&
                    this.isPlainObject(nextChild) &&
                    Object.keys(nextChild).length === 0
                ) {
                    delete target[key];
                }
            }
        }
    }

    private isPlainObject(value: unknown): value is Record<string, any> {
        return (
            typeof value === 'object' && value !== null && !Array.isArray(value)
        );
    }

    private hasNoScopedConfigChanges(
        existingScopedConfig: Record<string, any> | null | undefined,
        nextScopedConfig: Record<string, any>,
        globalScope = false,
    ): boolean {
        if (globalScope) {
            const defaults = getDefaultKodusConfigFile();
            const existing = existingScopedConfig ?? {};
            return this.isDeepEqualIgnoringEmpty(
                {
                    ...existing,
                    ...migratedReviewSettings(
                        deepMerge(defaults, existing),
                        existing,
                    ),
                },
                {
                    ...nextScopedConfig,
                    ...migratedReviewSettings(
                        deepMerge(defaults, nextScopedConfig),
                        nextScopedConfig,
                    ),
                },
            );
        }
        return this.isDeepEqualIgnoringEmpty(
            existingScopedConfig || {},
            nextScopedConfig || {},
        );
    }

    private isDeepEqualIgnoringEmpty(a: unknown, b: unknown): boolean {
        if (this.isDeepEmpty(a) && this.isDeepEmpty(b)) {
            return true;
        }

        if (this.isPlainObject(a) && this.isPlainObject(b)) {
            const objA = a as Record<string, unknown>;
            const objB = b as Record<string, unknown>;
            const keys = new Set([...Object.keys(objA), ...Object.keys(objB)]);
            for (const key of keys) {
                if (!this.isDeepEqualIgnoringEmpty(objA[key], objB[key])) {
                    return false;
                }
            }
            return true;
        }

        if (Array.isArray(a) && Array.isArray(b)) {
            if (a.length !== b.length) return false;
            for (let i = 0; i < a.length; i++) {
                if (!this.isDeepEqualIgnoringEmpty(a[i], b[i])) return false;
            }
            return true;
        }

        return a === b;
    }

    private isDeepEmpty(value: unknown): boolean {
        if (value === undefined || value === null) {
            return true;
        }

        if (Array.isArray(value)) {
            return value.length === 0;
        }

        if (typeof value !== 'object') {
            return false;
        }

        return Object.values(value).every((child) => this.isDeepEmpty(child));
    }
}

class ConfigResolver {
    private readonly defaultConfig: ConfigDelta = getDefaultKodusConfigFile();

    constructor(private readonly codeReviewConfigs: CodeReviewParameter) {}

    public findRepository(repositoryId: string): RepositoryCodeReviewConfig {
        const repo = this.codeReviewConfigs.repositories.find(
            (r) => r.id === repositoryId,
        );
        if (!repo) {
            throw new Error('Repository configuration not found');
        }
        return repo;
    }

    public findDirectory(
        repository: RepositoryCodeReviewConfig,
        directoryId: string,
    ): DirectoryCodeReviewConfig {
        const dir = repository.directories?.find((d) => d.id === directoryId);
        if (!dir) {
            throw new Error('Directory configuration not found');
        }
        return dir;
    }

    public async getResolvedParentConfig(
        repositoryId?: string,
        directoryId?: string,
    ): Promise<ConfigDelta> {
        if (directoryId && repositoryId) {
            return this.getResolvedRepositoryConfig(repositoryId);
        }
        if (repositoryId) {
            return this.getResolvedGlobalConfig();
        }

        return this.defaultConfig;
    }

    public createUpdater(
        newDelta: ConfigDelta,
        repositoryId?: string,
        directoryId?: string,
    ): (draft: CodeReviewParameter) => void {
        return (draft) => {
            if (directoryId && repositoryId) {
                const repoIndex = draft.repositories.findIndex(
                    (r) => r.id === repositoryId,
                );

                const dirIndex = draft.repositories[
                    repoIndex
                ].directories.findIndex((d) => d.id === directoryId);

                draft.repositories[repoIndex].isSelected = true;

                draft.repositories[repoIndex].directories[dirIndex].configs =
                    newDelta;

                draft.repositories[repoIndex].directories[dirIndex].isSelected =
                    true;
            } else if (repositoryId) {
                const repoIndex = draft.repositories.findIndex(
                    (r) => r.id === repositoryId,
                );

                draft.repositories[repoIndex].configs = newDelta;

                draft.repositories[repoIndex].isSelected = true;
            } else {
                draft.configs = newDelta;
            }
        };
    }

    private getResolvedGlobalConfig(): ConfigDelta {
        return deepMerge<ConfigDelta>(
            this.defaultConfig,
            this.codeReviewConfigs.configs ?? {},
        );
    }

    private async getResolvedRepositoryConfig(
        repositoryId: string,
    ): Promise<ConfigDelta> {
        const repository = this.findRepository(repositoryId);
        const resolvedGlobal = this.getResolvedGlobalConfig();

        return deepMerge<ConfigDelta>(resolvedGlobal, repository.configs ?? {});
    }
}

type PromptOverrides = NonNullable<
    CreateOrUpdateCodeReviewParameterDto['configValue']['v2PromptOverrides']
>;
