import { UserInfo } from '@libs/core/infrastructure/config/types/general/codeReviewSettingsLog.type';
import {
    BucketInfo,
    KodyRuleFilters,
    LibraryKodyRule,
} from '@libs/core/infrastructure/config/types/general/kodyRules.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { CreateKodyRuleDto } from '@libs/ee/kodyRules/dtos/create-kody-rule.dto';
import { KodyRulesEntity } from '../entities/kodyRules.entity';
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
    KodyRulesStatus,
} from '../interfaces/kodyRules.interface';
import { IKodyRulesRepository } from './kodyRules.repository.contract';

export const KODY_RULES_SERVICE_TOKEN = 'KODY_RULES_SERVICE_TOKEN';

export type MemoryCreationAction = 'created' | 'updated' | 'skipped';

export interface CreateOrUpdateMemoryResult {
    rule: Partial<IKodyRule> | IKodyRule;
    action: MemoryCreationAction;
    requiresApproval: boolean;
    link: string;
}

export interface IKodyRulesService extends IKodyRulesRepository {
    createOrUpdate(
        organizationAndTeamData: OrganizationAndTeamData,
        kodyRule: CreateKodyRuleDto,
        userInfo?: UserInfo,
    ): Promise<Partial<IKodyRule> | IKodyRule | null>;

    getLibraryKodyRules(
        filters?: KodyRuleFilters,
        userId?: string,
    ): Promise<LibraryKodyRule[]>;
    getLibraryKodyRulesWithFeedback(
        filters?: KodyRuleFilters,
        userId?: string,
    ): Promise<LibraryKodyRule[]>;

    getLibraryKodyRulesBuckets(): Promise<BucketInfo[]>;

    findRulesByDirectory(
        organizationId: string,
        repositoryId: string,
        directoryId: string,
    ): Promise<Partial<IKodyRule>[]>;
    updateRulesStatusByFilter(
        organizationId: string,
        repositoryId: string,
        directoryId?: string,
        newStatus?: KodyRulesStatus,
    ): Promise<KodyRulesEntity | null>;

    deleteRuleWithLogging(
        organizationAndTeamData: OrganizationAndTeamData,
        ruleId: string,
        userInfo: UserInfo,
    ): Promise<boolean>;

    updateRuleWithLogging(
        organizationAndTeamData: OrganizationAndTeamData,
        kodyRule: CreateKodyRuleDto,
        userInfo?: UserInfo,
    ): Promise<Partial<IKodyRule> | IKodyRule | null>;

    updateRuleReferences(
        organizationId: string,
        ruleId: string,
        references: {
            /** `null` clears it; `undefined` leaves the stored value. */
            contextReferenceId?: string | null;
            // Todos os outros campos de referência foram movidos para Context OS
        },
    ): Promise<IKodyRule | null>;

    /**
     * Persist the T0 compiled detector onto an embedded rule (#1449). Passing
     * `null` clears it (rule reverts to semantic). Mirrors updateRuleReferences.
     */
    updateRuleDetector(
        organizationId: string,
        ruleId: string,
        detector: IKodyRuleDetector | null,
        expectedInput?: KodyRuleCompileInput,
    ): Promise<IKodyRule | null>;

    /**
     * Flag (or, with `null`, clear) a rule whose source file stopped parsing
     * as a Kody rule template. The rule itself is left as it is.
     */
    updateRuleSourceFileIssue(
        organizationId: string,
        ruleId: string,
        issue: KodyRuleSourceFileIssue | null,
    ): Promise<IKodyRule | null>;

    /**
     * Persist the rule's declared context need (#1826). Passing `null` clears
     * a stale inference. An author-set need is never overwritten by an
     * inferred one.
     */
    updateRuleContextNeed(
        organizationId: string,
        ruleId: string,
        contextNeed: IKodyRuleContextNeed | null,
        expectedInput?: KodyRuleCompileInput,
    ): Promise<IKodyRule | null>;

    /**
     * Persist the rule's inferred language scope (#1826). Passing `null`
     * clears it, which is how an edited rule that stopped naming a language
     * gets un-narrowed. An author-set scope is never overwritten by an
     * inferred one.
     */
    updateRuleFileScope(
        organizationId: string,
        ruleId: string,
        fileScope: IKodyRuleFileScope | null,
        expectedInput?: KodyRuleCompileInput,
    ): Promise<IKodyRule | null>;

    /**
     * Record that the detector compiler ran on this rule. A cost gate only: it
     * lets the nightly sweep skip a rule it already decided instead of paying
     * for the same verdict every night. No author variant — nobody authors an
     * attempt.
     */
    updateRuleCompileAttempt(
        organizationId: string,
        ruleId: string,
        compileAttempt: IKodyRuleCompileAttempt | null,
        expectedInput?: KodyRuleCompileInput,
    ): Promise<IKodyRule | null>;

    getRulesLimitStatus(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<{
        total: number;
    }>;

    countRulesByRepository(organizationId: string): Promise<
        Array<{
            repositoryId: string;
            directoryId: string | null;
            count: number;
        }>
    >;

    getRecommendedRulesBySuggestions(
        organizationAndTeamData: OrganizationAndTeamData,
        repositoryId: string,
        repoLanguage?: string,
    ): Promise<LibraryKodyRule[]>;

    createOrUpdateMemory(
        organizationAndTeamData: OrganizationAndTeamData,
        memory: IKodyRuleMemory,
        userInfo?: UserInfo,
        /**
         * The stored memories a generated one is compared with, and so may be
         * merged into or answered by; every memory of the organization when
         * absent.
         */
        comparable?: (stored: Partial<IKodyRule>) => boolean,
    ): Promise<CreateOrUpdateMemoryResult | null>;

    findMemories(
        organizationAndTeamData: OrganizationAndTeamData,
        filters?: FindMemoriesFilters,
    ): Promise<FindMemoriesResult[]>;

    syncRulesWithPlanLimit(
        organizationAndTeamData: OrganizationAndTeamData,
        opts?: { entity?: KodyRulesEntity | null; limited?: boolean },
    ): Promise<KodyRulesEntity | null>;
}
