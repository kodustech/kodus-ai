import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';

import { AutomationExecutionEntity } from '../entities/automation-execution.entity';
import { IAutomationExecution } from '../interfaces/automation-execution.interface';
import {
    CheckRunRecord,
    UnconcludedCheckFilter,
} from '../interfaces/check-run-record.interface';
import type { AutomationType } from '../../automation/enum/automation-type';

export const AUTOMATION_EXECUTION_REPOSITORY_TOKEN = Symbol(
    'AutomationExecutionRepository',
);

export type LatestExecutionOptions = {
    rethrow?: boolean;
    ignoreVerifiedNoChange?: boolean;
    repositoryInstance?: { platform: string; host: string };
};

/**
 * A PR whose last review finished (success or partial error) with none in
 * progress. `mayAllowNoComments`: a review saved an approval decision, so the
 * PR is checked even with no delivered finding.
 */
export interface EligibleApprovalRef {
    repositoryId: string;
    pullRequestNumber: number;
    mayAllowNoComments: boolean;
    /** A run recorded an approval of Kody's own (#3101). */
    kodyApproved: boolean;
}

export interface IAutomationExecutionRepository {
    create(
        automationExecution: Omit<IAutomationExecution, 'uuid'>,
    ): Promise<AutomationExecutionEntity | null>;
    update(
        filter: Partial<IAutomationExecution>,
        data: Omit<
            Partial<IAutomationExecution>,
            'uuid' | 'createdAt' | 'updatedAt'
        >,
    ): Promise<AutomationExecutionEntity | null>;
    delete(uuid: string): Promise<void>;
    findById(uuid: string): Promise<AutomationExecutionEntity | null>;
    find(
        filter?: Partial<IAutomationExecution>,
    ): Promise<AutomationExecutionEntity[]>;
    findPullRequestExecutionsByOrganizationAndTeam(params: {
        automationType?: AutomationType;
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryIds?: string[];
        repositoryName?: string;
        pullRequestNumber?: number;
        pullRequestTitle?: string;
        prFilters?: Array<{ number: number; repositoryId: string }>;
        status?: string;
        createdAtFrom?: string;
        createdAtTo?: string;
        skip?: number;
        cursor?: { createdAt: string | Date; uuid: string };
        take?: number;
        order?: 'ASC' | 'DESC';
        countOnly?: boolean;
        teamAutomationIds?: string[];
    }): Promise<{
        data: AutomationExecutionEntity[];
        total: number;
        // Distinct PRs matching the DB-level filters (only with countOnly).
        distinctPrTotal: number;
        teamAutomationIds?: string[];
    }>;
    /**
     * For each PR asked about, the approval decision the PR's newest finished
     * run recorded (its re-check, else the review's own), whatever that run's
     * status: the one the PR page's card reads. A run still pending or running
     * is passed over, and so is one that stored neither. PRs with none are
     * absent.
     */
    findStandingApprovalDecisions(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        pullRequests: Array<{
            repositoryId: string;
            pullRequestNumber: number;
        }>;
        teamAutomationIds?: string[];
    }): Promise<
        Array<{
            repositoryId: string;
            pullRequestNumber: number;
            approvalRecheck?: Record<string, any>;
            approvalDecision?: Record<string, any>;
        }>
    >;
    getDistinctReviewedPullRequestKeys(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryIds?: string[];
        createdAtFrom?: Date | string;
    }): Promise<
        Array<{
            repositoryId: string;
            pullRequestNumber: number;
            hasError: boolean;
        }>
    >;
    // Distinct PRs still awaiting their first review: every execution for the PR
    // was 'skipped' (no license, BYOK, manual/paused cadence, ignored user…) and
    // none ran a review. Drives the Awaiting facet, sourced from execution rows.
    getAwaitingReviewPullRequestKeys(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryIds?: string[];
        createdAtFrom?: Date | string;
    }): Promise<Array<{ repositoryId: string; pullRequestNumber: number }>>;
    findCliReviewExecutionsByOrganization(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repositoryId?: string;
        userEmail?: string;
        since?: Date;
        skip?: number;
        take?: number;
        order?: 'ASC' | 'DESC';
        includeTotal?: boolean;
    }): Promise<{
        data: AutomationExecutionEntity[];
        total: number;
    }>;
    findLatestExecutionByFilters(
        filters?: Partial<any>,
        /** A failed read throws instead of reading as "none found". */
        options?: LatestExecutionOptions,
    ): Promise<AutomationExecutionEntity | null>;
    /**
     * The PR's latest execution created before `before`, whatever its status,
     * leaving out `excludeUuid`. A failed read throws.
     */
    findPreviousPullRequestExecution(params: {
        teamAutomationId: string;
        repositoryId: string;
        pullRequestNumber: number;
        excludeUuid: string;
        before?: Date;
    }): Promise<AutomationExecutionEntity | null>;
    hasPullRequestExecutionWithDataKey(params: {
        teamAutomationId: string;
        repositoryId: string;
        pullRequestNumber: number;
        key: string;
    }): Promise<boolean>;
    findStaleInProgress(
        cutoffDate: Date,
        limit?: number,
        options?: { excludeOrigins?: string[] },
    ): Promise<AutomationExecutionEntity[]>;
    // Liveness heartbeat: bumps `updatedAt` of a still-IN_PROGRESS row so
    // the "review already running" gate can tell a live run from one whose
    // process died without a terminal update.
    touchInProgress(uuid: string): Promise<void>;
    // Finished PR reviews whose platform check never got its conclusion,
    // leaving out any check a newer run on the same PR may still own.
    findUnconcludedChecks(
        filter: UnconcludedCheckFilter,
    ): Promise<AutomationExecutionEntity[]>;
    // Whether a newer run owns this row's check (the scan above skips such
    // rows): the stale-review reaper must not conclude it.
    isCheckRunSuperseded(uuid: string): Promise<boolean>;
    // Merges into `dataExecution.checkRun` in one statement, so no other key
    // is rewritten. Leaves `updatedAt` alone. False when the row is missing.
    mergeCheckRun(
        uuid: string,
        patch: Partial<CheckRunRecord>,
    ): Promise<boolean>;
    findByPeriodAndTeamAutomationId(
        startDate: Date,
        endDate: Date,
        teamAutomationId: string,
        status?: string | string[],
    ): Promise<AutomationExecutionEntity[]>;
    findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId(
        startDate: Date,
        endDate: Date,
        teamAutomationId: string,
    ): Promise<EligibleApprovalRef[]>;
    /** One PR's eligibility, whenever its last review ran; null when it has none. */
    findEligiblePullRequestRefForApproval(
        teamAutomationId: string,
        repositoryId: string,
        pullRequestNumber: number,
    ): Promise<EligibleApprovalRef | null>;
}
