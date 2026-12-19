import { isDeepStrictEqual } from 'node:util';
import {
    forwardRef,
    Inject,
    Injectable,
    NotFoundException,
    Optional,
} from '@nestjs/common';
import { KodyRuleSummaryService } from '@libs/kodyRules/infrastructure/adapters/services/kody-rule-summary.service';
import { LLM } from '@libs/llm/llm';
import { v4 } from 'uuid';
import bucketsData from './data/buckets.json';
import libraryKodyRules from './data/library-kody-rules.json';

import { createLogger } from '@libs/core/log/logger';
import { CentralizedConfigPrService } from '@libs/centralized-config/infrastructure/adapters/services/centralized-config-pr.service';
import { ModuleRef } from '@nestjs/core';
import {
    buildKodyRuleCentralizedFilePath,
    buildKodyRuleCentralizedMutationRequest,
} from '@libs/centralized-config/utils/kody-rules-centralized-pr.builder';
import {
    CODE_BASE_CONFIG_SERVICE_TOKEN,
    ICodeBaseConfigService,
} from '@libs/code-review/domain/contracts/CodeBaseConfigService.contract';
import {
    kodyMemoryResolutionSchema,
    prompt_kodyMemoryResolution_system,
    prompt_kodyMemoryResolution_user,
} from '@libs/common/utils/prompts/kodyMemoryResolution';
import { kodyRulesRecommendationSchema } from '@libs/common/utils/prompts/kodyRulesRecommendation';
import {
    compileAttemptIsCurrent,
    ruleCompileHash,
} from '@libs/common/utils/kody-rules/compile-hash';
import { isCosmeticRule } from '@libs/common/utils/kody-rules/is-cosmetic-rule';
import { ProgrammingLanguage } from '@libs/core/domain/enums';
import {
    ActionType,
    UserInfo,
} from '@libs/core/infrastructure/config/types/general/codeReviewSettingsLog.type';
import {
    BucketInfo,
    KodyRuleFilters,
    LibraryKodyRule,
} from '@libs/core/infrastructure/config/types/general/kodyRules.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { ObservabilityService } from '@libs/core/log/observability.service';
import { LLM_TASK } from '@libs/llm/byok-config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AuditLogEvents } from '@libs/ee/codeReviewSettingsLog/events/audit-log.events';
import {
    CreateKodyRuleDto,
    KodyRuleSeverity,
} from '@libs/ee/kodyRules/dtos/create-kody-rule.dto';
import { PermissionValidationService } from '@libs/ee/shared/services/permissionValidation.service';
import {
    IKodyRulesRepository,
    KODY_RULES_REPOSITORY_TOKEN,
} from '@libs/kodyRules/domain/contracts/kodyRules.repository.contract';
import {
    IKodyRuleAutoPausesRepository,
    KODY_RULE_AUTO_PAUSES_REPOSITORY_TOKEN,
} from '@libs/kodyRules/domain/contracts/kodyRuleAutoPauses.repository.contract';
import {
    CreateOrUpdateMemoryResult,
    IKodyRulesService,
} from '@libs/kodyRules/domain/contracts/kodyRules.service.contract';
import {
    IRuleLikeService,
    RULE_LIKE_SERVICE_TOKEN,
} from '@libs/kodyRules/domain/contracts/ruleLike.service.contract';
import { KodyRulesEntity } from '@libs/kodyRules/domain/entities/kodyRules.entity';
import {
    FindMemoriesFilters,
    FindMemoriesResult,
    IKodyRule,
    KodyRuleCompileInput,
    IKodyRuleContextNeed,
    KodyRuleSourceFileIssue,
    IKodyRuleFileScope,
    IKodyRuleCompileAttempt,
    IKodyRuleDetector,
    IKodyRuleMemory,
    IKodyRules,
    KodyRuleActivity,
    KodyRuleCentralizedStatus,
    KodyRuleRequestType,
    KodyRulesScope,
    KodyRulesOrigin,
    KodyRulesStatus,
    KodyRulesType,
    IKodyRuleIndexEntry,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import { MCPManagerService } from '@libs/mcp-server/services/mcp-manager.service';
import {
    IPullRequestsRepository,
    PULL_REQUESTS_REPOSITORY_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.repository';
import { KodyRulesValidationService } from './kody-rules-validation.service';
import { buildKodyRuleAppLink } from '../utils/build-rule-link';
import { isGeneratedKodyRuleOrigin } from '@libs/common/utils/kody-rules/resolve-origin';
import { requiresKnowledgeApproval } from '@libs/common/utils/kody-rules/knowledge-approval';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import { ParametersKey } from '@libs/core/domain/enums';
import {
    CodeReviewParameter,
    ICodeRepository,
    RepositoryCodeReviewConfig,
} from '@libs/core/infrastructure/config/types/general/codeReviewConfig.type';
import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';

import {
    keepCentralizedSource,
    ruleAppliesToConnection,
} from '@libs/kodyRules/domain/utils/centralized-rule-source';
import { autoPauseRecord } from '@libs/kodyRules/domain/utils/auto-pause-record';

// Full-form and sync saves may echo the whole rule. Write only changes so
// background compiler records committed since the read survive the save.
function changedRuleFields(
    previous: Partial<IKodyRule>,
    updated: Partial<IKodyRule>,
    detectorPatch: Partial<Pick<IKodyRule, 'detector' | 'compileAttempt'>>,
): Partial<IKodyRule> {
    const fields = {
        ...Object.fromEntries(
            Object.entries(updated).filter(
                ([key, value]) =>
                    key !== 'updatedAt' &&
                    value !== undefined &&
                    !isDeepStrictEqual(previous[key as keyof IKodyRule], value),
            ),
        ),
        ...detectorPatch,
    };
    // An empty patch reads the current Mongo rule without touching its timestamp.
    return Object.keys(fields).length
        ? { ...fields, updatedAt: updated.updatedAt }
        : {};
}

function detectorEligibilityPatch(
    previous: Partial<IKodyRule>,
    patch: CreateKodyRuleDto,
): Partial<Pick<IKodyRule, 'compileAttempt' | 'detector'>> {
    const nextInputs = {
        rule: patch.rule ?? previous.rule,
        examples: patch.examples ?? previous.examples,
    };
    // A text or example edit disables the old plan in the same Mongo write.
    // An older compile must not leave an active regex on the new inputs.
    if (
        (patch.rule !== undefined || patch.examples !== undefined) &&
        ruleCompileHash(nextInputs) !== ruleCompileHash(previous)
    ) {
        return { detector: null, compileAttempt: null };
    }
    const title = patch.title ?? previous.title;
    const titleChanged = title !== previous.title;
    if (!titleChanged && !previous.detector) return {};
    const cosmetic = isCosmeticRule({
        title,
        rule: patch.rule ?? previous.rule,
    });
    // Disarm in the same write as the title, including on a save of a legacy
    // rule that already has a cosmetic title and an active detector.
    if (cosmetic && previous.detector) {
        return { compileAttempt: null, detector: null };
    }
    return titleChanged && cosmetic !== isCosmeticRule(previous)
        ? { compileAttempt: null }
        : {};
}

@Injectable()
export class KodyRulesService implements IKodyRulesService {
    private readonly logger = createLogger(KodyRulesService.name);

    constructor(
        @Inject(KODY_RULES_REPOSITORY_TOKEN)
        private readonly kodyRulesRepository: IKodyRulesRepository,

        private readonly eventEmitter: EventEmitter2,

        @Inject(RULE_LIKE_SERVICE_TOKEN)
        private readonly ruleLikeService: IRuleLikeService,

        @Inject(PULL_REQUESTS_REPOSITORY_TOKEN)
        private readonly pullRequestsRepository: IPullRequestsRepository,

        private readonly kodyRulesValidationService: KodyRulesValidationService,

        private readonly mcpManagerService: MCPManagerService,

        private readonly observabilityService: ObservabilityService,

        private readonly permissionValidationService: PermissionValidationService,

        // ModuleRef em vez de injetar CentralizedConfigPrService direto.
        // KodyRulesService ↔ CentralizedConfigPrService formam um ciclo
        // profundo, e CCP é request-scoped (transitivamente, via
        // codeManagementService). forwardRef nessa combinação produzia
        // um proxy vazio em runtime. moduleRef.resolve() resolve o
        // provider lazy, no contexto correto, sem precisar refatorar o
        // ciclo.
        private readonly moduleRef: ModuleRef,

        @Inject(forwardRef(() => CODE_BASE_CONFIG_SERVICE_TOKEN))
        private readonly codeBaseConfigService: ICodeBaseConfigService,

        // Optional so existing manual instantiations/specs keep working; when
        // absent the summary hook is simply skipped (lazy backfill in the
        // review path covers it).
        @Optional()
        private readonly kodyRuleSummaryService?: KodyRuleSummaryService,

        // Optional for the same reason; absent = resumes close no history record.
        @Optional()
        @Inject(KODY_RULE_AUTO_PAUSES_REPOSITORY_TOKEN)
        private readonly autoPauses?: IKodyRuleAutoPausesRepository,
    ) {}

    /**
     * What every resume (any status to ACTIVE) writes: the auto-pause window
     * restarts and the pause moves to `lastAutoPause`. Without it the next
     * daily run judges the rule on its numbers from before the pause.
     */
    private resumeFields(
        existingRule: Partial<IKodyRule>,
    ): Pick<IKodyRule, 'resumedAt' | 'autoPause' | 'lastAutoPause'> {
        return {
            resumedAt: new Date(),
            // `null`, not delete: updateRule only $sets defined fields.
            autoPause: null,
            lastAutoPause: existingRule.autoPause ?? existingRule.lastAutoPause,
        };
    }

    /** Marks the history record of the auto-pause this resume ended. */
    private async closeAutoPauseRecord(
        organizationId: string,
        rule: Partial<IKodyRule>,
        resumedAt: Date,
        userInfo: UserInfo | undefined,
    ): Promise<void> {
        if (!this.autoPauses || !rule.uuid || !rule.autoPause?.pausedAt) return;
        try {
            const inserted = await this.autoPauses.recordResume({
                ...autoPauseRecord(
                    organizationId,
                    { ...rule, uuid: rule.uuid },
                    rule.autoPause,
                ),
                resumedAt,
                resumedBy: userInfo
                    ? { userId: userInfo.userId, userEmail: userInfo.userEmail }
                    : null,
            });
            if (inserted) {
                this.logger.warn({
                    message:
                        'Resumed an auto-paused Kody Rule whose pause was never recorded; recorded it now',
                    context: KodyRulesService.name,
                    metadata: {
                        organizationId,
                        ruleId: rule.uuid,
                        pausedAt: rule.autoPause.pausedAt,
                    },
                });
            }
        } catch (error) {
            this.logger.error({
                message:
                    'Failed to record the resume of an auto-paused Kody Rule',
                context: KodyRulesService.name,
                error,
                metadata: {
                    organizationId,
                    ruleId: rule.uuid,
                    pausedAt: rule.autoPause.pausedAt,
                },
            });
        }
    }

    /**
     * Fire-and-forget summary generation for a just-written LONG rule.
     * Detached from the request (setImmediate + captured plain values — no
     * request-scoped references, see the finish-onboarding 504 postmortem) so
     * writes never wait on an LLM. Short rules never reach generation;
     * ensureAtoms also no-ops when a fresh decomposition already exists.
     */
    private scheduleSummaryGeneration(
        organizationAndTeamData: OrganizationAndTeamData,
        rule: Partial<IKodyRule>,
    ): void {
        if (!this.kodyRuleSummaryService?.isLong(rule.rule)) {
            return;
        }
        const summaryService = this.kodyRuleSummaryService;
        const orgData: OrganizationAndTeamData = {
            organizationId: organizationAndTeamData.organizationId,
            teamId: organizationAndTeamData.teamId,
        };
        const snapshot: Partial<IKodyRule> = { ...rule };
        setImmediate(() => {
            summaryService.ensureAtoms([snapshot], orgData).catch((error) =>
                this.logger.warn({
                    message:
                        '[kody-rule-summary] background generation failed after rule write',
                    context: KodyRulesService.name,
                    metadata: {
                        organizationId: orgData.organizationId,
                        ruleUuid: rule.uuid,
                        error:
                            error instanceof Error
                                ? error.message
                                : String(error),
                    },
                }),
            );
        });
    }

    // CCP é request-scoped (depende transitivamente de algo
    // request-scoped, provavelmente codeManagementService com token
    // multi-tenant). ModuleRef.get() não funciona com scoped providers
    // — precisa ser ModuleRef.resolve(), que é async e cria uma
    // instância no contexto atual de injeção.
    private async resolveCentralizedConfigPrService(): Promise<CentralizedConfigPrService> {
        return this.moduleRef.resolve(CentralizedConfigPrService, undefined, {
            strict: false,
        });
    }

    countRules(
        organizationId: string,
        status?: KodyRulesStatus,
    ): Promise<number> {
        throw new Error('Method not implemented.');
    }

    getNativeCollection() {
        throw new Error('Method not implemented.');
    }

    async create(
        kodyRules: Omit<IKodyRules, 'uuid'>,
    ): Promise<KodyRulesEntity | null> {
        return this.kodyRulesRepository.create(kodyRules);
    }

    async findById(
        uuid: string,
        organizationId: string,
    ): Promise<IKodyRule | null> {
        return this.kodyRulesRepository.findById(uuid, organizationId);
    }

    async findOne(
        filter?: Partial<IKodyRules>,
    ): Promise<KodyRulesEntity | null> {
        return this.kodyRulesRepository.findOne(filter);
    }

    async find(filter?: Partial<IKodyRules>): Promise<KodyRulesEntity[]> {
        const entities = await this.kodyRulesRepository.find(filter);

        if (!entities?.length) return entities;

        const toObject = (e: any) =>
            typeof e?.toObject === 'function' ? e.toObject() : e;

        // Organizations holding a rule the plan limit paused. When the find
        // read whole documents (no rule filter), the sync reuses the entity
        // instead of reading the document again; a rule-filtered entity holds
        // only some rules and would make the sync miscount the active ones.
        const wholeDocuments = !filter?.rules?.length;
        const staleEntities = new Map<string, KodyRulesEntity>();
        entities.forEach((e) => {
            const obj = toObject(e);
            if (
                obj?.rules?.some(
                    (r: any) =>
                        r.status === KodyRulesStatus.PAUSED && r.lockedByPlan,
                ) &&
                obj?.organizationId
            ) {
                staleEntities.set(obj.organizationId, e);
            }
        });

        const orgIdArray = [...staleEntities.keys()];
        const syncResults = await Promise.allSettled(
            orgIdArray.map((orgId) =>
                this.syncRulesWithPlanLimit(
                    { organizationId: orgId },
                    wholeDocuments ? { entity: staleEntities.get(orgId) } : {},
                ),
            ),
        );

        syncResults.forEach((result, index) => {
            if (result.status === 'rejected') {
                this.logger.error({
                    message: 'Failed self-healing stale rules in find()',
                    context: KodyRulesService.name,
                    error: result.reason,
                    metadata: { organizationId: orgIdArray[index] },
                });
            }
        });
        // Given the entity, the sync hands the same one back when it changed
        // nothing: in a limited plan the locked rules stay locked on every
        // call, and re-running the whole find for that was a third read. A
        // failed sync may have written first, so it reads again too.
        const changed =
            !wholeDocuments ||
            syncResults.some(
                (result, index) =>
                    result.status === 'rejected' ||
                    result.value !== staleEntities.get(orgIdArray[index]),
            );
        const normalized = (entitiesResult: KodyRulesEntity[]) =>
            entitiesResult?.map((entity) => {
                const normalized = toObject(entity);
                normalized.rules = normalized.rules.map((rule) => ({
                    ...rule,
                    severity: rule.severity?.toLowerCase(),
                }));
                return KodyRulesEntity.create(normalized);
            });

        if (staleEntities.size > 0 && changed) {
            return normalized(await this.kodyRulesRepository.find(filter));
        }

        return normalized(entities);
    }

    async findByOrganizationId(
        organizationId: string,
    ): Promise<KodyRulesEntity | null> {
        return this.kodyRulesRepository.findByOrganizationId(organizationId);
    }

    async findLiveRulesByOrganizationId(
        organizationId: string,
    ): Promise<KodyRulesEntity | null> {
        return this.kodyRulesRepository.findLiveRulesByOrganizationId(
            organizationId,
        );
    }

    async updateRulesFields(
        organizationId: string,
        uuid: string,
        changes: Array<{ ruleId: string; patch: Partial<IKodyRule> }>,
    ): Promise<string[]> {
        return this.kodyRulesRepository.updateRulesFields(
            organizationId,
            uuid,
            changes,
        );
    }

    async findRulesIndex(
        organizationId: string,
    ): Promise<IKodyRuleIndexEntry[]> {
        return this.kodyRulesRepository.findRulesIndex(organizationId);
    }

    /**
     * Synchronizes an organization's stored Kody Rules in MongoDB with its
     * current plan resource limits (#1626).
     *
     * - On Paid plans (not limited): clears `lockedByPlan` and flips `PAUSED` → `ACTIVE`
     *   for any rules that were previously locked by plan limits.
     * - On Free plans (limited): enforces the 10-rule cap on active rules, stamping any
     *   overflow rules as `PAUSED` with `lockedByPlan: true`.
     */
    async syncRulesWithPlanLimit(
        organizationAndTeamData: OrganizationAndTeamData,
        opts: { entity?: KodyRulesEntity | null; limited?: boolean } = {},
    ): Promise<KodyRulesEntity | null> {
        const organizationId = organizationAndTeamData.organizationId;
        if (!organizationId) return null;

        // The review pipeline already loaded the rules; it passes the entity in
        // so this fail-safe doesn't repeat the round-trip.
        const entity =
            opts.entity ??
            (await this.kodyRulesRepository.findByOrganizationId(
                organizationId,
            ));
        const existingRules = entity?.toObject()?.rules || [];

        if (!existingRules?.length) return entity;

        let isLimited: boolean;
        if (typeof opts.limited === 'boolean') {
            // codeBaseConfig already resolved the plan gate for the review —
            // reuse it instead of a second license lookup.
            isLimited = opts.limited;
        } else {
            try {
                isLimited =
                    await this.permissionValidationService.shouldLimitResources(
                        organizationAndTeamData,
                        KodyRulesService.name,
                    );
            } catch (error) {
                this.logger.error({
                    message: 'Error checking resource limits for rules sync',
                    context: KodyRulesService.name,
                    error,
                    metadata: { organizationAndTeamData },
                });
                return entity;
            }
        }

        const changedRules: Array<{
            ruleId: string;
            patch: Partial<IKodyRule>;
        }> = [];

        if (!isLimited) {
            // Paid plan: unpause any rule that was auto-locked by a plan
            // limit. A locked rule is never judged, so the unlock is a resume.
            for (const r of existingRules) {
                if (
                    r.uuid &&
                    r.status === KodyRulesStatus.PAUSED &&
                    r.lockedByPlan
                ) {
                    changedRules.push({
                        ruleId: r.uuid,
                        patch: {
                            status: KodyRulesStatus.ACTIVE,
                            lockedByPlan: false,
                            ...this.resumeFields(r),
                            updatedAt: new Date(),
                        },
                    });
                }
            }
        } else {
            // Free plan: enforce MAX_KODY_RULES (10) active ceiling
            const MAX = this.kodyRulesValidationService.MAX_KODY_RULES;
            let activeCount = 0;

            for (const r of existingRules) {
                if (r.status === KodyRulesStatus.ACTIVE) {
                    activeCount++;
                    if (activeCount > MAX && r.uuid) {
                        changedRules.push({
                            ruleId: r.uuid,
                            patch: {
                                status: KodyRulesStatus.PAUSED,
                                lockedByPlan: true,
                                updatedAt: new Date(),
                            },
                        });
                    }
                }
            }
        }

        if (!changedRules.length) return entity;

        // Per-rule field updates, so no whole-array overwrite races (#1626),
        // in one round trip instead of one findAndModify per rule fired in
        // parallel against the same document.
        let failedRuleIds: string[];
        let writeError: unknown;
        try {
            failedRuleIds = await this.kodyRulesRepository.updateRulesFields(
                organizationId,
                entity.uuid,
                changedRules,
            );
        } catch (error) {
            failedRuleIds = changedRules.map(({ ruleId }) => ruleId);
            writeError = error;
        }
        if (failedRuleIds.length) {
            this.logger.error({
                message: 'Failed per-rule updates in syncRulesWithPlanLimit',
                context: KodyRulesService.name,
                error: writeError as Error | undefined,
                metadata: { organizationId, ruleIds: failedRuleIds },
            });
        }

        // A resume the plan refused kept its auto-pause; the unlock ends it.
        const failed = new Set(failedRuleIds);
        const resumed = changedRules.flatMap(({ ruleId, patch }) =>
            patch.resumedAt && !failed.has(ruleId)
                ? [{ ruleId, resumedAt: patch.resumedAt }]
                : [],
        );
        await Promise.allSettled(
            resumed.map(({ ruleId, resumedAt }) =>
                this.closeAutoPauseRecord(
                    organizationId,
                    existingRules.find((r) => r.uuid === ruleId) ?? {},
                    resumedAt,
                    undefined,
                ),
            ),
        );

        this.logger.log({
            message:
                'Synchronized Kody Rules with current plan limits in MongoDB',
            context: KodyRulesService.name,
            metadata: {
                organizationId,
                isLimited,
                updatedRuleCount: changedRules.length,
            },
        });

        return this.kodyRulesRepository.findByOrganizationId(organizationId);
    }

    async findOrganizationIdsWithRules(): Promise<string[]> {
        return this.kodyRulesRepository.findOrganizationIdsWithRules();
    }

    /**
     * Obtém informações sobre limites de Kody Rules para uma organização
     * Usado pelo frontend para controlar UI (desabilitar botões, mostrar avisos, etc)
     */
    async getRulesLimitStatus(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<{
        total: number;
    }> {
        try {
            // Count server-side via aggregation instead of loading the
            // entire rules array and filtering in JS. Orgs with 100s–
            // 1000s of rules saw the old path transfer 100KB+ of
            // embedded docs per request just to compute a single
            // number.
            const total = await this.kodyRulesRepository.countRules(
                organizationAndTeamData.organizationId,
                KodyRulesStatus.ACTIVE,
            );

            return { total };
        } catch (error) {
            this.logger.error({
                message: 'Error getting rules limit status',
                error: error,
                context: KodyRulesService.name,
                metadata: { organizationAndTeamData },
            });
            throw error;
        }
    }

    /**
     * Per-(repo, directory) rule counts for an organization, computed in a
     * single aggregation. Counts ACTIVE + PAUSED — the pool the user sees
     * in the list (mirrors `useKodyRulesCount` on the web). Drives the per
     * repository/directory count badges without fetching each repo's full
     * rules array (and running enrichment) once per card.
     */
    async countRulesByRepository(organizationId: string): Promise<
        Array<{
            repositoryId: string;
            directoryId: string | null;
            count: number;
        }>
    > {
        return this.kodyRulesRepository.countRulesByRepository(organizationId, [
            KodyRulesStatus.ACTIVE,
            KodyRulesStatus.PAUSED,
        ]);
    }

    /**
     * Busca rules específicas por organização, repositório e diretório
     * Versão simplificada que filtra in-memory
     */
    async findRulesByDirectory(
        organizationId: string,
        repositoryId: string,
        directoryId: string,
        type?: KodyRulesType,
    ): Promise<Partial<IKodyRule>[]> {
        const entity = await this.findByOrganizationId(organizationId);

        if (!entity?.toObject()?.rules) {
            return [];
        }

        return entity
            .toObject()
            .rules.filter(
                (rule) =>
                    (type ? rule.type === type : true) &&
                    rule.repositoryId === repositoryId &&
                    rule.directoryId === directoryId &&
                    rule.status === KodyRulesStatus.ACTIVE,
            );
    }

    async update(
        uuid: string,
        updateData: Partial<IKodyRules>,
    ): Promise<KodyRulesEntity | null> {
        return this.kodyRulesRepository.update(uuid, updateData);
    }

    async delete(uuid: string): Promise<boolean> {
        return this.kodyRulesRepository.delete(uuid);
    }

    async addRule(
        uuid: string,
        newRule: Partial<IKodyRule>,
    ): Promise<KodyRulesEntity | null> {
        return this.kodyRulesRepository.addRule(uuid, newRule);
    }

    async markAutoPausesDigested(
        organizationId: string,
        ruleId: string,
        pausedAts: Date[],
        digestedAt: Date,
    ): Promise<boolean> {
        return this.kodyRulesRepository.markAutoPausesDigested(
            organizationId,
            ruleId,
            pausedAts,
            digestedAt,
        );
    }

    async recordRuleActivity(
        organizationId: string,
        activity: KodyRuleActivity,
        at: Date,
    ): Promise<void> {
        return this.kodyRulesRepository.recordRuleActivity(
            organizationId,
            activity,
            at,
        );
    }

    async updateRule(
        uuid: string,
        ruleId: string,
        updateData: Partial<IKodyRule>,
    ): Promise<KodyRulesEntity | null> {
        return this.kodyRulesRepository.updateRule(uuid, ruleId, updateData);
    }

    async updateRuleFieldsByOrganization(
        organizationId: string,
        ruleId: string,
        updateData: Partial<IKodyRule>,
        expectedInput?: KodyRuleCompileInput,
    ): Promise<Partial<IKodyRule> | null> {
        return this.kodyRulesRepository.updateRuleFieldsByOrganization(
            organizationId,
            ruleId,
            updateData,
            expectedInput,
        );
    }

    async existsForOrganization(organizationId: string): Promise<boolean> {
        return this.kodyRulesRepository.existsForOrganization(organizationId);
    }

    async createOrUpdate(
        organizationAndTeamData: OrganizationAndTeamData,
        kodyRule: CreateKodyRuleDto,
        userInfo: UserInfo,
    ): Promise<Partial<IKodyRule> | IKodyRule | null> {
        const existing = await this.findByOrganizationId(
            organizationAndTeamData.organizationId,
        );

        // The new rule only consumes plan quota if it lands ACTIVE — quota
        // counts ACTIVE only (see the gate in the existing-doc branch and
        // getRulesLimitStatus). A rule created paused/pending doesn't count.
        const newRuleCountsTowardQuota =
            (kodyRule?.status ?? KodyRulesStatus.ACTIVE) ===
            KodyRulesStatus.ACTIVE;

        // If no rules exist for the organization
        if (!existing) {
            if (kodyRule.uuid) {
                throw new NotFoundException('Rule not found');
            }

            const { status: resolvedStatus, lockedByPlan } =
                await this.resolveStatusWithinPlanLimit(
                    organizationAndTeamData,
                    kodyRule?.status ?? KodyRulesStatus.ACTIVE,
                    newRuleCountsTowardQuota ? 1 : 0,
                );

            const newRule: IKodyRule = {
                uuid: v4(),
                type: kodyRule?.type ?? KodyRulesType.STANDARD,
                title: kodyRule?.title,
                rule: kodyRule?.rule,
                path: kodyRule?.path,
                severity: kodyRule?.severity?.toLowerCase(),
                status: resolvedStatus,
                lockedByPlan,
                sourcePath: kodyRule?.sourcePath,
                centralizedConfig: kodyRule?.centralizedConfig,
                sourceAnchor: kodyRule?.sourceAnchor,
                repositoryId: kodyRule?.repositoryId,
                sourceRepositoryId: kodyRule?.sourceRepositoryId,
                lastContentHash: kodyRule?.lastContentHash,
                directoryId: kodyRule?.directoryId,
                examples: kodyRule?.examples,
                // Issue #1826. `createOrUpdate` maps every field of a NEW rule
                // explicitly, so a field missing from either literal is
                // silently dropped at birth and again on the next edit that
                // rebuilds the rule. The DTO does not declare `contextNeed`
                // (backend-first: no form field), but the internal write paths
                // — MCP, library import, the sync flows — hand this method
                // plain rule objects that can carry an author's value.
                contextNeed: (kodyRule as Partial<IKodyRule>)?.contextNeed,
                // Same reason, same failure mode: dropping the inferred
                // language scope here would un-narrow the rule at the next
                // edit and nothing anywhere would say so.
                fileScope: (kodyRule as Partial<IKodyRule>)?.fileScope,
                compileAttempt: (kodyRule as Partial<IKodyRule>)
                    ?.compileAttempt,
                origin: kodyRule?.origin ?? KodyRulesOrigin.MANUAL,
                conversationSource: (kodyRule as Partial<IKodyRule>)
                    ?.conversationSource,
                scope: kodyRule?.scope ?? KodyRulesScope.FILE,
                inheritance: {
                    inheritable: kodyRule?.inheritance?.inheritable ?? true,
                    exclude: kodyRule?.inheritance?.exclude ?? [],
                    include: kodyRule?.inheritance?.include ?? [],
                },
                requestType: kodyRule?.requestType,
                targetRuleUuid: kodyRule?.targetRuleUuid,
                resolvedAt: kodyRule?.resolvedAt,
                resolvedBy: kodyRule?.resolvedBy,
                pinnedSync: kodyRule?.pinnedSync,
                createdAt: new Date(),
                updatedAt: new Date(),
            };

            const newKodyRules = await this.create({
                organizationId: organizationAndTeamData.organizationId,
                rules: [newRule],
            });

            if (!newKodyRules) {
                throw new Error(
                    'Could not create new Kody rules for organization',
                );
            }

            this.eventEmitter.emit(AuditLogEvents.KODY_RULES, {
                organizationAndTeamData,
                userInfo,
                actionType:
                    newRule.origin === KodyRulesOrigin.LIBRARY
                        ? ActionType.CLONE
                        : ActionType.CREATE,
                repository: { id: newRule.repositoryId },
                oldRule: undefined,
                newRule: newRule,
                ruleTitle: newRule.title,
            });

            await this.ensureRepositoryCodeReviewConfig(
                organizationAndTeamData,
                newRule,
            );

            this.scheduleSummaryGeneration(organizationAndTeamData, newRule);

            return newKodyRules.rules[0];
        }

        // If there is no UUID, it is a new rule
        if (!kodyRule.uuid) {
            // Count ACTIVE only, matching the `/limits` endpoint
            // (getRulesLimitStatus → countRules(ACTIVE)). Counting
            // `!== DELETED` also counts PAUSED/PENDING rules the UI never
            // shows against the quota, so the UI says "add away" while this
            // gate rejects. Paused/pending rules aren't enforced and don't
            // consume plan quota. The +1 is conditional: a rule created
            // already paused/pending doesn't add to the active count.
            const activeRulesCount = (existing.rules ?? []).filter(
                (r) => r.status === KodyRulesStatus.ACTIVE,
            ).length;
            const { status: resolvedStatus, lockedByPlan } =
                await this.resolveStatusWithinPlanLimit(
                    organizationAndTeamData,
                    kodyRule.status ?? KodyRulesStatus.ACTIVE,
                    activeRulesCount + (newRuleCountsTowardQuota ? 1 : 0),
                );

            const newRule: IKodyRule = {
                uuid: v4(),
                type: kodyRule.type,
                title: kodyRule.title,
                rule: kodyRule.rule,
                path: kodyRule.path,
                sourcePath: kodyRule.sourcePath,
                centralizedConfig: kodyRule.centralizedConfig,
                sourceAnchor: kodyRule.sourceAnchor,
                severity: kodyRule.severity?.toLowerCase(),
                status: resolvedStatus,
                lockedByPlan,
                repositoryId: kodyRule?.repositoryId,
                sourceRepositoryId: kodyRule?.sourceRepositoryId,
                lastContentHash: kodyRule?.lastContentHash,
                directoryId: kodyRule?.directoryId,
                examples: kodyRule?.examples,
                // Issue #1826. `createOrUpdate` maps every field of a NEW rule
                // explicitly, so a field missing from either literal is
                // silently dropped at birth and again on the next edit that
                // rebuilds the rule. The DTO does not declare `contextNeed`
                // (backend-first: no form field), but the internal write paths
                // — MCP, library import, the sync flows — hand this method
                // plain rule objects that can carry an author's value.
                contextNeed: (kodyRule as Partial<IKodyRule>)?.contextNeed,
                // Same reason, same failure mode: dropping the inferred
                // language scope here would un-narrow the rule at the next
                // edit and nothing anywhere would say so.
                fileScope: (kodyRule as Partial<IKodyRule>)?.fileScope,
                compileAttempt: (kodyRule as Partial<IKodyRule>)
                    ?.compileAttempt,
                origin: kodyRule?.origin ?? KodyRulesOrigin.MANUAL,
                conversationSource: (kodyRule as Partial<IKodyRule>)
                    ?.conversationSource,
                scope: kodyRule?.scope ?? KodyRulesScope.FILE,
                inheritance: {
                    inheritable: kodyRule?.inheritance?.inheritable ?? true,
                    exclude: kodyRule?.inheritance?.exclude ?? [],
                    include: kodyRule?.inheritance?.include ?? [],
                },
                requestType: kodyRule?.requestType,
                targetRuleUuid: kodyRule?.targetRuleUuid,
                resolvedAt: kodyRule?.resolvedAt,
                resolvedBy: kodyRule?.resolvedBy,
                pinnedSync: kodyRule?.pinnedSync,
                createdAt: new Date(),
                updatedAt: new Date(),
            };

            const updatedKodyRules = await this.addRule(existing.uuid, newRule);

            if (!updatedKodyRules) {
                throw new Error('Could not add new rule');
            }

            this.eventEmitter.emit(AuditLogEvents.KODY_RULES, {
                organizationAndTeamData,
                userInfo,
                actionType:
                    newRule.origin === KodyRulesOrigin.LIBRARY
                        ? ActionType.CLONE
                        : ActionType.CREATE,
                repository: { id: newRule.repositoryId },
                directory: { id: newRule.directoryId },
                oldRule: undefined,
                newRule: newRule,
                ruleTitle: newRule.title,
            });

            await this.ensureRepositoryCodeReviewConfig(
                organizationAndTeamData,
                newRule,
            );

            this.scheduleSummaryGeneration(organizationAndTeamData, newRule);

            return updatedKodyRules.rules.find(
                (rule) => rule.uuid === newRule.uuid,
            );
        }

        // If there is a UUID, it is an update
        const existingRule = existing?.rules?.find(
            (rule) => rule.uuid === kodyRule.uuid,
        );

        if (!existingRule) {
            throw new NotFoundException('Rule not found');
        }

        // When unpausing (changing from non-ACTIVE to ACTIVE), re-check the
        // free-plan quota so the user can't bypass the 10-rule limit by
        // pausing and creating new rules — if the org is still over quota,
        // the rule stays PAUSED (lockedByPlan) instead of reactivating.
        let statusOverride: Partial<
            Pick<
                IKodyRule,
                | 'status'
                | 'lockedByPlan'
                | 'autoPause'
                | 'lastAutoPause'
                | 'resumedAt'
            >
        > = {};

        if (
            kodyRule.status === KodyRulesStatus.ACTIVE &&
            existingRule.status !== KodyRulesStatus.ACTIVE
        ) {
            const activeRulesCount = (existing.rules ?? []).filter(
                (r) => r.status === KodyRulesStatus.ACTIVE,
            ).length;
            const resolved = await this.resolveStatusWithinPlanLimit(
                organizationAndTeamData,
                KodyRulesStatus.ACTIVE,
                activeRulesCount + 1,
            );
            // A resume the plan limit refused leaves the rule paused, so the
            // auto-pause and its reason stay.
            statusOverride =
                resolved.status === KodyRulesStatus.ACTIVE
                    ? { ...resolved, ...this.resumeFields(existingRule) }
                    : resolved;
        } else if (
            kodyRule.status !== undefined &&
            kodyRule.status !== KodyRulesStatus.ACTIVE
        ) {
            // Any explicit non-ACTIVE transition (manual pause, reject,
            // delete) is user-initiated, not a plan lock.
            statusOverride = { status: kodyRule.status, lockedByPlan: false };
        }

        // Normalize severity on the way in (create/addRule already do this);
        // otherwise an update could persist a mixed-case severity that only
        // looks consistent because find() lower-cases on read.
        const mergedSeverity = (
            kodyRule.severity ?? existingRule.severity
        )?.toLowerCase();

        const detectorPatch = detectorEligibilityPatch(existingRule, kodyRule);
        const updatedRule = {
            ...existingRule,
            ...kodyRule,
            ...detectorPatch,
            ...statusOverride,
            ...(mergedSeverity ? { severity: mergedSeverity } : {}),
            centralizedConfig: keepCentralizedSource(
                existingRule.centralizedConfig,
                kodyRule.centralizedConfig ?? existingRule.centralizedConfig,
            ),
            updatedAt: new Date(),
        };

        // The spread above carries the OLD summary. If the rule text changed
        // it is stale (would also fail the sourceHash guard at review time):
        // drop it — this also covers a long rule edited down to a short one,
        // which must not keep a summary of its former long text. A long new
        // text gets a fresh summary scheduled below.
        const ruleTextChanged =
            kodyRule.rule !== undefined && kodyRule.rule !== existingRule.rule;
        // Examples gate the atom detectors (atoms sourceHash covers them), so
        // an examples-only edit invalidates the DECOMPOSITION — but not the
        // summary, whose hash covers the rule text alone and stays valid as
        // the fallback while fresh atoms are regenerated.
        const examplesChanged =
            kodyRule.examples !== undefined &&
            JSON.stringify(kodyRule.examples) !==
                JSON.stringify(existingRule.examples);
        // A legacy CLI attempt can only be verified against the original key
        // order. Translate a matching marker before the edit discards that order.
        if (
            examplesChanged &&
            compileAttemptIsCurrent({
                title: existingRule.title,
                rule: existingRule.rule,
                examples: existingRule.examples,
                compileAttempt: updatedRule.compileAttempt,
            })
        ) {
            updatedRule.compileAttempt = {
                ...updatedRule.compileAttempt,
                sourceHash: ruleCompileHash(existingRule),
            };
        }
        if (ruleTextChanged) {
            delete (updatedRule as Partial<IKodyRule>).summary;
            delete (updatedRule as Partial<IKodyRule>).atoms;
        } else if (examplesChanged) {
            delete (updatedRule as Partial<IKodyRule>).atoms;
        }

        const updatedKodyRules = await this.updateRule(
            existing.uuid,
            kodyRule.uuid,
            changedRuleFields(existingRule, updatedRule, detectorPatch),
        );

        if (!updatedKodyRules) {
            throw new Error('Could not update rule');
        }
        const savedRule = updatedKodyRules.rules.find(
            (rule) => rule.uuid === kodyRule.uuid,
        );

        if (statusOverride.resumedAt) {
            await this.closeAutoPauseRecord(
                organizationAndTeamData.organizationId,
                existingRule,
                statusOverride.resumedAt,
                userInfo,
            );
        }

        if (ruleTextChanged || examplesChanged) {
            this.scheduleSummaryGeneration(
                organizationAndTeamData,
                updatedRule,
            );
        }

        this.eventEmitter.emit(AuditLogEvents.KODY_RULES, {
            organizationAndTeamData,
            userInfo: userInfo || {
                userId: 'kody-system',
                userEmail: 'kody@kodus.io',
            },
            actionType: ActionType.EDIT,
            repository: { id: updatedRule.repositoryId },
            directory: { id: updatedRule.directoryId },
            oldRule: existingRule,
            newRule: savedRule,
            ruleTitle: updatedRule.title,
        });

        return savedRule;
    }

    private async ensureRepositoryCodeReviewConfig(
        organizationAndTeamData: OrganizationAndTeamData,
        rule: Partial<IKodyRule>,
    ): Promise<void> {
        if (
            rule.origin === KodyRulesOrigin.MANUAL ||
            rule.origin === KodyRulesOrigin.ONBOARDING_REPO_ANALYSIS ||
            !rule.repositoryId ||
            rule.repositoryId === 'global'
        ) {
            return;
        }

        let parametersService: IParametersService;
        let integrationConfigService: IIntegrationConfigService;
        try {
            parametersService = this.moduleRef.get(PARAMETERS_SERVICE_TOKEN, {
                strict: false,
            });
            integrationConfigService = this.moduleRef.get(
                INTEGRATION_CONFIG_SERVICE_TOKEN,
                { strict: false },
            );
        } catch {
            return;
        }

        try {
            const codeReviewConfig = await parametersService.findByKey(
                ParametersKey.CODE_REVIEW_CONFIG,
                organizationAndTeamData,
            );

            let repositoryName = rule.repositoryId;
            try {
                const repos =
                    await integrationConfigService.findIntegrationConfigFormatted<
                        ICodeRepository[]
                    >(
                        IntegrationConfigKey.REPOSITORIES,
                        organizationAndTeamData,
                    );

                const matched = repos?.find((r) => r.id === rule.repositoryId);
                if (matched?.name) {
                    repositoryName = matched.name;
                }
            } catch {
                // fallback: use repositoryId as name
            }

            const newRepo: RepositoryCodeReviewConfig = {
                id: rule.repositoryId,
                name: repositoryName,
                isSelected: true,
                configs: {},
            };

            if (!codeReviewConfig?.configValue) {
                const configValue: CodeReviewParameter = {
                    id: 'global',
                    name: 'Global',
                    isSelected: true,
                    configs: {},
                    repositories: [newRepo],
                };

                await parametersService.createOrUpdateConfig(
                    ParametersKey.CODE_REVIEW_CONFIG,
                    configValue,
                    organizationAndTeamData,
                );

                return;
            }

            const configValue =
                codeReviewConfig.configValue as CodeReviewParameter;
            const repositories = configValue.repositories || [];

            if (repositories.some((r) => r.id === rule.repositoryId)) {
                return;
            }

            const updatedConfigValue: CodeReviewParameter = {
                ...configValue,
                repositories: [...repositories, newRepo],
            };

            await parametersService.createOrUpdateConfig(
                ParametersKey.CODE_REVIEW_CONFIG,
                updatedConfigValue,
                organizationAndTeamData,
            );
        } catch (error) {
            this.logger.error({
                message:
                    'Failed to auto-create repository config for auto-generated rule',
                context: KodyRulesService.name,
                error,
                metadata: {
                    repositoryId: rule.repositoryId,
                    ruleId: rule.uuid,
                    ruleOrigin: rule.origin,
                    organizationAndTeamData,
                },
            });
        }
    }

    async updateRuleReferences(
        organizationId: string,
        ruleId: string,
        references: {
            contextReferenceId?: string | null;
            // Todos os outros campos de referência foram movidos para Context OS
        },
    ): Promise<IKodyRule | null> {
        this.logger.log({
            message: 'KodyRulesService.updateRuleReferences called',
            context: KodyRulesService.name,
            metadata: {
                organizationId,
                ruleId,
                contextReferenceId: references.contextReferenceId,
                strategy: 'context-os-only', // Todos os campos de referência ficam no Context OS
            },
        });

        return this.updateSingleRuleFields(organizationId, ruleId, {
            contextReferenceId: references.contextReferenceId,
            // Todos os outros campos de referência foram movidos para Context OS
            updatedAt: new Date(),
        });
    }

    /**
     * Writes only `fields` on one rule and returns that rule, without loading
     * the organization's document (see the repository's
     * updateRuleFieldsByOrganization for why). Undefined fields are skipped,
     * `null` is written; a missing organization or rule throws the same
     * NotFoundException the read-then-write did. Unlike that path, the
     * rule's other fields are not written back as read, so a concurrent edit
     * of them is no longer overwritten.
     */
    private async updateSingleRuleFields(
        organizationId: string,
        ruleId: string,
        fields: Partial<IKodyRule>,
        expectedInput?: KodyRuleCompileInput,
    ): Promise<IKodyRule | null> {
        if (expectedInput) {
            const saved =
                await this.kodyRulesRepository.updateRuleFieldsByOrganization(
                    organizationId,
                    ruleId,
                    fields,
                    expectedInput,
                );
            return saved as IKodyRule | null;
        }
        const updated =
            await this.kodyRulesRepository.updateRuleFieldsByOrganization(
                organizationId,
                ruleId,
                fields,
            );

        if (updated) {
            return updated as IKodyRule;
        }

        // Nothing matched: report why, in the order the read-then-write did.
        const organizationHasRules =
            await this.kodyRulesRepository.existsForOrganization(
                organizationId,
            );
        if (!organizationHasRules) {
            throw new NotFoundException(
                'Kody rules not found for organization',
            );
        }
        throw new NotFoundException('Rule not found');
    }

    async updateRuleDetector(
        organizationId: string,
        ruleId: string,
        detector: IKodyRuleDetector | null,
        expectedInput?: KodyRuleCompileInput,
    ): Promise<IKodyRule | null> {
        return this.updateSingleRuleFields(
            organizationId,
            ruleId,
            {
                // Pass `null` through as-is: the repository skips only `undefined`,
                // so `detector: null` writes `$set rules.$.detector = null` and
                // clears a stale detector. `?? undefined` here would silently no-op
                // the clear and leave the old regex firing forever.
                detector: detector,
                updatedAt: new Date(),
            },
            expectedInput,
        );
    }

    /**
     * Flag a rule whose `.kody/rules` file stopped parsing as a template, or
     * clear the flag with `null`. Only the flag changes: the rule keeps its
     * text and status, so a broken edit never turns off what the team wrote.
     */
    async updateRuleSourceFileIssue(
        organizationId: string,
        ruleId: string,
        issue: KodyRuleSourceFileIssue | null,
    ): Promise<IKodyRule | null> {
        const existing = await this.findByOrganizationId(organizationId);
        const existingRule = existing?.rules?.find((r) => r.uuid === ruleId);
        if (!existing || !existingRule) {
            throw new NotFoundException('Rule not found');
        }

        const updatedKodyRules = await this.updateRule(existing.uuid, ruleId, {
            ...existingRule,
            // `null` passes through: updateRule skips only `undefined`.
            sourceFileIssue: issue,
        } as IKodyRule);

        if (!updatedKodyRules) {
            this.logger.error({
                message: 'Could not update rule source file issue',
                error: new Error('Could not update rule source file issue'),
                context: KodyRulesService.name,
                metadata: { organizationId, ruleId, issue },
            });
            return null;
        }

        return (
            (updatedKodyRules.rules.find((r) => r.uuid === ruleId) as
                IKodyRule | undefined) ?? null
        );
    }

    /**
     * Write the rule's declared context need (issue #1826).
     *
     * Same shape as `updateRuleDetector`, including the deliberate `null`
     * pass-through that clears a stale value, plus one extra rule: an
     * author-sourced need is never overwritten by an inferred one (KRC-11).
     * The compiler guesses about the customer's rule; the customer does not.
     */
    async updateRuleContextNeed(
        organizationId: string,
        ruleId: string,
        contextNeed: IKodyRuleContextNeed | null,
        expectedInput?: KodyRuleCompileInput,
    ): Promise<IKodyRule | null> {
        if (expectedInput) {
            return this.updateSingleRuleFields(
                organizationId,
                ruleId,
                { contextNeed, updatedAt: new Date() },
                expectedInput,
            );
        }
        const existing = await this.findByOrganizationId(organizationId);
        if (!existing) {
            throw new NotFoundException(
                'Kody rules not found for organization',
            );
        }

        const existingRule = existing.rules?.find((r) => r.uuid === ruleId);
        if (!existingRule) {
            throw new NotFoundException('Rule not found');
        }

        if (
            existingRule.contextNeed?.source === 'author' &&
            contextNeed?.source !== 'author'
        ) {
            return existingRule as IKodyRule;
        }

        // The compiler saves context and scope concurrently. Only $set this
        // field so the earlier read cannot restore a stale scope.
        const updatedKodyRules = await this.updateRule(existing.uuid, ruleId, {
            contextNeed,
            updatedAt: new Date(),
        });

        if (!updatedKodyRules) {
            this.logger.error({
                message: 'Could not update rule context need',
                error: new Error('Could not update rule context need'),
                context: KodyRulesService.name,
                metadata: { organizationId, ruleId },
            });
            throw new Error('Could not update rule context need');
        }

        const updated = updatedKodyRules.rules.find((r) => r.uuid === ruleId);
        return updated ? (updated as IKodyRule) : null;
    }

    /**
     * Write the rule's inferred language scope (issue #1826).
     *
     * Same contract as `updateRuleContextNeed`: `null` passes through to clear
     * a stale value, and an author-sourced scope is never overwritten by an
     * inferred one. Kept as its own method rather than folded into that one
     * because the two are independent — a rule can go stale on its scope while
     * its context need is still correct, and vice versa.
     */
    async updateRuleFileScope(
        organizationId: string,
        ruleId: string,
        fileScope: IKodyRuleFileScope | null,
        expectedInput?: KodyRuleCompileInput,
    ): Promise<IKodyRule | null> {
        if (expectedInput) {
            return this.updateSingleRuleFields(
                organizationId,
                ruleId,
                { fileScope, updatedAt: new Date() },
                expectedInput,
            );
        }
        const existing = await this.findByOrganizationId(organizationId);
        if (!existing) {
            throw new NotFoundException(
                'Kody rules not found for organization',
            );
        }

        const existingRule = existing.rules?.find((r) => r.uuid === ruleId);
        if (!existingRule) {
            throw new NotFoundException('Rule not found');
        }

        if (
            existingRule.fileScope?.source === 'author' &&
            fileScope?.source !== 'author'
        ) {
            return existingRule as IKodyRule;
        }

        const updatedKodyRules = await this.updateRule(existing.uuid, ruleId, {
            fileScope,
            updatedAt: new Date(),
        });

        if (!updatedKodyRules) {
            this.logger.error({
                message: 'Could not update rule file scope',
                error: new Error('Could not update rule file scope'),
                context: KodyRulesService.name,
                metadata: { organizationId, ruleId },
            });
            throw new Error('Could not update rule file scope');
        }

        const updatedFileScopeRule = updatedKodyRules.rules.find(
            (r) => r.uuid === ruleId,
        );
        return updatedFileScopeRule
            ? (updatedFileScopeRule as IKodyRule)
            : null;
    }

    /**
     * Record a compiler attempt. Simpler than its two siblings on purpose:
     * there is no author-owned variant to protect, because an attempt is a fact
     * about what the system did, not a preference about the rule. `null` clears
     * it and forces a recompile on the next sweep.
     */
    async updateRuleCompileAttempt(
        organizationId: string,
        ruleId: string,
        compileAttempt: IKodyRuleCompileAttempt | null,
        expectedInput?: KodyRuleCompileInput,
    ): Promise<IKodyRule | null> {
        return this.updateSingleRuleFields(
            organizationId,
            ruleId,
            {
                compileAttempt: compileAttempt,
                updatedAt: new Date(),
            },
            expectedInput,
        );
    }

    async updateRuleWithLogging(
        organizationAndTeamData: OrganizationAndTeamData,
        kodyRule: CreateKodyRuleDto,
        userInfo?: UserInfo,
    ): Promise<Partial<IKodyRule> | IKodyRule | null> {
        const existing = await this.findByOrganizationId(
            organizationAndTeamData.organizationId,
        );

        if (!existing) {
            throw new NotFoundException('Organization rules not found');
        }

        const existingRule = existing.rules.find(
            (rule) => rule.uuid === kodyRule.uuid,
        );

        if (!existingRule) {
            throw new NotFoundException('Rule not found');
        }

        // Normalize severity on the way in (create/addRule already do this);
        // otherwise an update could persist a mixed-case severity that only
        // looks consistent because find() lower-cases on read.
        const mergedSeverity = (
            kodyRule.severity ?? existingRule.severity
        )?.toLowerCase();

        const detectorPatch = detectorEligibilityPatch(existingRule, kodyRule);
        // The MCP update tool reactivates through here.
        const resume =
            kodyRule.status === KodyRulesStatus.ACTIVE &&
            existingRule.status !== KodyRulesStatus.ACTIVE
                ? this.resumeFields(existingRule)
                : undefined;
        const updatedRule = {
            ...existingRule,
            ...kodyRule,
            ...detectorPatch,
            ...resume,
            ...(mergedSeverity ? { severity: mergedSeverity } : {}),
            updatedAt: new Date(),
        };

        // Same stale-summary treatment as createOrUpdate: text changed →
        // drop the carried-over summary and schedule a fresh one below.
        const ruleTextChanged =
            kodyRule.rule !== undefined && kodyRule.rule !== existingRule.rule;
        // Examples gate the atom detectors (atoms sourceHash covers them), so
        // an examples-only edit invalidates the DECOMPOSITION — but not the
        // summary, whose hash covers the rule text alone and stays valid as
        // the fallback while fresh atoms are regenerated.
        const examplesChanged =
            kodyRule.examples !== undefined &&
            JSON.stringify(kodyRule.examples) !==
                JSON.stringify(existingRule.examples);
        if (ruleTextChanged) {
            delete (updatedRule as Partial<IKodyRule>).summary;
            delete (updatedRule as Partial<IKodyRule>).atoms;
        } else if (examplesChanged) {
            delete (updatedRule as Partial<IKodyRule>).atoms;
        }

        const updatedKodyRules = await this.updateRule(
            existing.uuid,
            kodyRule.uuid,
            changedRuleFields(existingRule, updatedRule, detectorPatch),
        );

        if (!updatedKodyRules) {
            throw new Error('Could not update rule');
        }
        const savedRule = updatedKodyRules.rules.find(
            (rule) => rule.uuid === kodyRule.uuid,
        );

        if (resume?.resumedAt) {
            await this.closeAutoPauseRecord(
                organizationAndTeamData.organizationId,
                existingRule,
                resume.resumedAt,
                userInfo,
            );
        }

        if (ruleTextChanged || examplesChanged) {
            this.scheduleSummaryGeneration(
                organizationAndTeamData,
                updatedRule,
            );
        }

        this.eventEmitter.emit(AuditLogEvents.KODY_RULES, {
            organizationAndTeamData,
            userInfo: userInfo || {
                userId: 'kody-system',
                userEmail: 'kody@kodus.io',
            },
            actionType: ActionType.EDIT,
            repository: { id: updatedRule.repositoryId },
            directory: { id: updatedRule.directoryId },
            oldRule: existingRule,
            newRule: savedRule,
            ruleTitle: updatedRule.title,
        });

        return savedRule;
    }

    async deleteRule(uuid: string, ruleId: string): Promise<boolean> {
        return this.kodyRulesRepository.deleteRule(uuid, ruleId);
    }

    async updateRulesStatusByFilter(
        organizationId: string,
        repositoryId: string,
        directoryId?: string,
        newStatus: KodyRulesStatus = KodyRulesStatus.DELETED,
    ): Promise<KodyRulesEntity | null> {
        try {
            const result =
                await this.kodyRulesRepository.updateRulesStatusByFilter(
                    organizationId,
                    repositoryId,
                    directoryId,
                    newStatus,
                );

            if (result) {
                this.logger.log({
                    message: 'Kody rules status updated successfully by filter',
                    context: KodyRulesService.name,
                    metadata: {
                        organizationId,
                        repositoryId,
                        directoryId,
                        newStatus,
                    },
                });
            }

            return result;
        } catch (error) {
            this.logger.error({
                message: 'Error updating Kody rules status by filter',
                context: KodyRulesService.name,
                error: error,
                metadata: {
                    organizationId,
                    repositoryId,
                    directoryId,
                    newStatus,
                },
            });
            throw error;
        }
    }

    async deleteRuleLogically(
        organizationId: string,
        ruleId: string,
    ): Promise<boolean> {
        return this.kodyRulesRepository.deleteRuleLogically(
            organizationId,
            ruleId,
        );
    }

    async deleteRuleWithLogging(
        organizationAndTeamData: OrganizationAndTeamData,
        ruleId: string,
        userInfo: UserInfo,
    ): Promise<boolean> {
        try {
            // The audit entry needs the rule, not the organization's whole
            // rules document: reading that once per deleted rule made a sync
            // that removed 154 rules read the document 154 times.
            const deletedRule = await this.findById(
                ruleId,
                organizationAndTeamData.organizationId,
            );
            if (!deletedRule) {
                return false;
            }

            const deleted = await this.deleteRuleLogically(
                organizationAndTeamData.organizationId,
                ruleId,
            );

            this.eventEmitter.emit(AuditLogEvents.KODY_RULES, {
                organizationAndTeamData,
                userInfo,
                actionType: ActionType.DELETE,
                repository: { id: deletedRule.repositoryId },
                oldRule: deletedRule,
                newRule: undefined,
                ruleTitle: deletedRule.title,
            });

            return deleted;
        } catch (error) {
            this.logger.error({
                message: 'Error deleting rule with logging',
                error: error,
                context: KodyRulesService.name,
                metadata: {
                    ...organizationAndTeamData,
                    ruleId,
                    userInfo,
                },
            });
            throw error;
        }
    }

    /**
     * Resolves the status a rule should actually land in, given the free
     * plan's active-rule quota. Rather than rejecting the request outright,
     * a rule that would push the org over the quota is created/reactivated
     * as `PAUSED` with `lockedByPlan: true` — same "value-forward" pattern
     * as MCP plugins beyond their cap: it's created, just not enforced,
     * and the web UI shows it as Locked with an upgrade CTA instead of
     * making it vanish or hard-blocking the action.
     *
     * Only meaningful when `requestedStatus` is ACTIVE — anything else
     * (paused/pending/rejected/deleted) never consumes quota and passes
     * through unchanged.
     */
    private async resolveStatusWithinPlanLimit(
        organizationAndTeamData: OrganizationAndTeamData,
        requestedStatus: KodyRulesStatus,
        totalRulesAfterOperation: number,
    ): Promise<{ status: KodyRulesStatus; lockedByPlan: boolean }> {
        if (
            requestedStatus !== KodyRulesStatus.ACTIVE ||
            !organizationAndTeamData?.organizationId
        ) {
            return { status: requestedStatus, lockedByPlan: false };
        }

        try {
            const withinLimit =
                await this.kodyRulesValidationService.validateRulesLimit(
                    organizationAndTeamData,
                    totalRulesAfterOperation,
                );

            if (withinLimit) {
                return { status: KodyRulesStatus.ACTIVE, lockedByPlan: false };
            }
        } catch (error) {
            this.logger.error({
                message:
                    'Error validating Kody Rules limit - locking rule for safety',
                error: error,
                context: KodyRulesService.name,
                metadata: {
                    organizationAndTeamData,
                    totalRulesAfterOperation,
                },
            });
            // Fail closed: same outcome as hitting the cap, but the rule
            // still gets created/reactivated instead of the request erroring.
        }

        return { status: KodyRulesStatus.PAUSED, lockedByPlan: true };
    }

    private addLanguageToRule(
        kodyRule: LibraryKodyRule,
        language: ProgrammingLanguage,
    ): LibraryKodyRule & { language: ProgrammingLanguage } {
        // Returns only the necessary fields
        return {
            uuid: kodyRule.uuid,
            title: kodyRule.title,
            rule: kodyRule.rule,
            why_is_this_important: kodyRule.why_is_this_important,
            severity: kodyRule.severity,
            tags: kodyRule.tags,
            examples: kodyRule.examples || [],
            language,
        };
    }

    async getLibraryKodyRules(
        filters?: KodyRuleFilters,
        userId?: string,
    ): Promise<LibraryKodyRule[]> {
        return this.getLibraryKodyRulesInternal(filters, userId, false);
    }

    async getLibraryKodyRulesWithFeedback(
        filters?: KodyRuleFilters,
        userId?: string,
    ): Promise<LibraryKodyRule[]> {
        return this.getLibraryKodyRulesInternal(filters, userId, true);
    }

    private async getLibraryKodyRulesInternal(
        filters?: KodyRuleFilters,
        userId?: string,
        includeFeedback: boolean = false,
    ): Promise<LibraryKodyRule[]> {
        try {
            // Nova estrutura é um array direto
            if (!Array.isArray(libraryKodyRules)) {
                return [];
            }

            const validRules = libraryKodyRules
                .filter(
                    (rule) => rule && typeof rule === 'object' && rule.title,
                )
                .map((rule: any) => {
                    return {
                        ...rule,
                        buckets: rule.buckets || [],
                        type: KodyRulesType.STANDARD,
                    };
                });

            // Aplica filtros se houver
            let filteredRules = validRules;
            if (filters) {
                filteredRules = validRules.filter((rule) => {
                    // Filtro por título
                    if (
                        filters.title &&
                        !rule.title
                            .toLowerCase()
                            .includes(filters.title.toLowerCase())
                    ) {
                        return false;
                    }

                    // Filtro por severidade
                    if (
                        filters.severity &&
                        rule.severity?.toLowerCase() !==
                            filters.severity?.toLowerCase()
                    ) {
                        return false;
                    }

                    // Filtro por tags
                    if (filters.tags && filters.tags.length > 0) {
                        const ruleTags = rule.tags || [];
                        const hasMatchingTag = filters.tags.some((filterTag) =>
                            ruleTags.some((ruleTag) =>
                                ruleTag
                                    .toLowerCase()
                                    .includes(filterTag.toLowerCase()),
                            ),
                        );
                        if (!hasMatchingTag) {
                            return false;
                        }
                    }

                    // Filtro por linguagem
                    if (filters.language) {
                        const filterLanguage = String(
                            filters.language,
                        ).toLowerCase();
                        const ruleLanguage = String(
                            rule.language || '',
                        ).toLowerCase();

                        // Rules sem linguagem são consideradas "agnósticas" e passam no filtro
                        if (ruleLanguage && ruleLanguage !== filterLanguage) {
                            return false;
                        }
                    }

                    // Filtro por buckets
                    if (filters.buckets && filters.buckets.length > 0) {
                        const ruleBuckets = rule.buckets || [];
                        const hasMatchingBucket = filters.buckets.some(
                            (filterBucket) =>
                                ruleBuckets.includes(filterBucket),
                        );
                        if (!hasMatchingBucket) {
                            return false;
                        }
                    }

                    // Filtro por plug_and_play
                    if (
                        filters.plug_and_play !== undefined &&
                        filters.plug_and_play !== null
                    ) {
                        if (rule.plug_and_play !== filters.plug_and_play) {
                            return false;
                        }
                    }

                    return true;
                });
            }

            // Se deve incluir feedback, busca dados de feedback
            if (includeFeedback) {
                try {
                    const feedbackData =
                        await this.ruleLikeService.getAllRulesWithFeedback(
                            userId,
                        );

                    const feedbackMap = new Map(
                        feedbackData.map((f) => [f.ruleId, f]),
                    );

                    return filteredRules.map((rule) => {
                        const feedback = feedbackMap.get(rule.uuid);
                        return {
                            ...rule,
                            positiveCount: feedback?.positiveCount || 0,
                            negativeCount: feedback?.negativeCount || 0,
                            // Só inclui userFeedback se userId foi fornecido
                            userFeedback: userId
                                ? feedback?.userFeedback || null
                                : null,
                        };
                    });
                } catch (error) {
                    this.logger.error({
                        message: 'Error fetching feedback data',
                        error: error,
                        context: KodyRulesService.name,
                        metadata: {
                            userId,
                            includeFeedback,
                        },
                    });
                    // Se erro ao buscar feedback, retorna sem feedback
                    return filteredRules;
                }
            }

            return filteredRules;
        } catch (error) {
            this.logger.error({
                message: 'Error in getLibraryKodyRules',
                error: error,
                context: KodyRulesService.name,
                metadata: {
                    filters,
                    userId,
                    includeFeedback,
                },
            });
            return [];
        }
    }

    async getLibraryKodyRulesBuckets(): Promise<BucketInfo[]> {
        try {
            if (!Array.isArray(bucketsData)) {
                return [];
            }

            // Create a map of rule counts per bucket for better performance O(M+N)
            const bucketRuleCounts = libraryKodyRules.reduce(
                (acc, rule: LibraryKodyRule) => {
                    if (rule.buckets?.length) {
                        rule.buckets.forEach((bucketSlug: string) => {
                            acc.set(bucketSlug, (acc.get(bucketSlug) || 0) + 1);
                        });
                    }
                    return acc;
                },
                new Map<string, number>(),
            );

            const bucketsWithCount: BucketInfo[] = bucketsData.map(
                (bucket) => ({
                    slug: bucket.slug,
                    title: bucket.title,
                    description: bucket.description,
                    rulesCount: bucketRuleCounts.get(bucket.slug) || 0,
                }),
            );

            return bucketsWithCount;
        } catch (error) {
            this.logger.error({
                message: 'Error in getLibraryKodyRulesBuckets',
                error: error,
                context: KodyRulesService.name,
            });
            return [];
        }
    }

    async getRecommendedRulesBySuggestions(
        organizationAndTeamData: OrganizationAndTeamData,
        repositoryId: string,
        repoLanguage?: string,
    ): Promise<LibraryKodyRule[]> {
        try {
            const recentPRs =
                await this.pullRequestsRepository.findRecentByRepositoryId(
                    organizationAndTeamData.organizationId,
                    repositoryId,
                    10,
                );

            if (!recentPRs || recentPRs.length === 0) {
                this.logger.log({
                    message: 'No recent PRs found for recommendations',
                    context: KodyRulesService.name,
                    metadata: {
                        organizationId: organizationAndTeamData.organizationId,
                        repositoryId,
                    },
                });
                return [];
            }

            const allSuggestions = recentPRs
                .flatMap((pr) => {
                    const prObj = pr.toObject();
                    return (
                        prObj.files?.flatMap(
                            (file) =>
                                file.suggestions?.map((suggestion) => ({
                                    label: suggestion.label,
                                    severity: suggestion.severity,
                                    suggestionContent:
                                        suggestion.suggestionContent,
                                    oneSentenceSummary:
                                        suggestion.oneSentenceSummary,
                                })) || [],
                        ) || []
                    );
                })
                .filter(Boolean)
                .slice(0, 50);

            if (allSuggestions.length === 0) {
                this.logger.log({
                    message: 'No suggestions found in recent PRs',
                    context: KodyRulesService.name,
                    metadata: {
                        organizationId: organizationAndTeamData.organizationId,
                        repositoryId,
                    },
                });
                return [];
            }

            const filteredLibrary = (libraryKodyRules as LibraryKodyRule[])
                .filter((rule) => {
                    if (!repoLanguage)
                        return !rule.language || rule.language === '';
                    return (
                        !rule.language ||
                        rule.language === '' ||
                        rule.language === repoLanguage
                    );
                })
                .map((rule) => ({
                    uuid: rule.uuid,
                    title: rule.title,
                    rule: rule.rule,
                    buckets: rule.buckets,
                    severity: rule.severity,
                }));

            // Recommending rules is rule work: the ruleGeneration task;
            // non-v2/managed/BLOCKED → env default.
            const byokConfigValue =
                await this.permissionValidationService.resolveTaskSlot(
                    organizationAndTeamData,
                    LLM_TASK.ruleGeneration,
                );

            const mainRun = 'kodyRulesRecommendationFromSuggestions';

            const systemPrompt = `You are a code quality expert analyzing past code review suggestions to recommend relevant Kody Rules.

## What are Kody Rules?
Kody Rules are reusable code review guidelines that help enforce best practices. Each rule has:
- title: Short descriptive name
- rule: The guideline to follow
- buckets: Categories like "error-handling", "security-hardening", "maintainability"
- severity: low | medium | high | critical
- language: Programming language (empty = language-agnostic)

## Your Task
Analyze the provided code review suggestions and identify PATTERNS of issues.
Then recommend rules from the library that would help prevent these patterns.

## Important Guidelines
1. Look for RECURRING patterns, not one-off issues
2. Recommend rules that address the ROOT CAUSE, not symptoms
3. Prefer rules with higher severity (critical/high) when relevant
4. Maximum 7 recommendations
5. Each recommendation needs a clear reason explaining the pattern you identified

## Output Format
Return ONLY a JSON object (no markdown, no code fences):
{
  "recommendations": [
    {
      "uuid": "rule-uuid-from-library",
      "reason": "Pattern identified: X. This rule helps because Y.",
      "relevanceScore": 8
    }
  ]
}`;

            const userPrompt = `## Recent Code Review Suggestions (patterns to analyze):
${JSON.stringify(allSuggestions)}

## Available Rules Library (filtered by language):
${JSON.stringify(filteredLibrary)}

Analyze the suggestions and recommend the most relevant rules.`;

            const result = await LLM.run({
                byokConfig: byokConfigValue ?? undefined,
                schema: kodyRulesRecommendationSchema,
                system: systemPrompt,
                user: userPrompt,
                runName: `${KodyRulesService.name}::${mainRun}`,
                organizationId: organizationAndTeamData.organizationId,
                attrs: {
                    repositoryId,
                    suggestionsCount: allSuggestions.length,
                    libraryRulesCount: filteredLibrary.length,
                },
            });

            if (
                !result?.recommendations ||
                result.recommendations.length === 0
            ) {
                return [];
            }

            const recommendedUUIDs = result.recommendations.map((r) => r.uuid);
            const recommendedRules = (
                libraryKodyRules as LibraryKodyRule[]
            ).filter((rule) => recommendedUUIDs.includes(rule.uuid));

            return recommendedRules;
        } catch (error) {
            this.logger.error({
                message: 'Error in getRecommendedRulesBySuggestions',
                error: error,
                context: KodyRulesService.name,
                metadata: {
                    organizationId: organizationAndTeamData.organizationId,
                    repositoryId,
                },
            });
            return [];
        }
    }

    async createOrUpdateMemory(
        organizationAndTeamData: OrganizationAndTeamData,
        memory: IKodyRuleMemory,
        userInfo?: UserInfo,
    ): Promise<CreateOrUpdateMemoryResult | null> {
        try {
            const resolution = await this.resolveGeneratedMemoryAction(
                organizationAndTeamData,
                memory,
            );

            if (resolution?.action === 'skip' && resolution.existingMemory) {
                return {
                    rule: resolution.existingMemory,
                    action: 'skipped',
                    requiresApproval: false,
                    link: this.buildMemoryLink(
                        resolution.existingMemory.repositoryId,
                        resolution.existingMemory.uuid,
                        organizationAndTeamData.teamId,
                        resolution.existingMemory.status,
                    ),
                };
            }

            const memoryToPersist =
                resolution && resolution.action !== 'skip'
                    ? resolution.memoryToPersist
                    : memory;

            const requiresApproval =
                await this.shouldRequireApprovalForGeneratedMemory(
                    organizationAndTeamData,
                    memoryToPersist,
                );

            const targetMemory =
                resolution?.action === 'update'
                    ? resolution.targetMemory
                    : null;
            const isTargetUserOrigin = !isGeneratedKodyRuleOrigin(
                targetMemory?.origin,
            );
            const isTargetGeneratedNeedsApproval =
                isGeneratedKodyRuleOrigin(targetMemory?.origin) &&
                requiresApproval;

            if (
                targetMemory?.uuid &&
                (isTargetUserOrigin || isTargetGeneratedNeedsApproval)
            ) {
                return await this.createPendingRequest(
                    organizationAndTeamData,
                    memoryToPersist,
                    userInfo,
                    KodyRuleRequestType.UPDATE,
                    targetMemory.uuid,
                );
            }

            if (requiresApproval && !memoryToPersist.uuid) {
                return await this.createPendingRequest(
                    organizationAndTeamData,
                    memoryToPersist,
                    userInfo,
                    KodyRuleRequestType.CREATE,
                );
            }

            const operation =
                resolution?.action === 'update' ? 'update' : 'create';

            const { rule, linkOverride } =
                await this.createOrUpdateMemoryWithCentralizedRouting(
                    organizationAndTeamData,
                    memoryToPersist,
                    userInfo,
                    operation,
                    requiresApproval,
                );

            if (!rule) return null;

            const action =
                operation === 'update'
                    ? ('updated' as const)
                    : ('created' as const);

            return {
                rule,
                action,
                requiresApproval,
                link:
                    linkOverride ||
                    this.buildMemoryLink(
                        rule.repositoryId,
                        rule.uuid,
                        organizationAndTeamData.teamId,
                        rule.status,
                    ),
            };
        } catch (error) {
            this.logger.error({
                message: 'Error in createOrUpdateMemory',
                error: error,
                context: KodyRulesService.name,
                metadata: {
                    organizationAndTeamData,
                    memory,
                    userInfo,
                },
            });
            throw error;
        }
    }

    private async createOrUpdateMemoryWithCentralizedRouting(
        organizationAndTeamData: OrganizationAndTeamData,
        memory: IKodyRuleMemory,
        userInfo: UserInfo | undefined,
        operation: 'create' | 'update',
        requiresApproval: boolean,
    ): Promise<{
        rule: Partial<IKodyRule> | IKodyRule | null;
        linkOverride?: string;
    }> {
        const payload = {
            ...this.getBaseMemoryPayload(memory),
            status: requiresApproval
                ? KodyRulesStatus.PENDING
                : memory.status || KodyRulesStatus.ACTIVE,
        };

        const ccp = await this.resolveCentralizedConfigPrService();
        const memoryGroupFolderName = await ccp.resolveDirectoryGroupFolderName(
            organizationAndTeamData,
            payload.repositoryId,
            payload.directoryId,
        );
        const centralizedPr = await ccp.createMutationPullRequestIfEnabled(
            buildKodyRuleCentralizedMutationRequest({
                centralizedConfigPrService: ccp,
                organizationAndTeamData,
                repositoryId: payload.repositoryId,
                groupFolderName: memoryGroupFolderName ?? undefined,
                ruleContent: payload,
                ruleType: KodyRulesType.MEMORY,
                operation,
            }),
        );

        if (centralizedPr.mode !== 'centralized-pr') {
            const rule = await this.createOrUpdate(
                organizationAndTeamData,
                payload,
                userInfo,
            );

            return { rule };
        }

        const persistedPending =
            await this.persistMemoryCentralizedPendingStatus(
                organizationAndTeamData,
                payload,
                operation,
                userInfo,
            );

        return {
            rule: persistedPending || payload,
            linkOverride: centralizedPr.prUrl || '',
        };
    }

    private async persistMemoryCentralizedPendingStatus(
        organizationAndTeamData: OrganizationAndTeamData,
        memoryPayload: Partial<IKodyRule>,
        operation: 'create' | 'update',
        userInfo?: UserInfo,
    ): Promise<Partial<IKodyRule> | IKodyRule | null> {
        if (!memoryPayload.title || !memoryPayload.repositoryId) {
            return null;
        }

        const ccp = await this.resolveCentralizedConfigPrService();
        const repositoryFolder = await ccp.resolveRepositoryFolderName(
            organizationAndTeamData,
            memoryPayload.repositoryId,
        );

        const centralizedPath = buildKodyRuleCentralizedFilePath({
            centralizedConfigPrService: ccp,
            repositoryFolder,
            rulesDirectory: 'memories',
            ruleContent: memoryPayload,
        });

        if (operation === 'update' && !memoryPayload.uuid) {
            return null;
        }

        return this.createOrUpdate(
            organizationAndTeamData,
            {
                ...(memoryPayload as CreateKodyRuleDto),
                type: KodyRulesType.MEMORY,
                centralizedConfig: {
                    path: centralizedPath,
                    status:
                        operation === 'create'
                            ? KodyRuleCentralizedStatus.PENDING_ADD
                            : KodyRuleCentralizedStatus.PENDING_EDIT,
                },
            },
            userInfo,
        );
    }

    private async shouldRequireApprovalForGeneratedMemory(
        organizationAndTeamData: OrganizationAndTeamData,
        memory: IKodyRuleMemory,
    ): Promise<boolean> {
        if (
            !memory.origin ||
            !organizationAndTeamData?.organizationId ||
            !organizationAndTeamData?.teamId
        ) {
            return false;
        }

        try {
            const mergedConfig =
                await this.codeBaseConfigService.getSimpleConfig(
                    organizationAndTeamData,
                    {
                        repositoryId: memory.repositoryId,
                        directoryId: memory.directoryId,
                    },
                );

            return requiresKnowledgeApproval(
                mergedConfig.kodyKnowledgeApproval,
                memory.origin,
            );
        } catch (error) {
            this.logger.error({
                message:
                    'Error resolving kodyKnowledgeApproval, defaulting to active memories',
                error,
                context: KodyRulesService.name,
                metadata: {
                    organizationAndTeamData,
                    repositoryId: memory.repositoryId,
                    directoryId: memory.directoryId,
                },
            });
            return false;
        }
    }

    private async resolveGeneratedMemoryAction(
        organizationAndTeamData: OrganizationAndTeamData,
        memory: IKodyRuleMemory,
    ): Promise<
        | {
              action: 'create';
              memoryToPersist: IKodyRuleMemory;
          }
        | {
              action: 'skip';
              existingMemory: Partial<IKodyRule>;
          }
        | {
              action: 'update';
              memoryToPersist: IKodyRuleMemory;
              targetMemory: Partial<IKodyRule>;
          }
        | null
    > {
        if (!isGeneratedKodyRuleOrigin(memory.origin) || memory.uuid) {
            return null;
        }

        try {
            const entity = await this.findByOrganizationId(
                organizationAndTeamData.organizationId,
            );

            const existingMemories = (entity?.rules || []).filter(
                (rule) =>
                    rule.type === KodyRulesType.MEMORY &&
                    rule.status === KodyRulesStatus.ACTIVE,
            );

            if (!existingMemories.length) {
                return {
                    action: 'create',
                    memoryToPersist: memory,
                };
            }

            const result = await this.evaluateMemoryActionViaLLM(
                organizationAndTeamData,
                memory,
                existingMemories,
            );

            if (!result?.action || result.action === 'create') {
                return { action: 'create', memoryToPersist: memory };
            }

            const matchedMemory =
                existingMemories.find(
                    (m) => m.uuid === result.targetMemoryUuid,
                ) ||
                existingMemories.find((m) =>
                    this.isExactMemoryMatch(m, memory),
                );

            if (result.action === 'skip' && matchedMemory) {
                return { action: 'skip', existingMemory: matchedMemory };
            }

            if (result.action === 'update' && matchedMemory?.uuid) {
                return {
                    action: 'update',
                    memoryToPersist: {
                        ...memory,
                        uuid: matchedMemory.uuid,
                        title: result.updatedTitle?.trim() || memory.title,
                        rule: result.updatedRule?.trim() || memory.rule,
                    },
                    targetMemory: matchedMemory,
                };
            }

            return { action: 'create', memoryToPersist: memory };
        } catch (error) {
            this.logger.error({
                message:
                    'Error resolving generated memory action - defaulting to create',
                error,
                context: KodyRulesService.name,
                metadata: {
                    organizationAndTeamData,
                    memory,
                },
            });

            return {
                action: 'create',
                memoryToPersist: memory,
            };
        }
    }

    private async createPendingRequest(
        orgData: OrganizationAndTeamData,
        memory: IKodyRuleMemory,
        userInfo: UserInfo | undefined,
        requestType: KodyRuleRequestType,
        targetRuleUuid?: string,
    ): Promise<CreateOrUpdateMemoryResult | null> {
        const rule = await this.createOrUpdate(
            orgData,
            {
                ...this.getBaseMemoryPayload(memory),
                uuid: undefined,
                status: KodyRulesStatus.PENDING,
                requestType,
                targetRuleUuid,
            },
            userInfo,
        );

        return rule
            ? {
                  rule,
                  action: 'created',
                  requiresApproval: true,
                  link: this.buildMemoryLink(
                      rule.repositoryId,
                      rule.uuid,
                      orgData.teamId,
                      rule.status,
                  ),
              }
            : null;
    }

    private getBaseMemoryPayload(memory: IKodyRuleMemory) {
        return {
            ...memory,
            path: memory.path || null,
            origin: memory.origin ?? KodyRulesOrigin.MANUAL,
            severity: KodyRuleSeverity.MEDIUM,
            examples: [],
            inheritance: {
                inheritable: true,
                exclude: [],
                include: [],
            },
        };
    }

    private isExactMemoryMatch(
        existingMemory: Partial<IKodyRule>,
        incomingMemory: IKodyRuleMemory,
    ): boolean {
        return (
            this.normalizeMemoryText(existingMemory.title) ===
                this.normalizeMemoryText(incomingMemory.title) &&
            this.normalizeMemoryText(existingMemory.rule) ===
                this.normalizeMemoryText(incomingMemory.rule)
        );
    }

    private normalizeMemoryText(value?: string): string {
        return (value || '').toLowerCase().trim().replace(/\s+/g, ' ');
    }

    private async evaluateMemoryActionViaLLM(
        organizationAndTeamData: OrganizationAndTeamData,
        memory: IKodyRuleMemory,
        existingMemories: Partial<IKodyRule>[],
    ) {
        // A memory is a Kody Rule: resolving it is rule upkeep, the
        // ruleGeneration task; non-v2/managed/BLOCKED → env default.
        const byokConfigValue =
            await this.permissionValidationService.resolveTaskSlot(
                organizationAndTeamData,
                LLM_TASK.ruleGeneration,
            );
        const runName = 'kodyMemoryResolution';

        const incomingMemory = {
            title: memory.title,
            rule: memory.rule,
            repositoryId: memory.repositoryId,
            directoryId: memory.directoryId,
            path: memory.path || undefined,
        };

        const existingForPrompt = existingMemories.map((existingMemory) => ({
            uuid: existingMemory.uuid,
            title: existingMemory.title,
            rule: existingMemory.rule,
            repositoryId: existingMemory.repositoryId,
            directoryId: existingMemory.directoryId,
            path: existingMemory.path,
        }));

        const result = await LLM.run({
            byokConfig: byokConfigValue ?? undefined,
            schema: kodyMemoryResolutionSchema,
            system: prompt_kodyMemoryResolution_system(),
            user: prompt_kodyMemoryResolution_user({
                incomingMemory,
                existingMemories: existingForPrompt,
            }),
            runName,
            organizationId: organizationAndTeamData.organizationId,
            attrs: {
                existingMemoriesCount: existingMemories.length,
            },
        });

        return result;
    }

    async findMemories(
        organizationAndTeamData: OrganizationAndTeamData,
        filters?: FindMemoriesFilters,
    ): Promise<FindMemoriesResult[]> {
        try {
            const entity = await this.findByOrganizationId(
                organizationAndTeamData.organizationId,
            );

            if (!entity?.rules?.length) {
                return [];
            }

            const safeLimit = Math.min(Math.max(filters?.limit ?? 20, 1), 20);
            const normalizedKeywords = (filters?.keywords || [])
                .map((keyword) => keyword?.trim())
                .filter((keyword): keyword is string => Boolean(keyword));
            const normalizedPathFilter = filters?.path?.trim();

            const inheritedMemories =
                this.kodyRulesValidationService.getMemoryRulesForContext(
                    normalizedPathFilter || null,
                    entity.rules,
                    {
                        repositoryId: filters?.repositoryId,
                        directoryId: filters?.repositoryId
                            ? filters?.directoryId
                            : undefined,
                    },
                );

            const filteredMemories = inheritedMemories
                .filter((rule) =>
                    ruleAppliesToConnection(
                        rule,
                        organizationAndTeamData.integrationId,
                    ),
                )
                .filter((rule): rule is IKodyRule => {
                    if (normalizedKeywords.length === 0) {
                        return true;
                    }

                    const haystack = `${rule.title || ''} ${rule.rule || ''}`
                        .trim()
                        .toLowerCase();

                    if (!haystack) {
                        return false;
                    }

                    return normalizedKeywords.some((keyword) =>
                        haystack.includes(keyword.toLowerCase()),
                    );
                })
                .sort((a, b) => {
                    const aTime = a.createdAt
                        ? new Date(a.createdAt).getTime()
                        : 0;
                    const bTime = b.createdAt
                        ? new Date(b.createdAt).getTime()
                        : 0;

                    return bTime - aTime;
                })
                .slice(0, safeLimit)
                .map((memory) => ({
                    uuid: memory.uuid,
                    title: memory.title,
                    rule: memory.rule,
                    repositoryId: memory.repositoryId,
                    directoryId: memory.directoryId || undefined,
                    path: memory.path || undefined,
                    createdAt: memory.createdAt?.toISOString(),
                    link: this.buildMemoryLink(
                        memory.repositoryId,
                        memory.uuid,
                        organizationAndTeamData.teamId,
                        memory.status,
                    ),
                }));

            return filteredMemories;
        } catch (error) {
            this.logger.error({
                message: 'Error in findMemories',
                error,
                context: KodyRulesService.name,
                metadata: {
                    organizationAndTeamData,
                    filters,
                },
            });

            throw error;
        }
    }

    private buildMemoryLink(
        repositoryId: string | null | undefined,
        ruleId: string | undefined,
        teamId?: string,
        status?: KodyRulesStatus,
    ): string {
        return buildKodyRuleAppLink({
            repositoryId,
            ruleId,
            teamId,
            status,
            tab: 'memories',
        });
    }
}
