import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';

/**
 * Re-checks one PR's automatic approval as soon as a webhook reports a change
 * the approval depends on. Provided where webhooks are processed (the worker);
 * the approval cron is the fallback for anything no event reports.
 */
export const APPROVAL_RECHECK_TOKEN = Symbol.for('APPROVAL_RECHECK_TOKEN');

export type ApprovalRecheckTrigger =
    /** A review thread was resolved; `commentId` is its first comment. */
    | { kind: 'thread_resolved'; commentId?: string }
    /** GitLab: the last open thread of the merge request was resolved. */
    | { kind: 'threads_resolved' }
    | { kind: 'labels_changed' };

export interface ApprovalRecheckRequest {
    platformType: PlatformType;
    organizationAndTeamData: OrganizationAndTeamData;
    teamAutomationId?: string;
    repository: { id: string; name?: string };
    prNumber: number;
    trigger: ApprovalRecheckTrigger;
    correlationId?: string;
}

export type ApprovalRecheckSkip =
    | 'busy'
    | 'no-code-review-settings'
    | 'repository-not-configured'
    | 'no-team-automation'
    | 'no-eligible-review'
    | 'pull-request-not-open'
    | 'not-a-kody-thread'
    | 'failed';

export type ApprovalRecheckOutcome =
    | { outcome: 'approved' }
    | { outcome: 'not-approved' }
    | { outcome: 'skipped'; reason: ApprovalRecheckSkip };

export interface IApprovalRecheck {
    recheck(request: ApprovalRecheckRequest): Promise<ApprovalRecheckOutcome>;
}
