import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import type { ReviewWarning } from '@libs/code-review/infrastructure/agents/engine/review-warnings';
import type { ReviewRoutingReason } from '@libs/code-review/domain/review-mode';
import type { ApprovalDecision } from '@libs/code-review/domain/approval/approval-decision';

export interface CodeReviewExecutionTimeline {
    uuid: string;
    createdAt: Date;
    updatedAt: Date;
    status: AutomationStatus;
    stageName?: string;
    stageLabel?: string;
    message?: string;
    metadata?: Record<string, any>;
    finishedAt?: Date;
}

export interface EnrichedPullRequestResponse {
    // Dados do PR (do MongoDB)
    prId: string;
    prNumber: number;
    title: string;
    status: string;
    merged: boolean;
    /** The mode this execution reviewed in; absent when it reviewed nothing
     *  (skipped, failed before the review). */
    reviewMode?: 'balanced' | 'heavy' | 'ultra';
    reviewRoutingReason?: ReviewRoutingReason;
    approvalDecision?: Pick<
        ApprovalDecision,
        'kind' | 'reason' | 'matchedPolicy' | 'heldBy'
    >;
    /**
     * The decision the PR stands on: its newest finished run that recorded
     * one, the same the PR page's card reads. `approvalDecision` is this row's
     * own run, which says nothing when that run was skipped or failed.
     */
    prApprovalDecision?: Pick<
        ApprovalDecision,
        'kind' | 'reason' | 'matchedPolicy' | 'heldBy'
    >;
    url: string;
    baseBranchRef: string;
    headBranchRef: string;
    repositoryName: string;
    repositoryId: string;
    openedAt: string;
    closedAt?: string;
    createdAt: string;
    updatedAt: string;
    provider: string;
    author: {
        id: string;
        username: string;
        name?: string;
    };
    isDraft: boolean;
    suggestionsCount: {
        sent: number;
        filtered: number;
        // Breakdown of SENT suggestions by severity. Absent only when the
        // aggregation failed and the in-memory fallback was used.
        bySeverity?: Record<'critical' | 'high' | 'medium' | 'low', number>;
        // Distinct categories (labels) among SENT suggestions.
        categories?: string[];
    };
    // Deep-link target when the PR-list count is clicked (?file=...&
    // suggestion=... on the review screen): the delivered finding that most
    // wants attention — unresolved first, then severity, document order last.
    // null when the PR has no delivered suggestion to land on.
    firstSentSuggestion?: { id: string; filePath: string } | null;
    reviewedCommitSha?: string;
    recordedReviewedHeadSha?: string;
    reviewedCommitUrl?: string;
    compareUrl?: string;
    executionId?: string;
    approvalReasonDeliveryFailure?: {
        decision: 'hold' | 'approve';
        reason: string;
        occurredAt: string;
    } | null;

    // Dados da execução de automação (do PostgreSQL)
    automationExecution: {
        uuid: string;
        status: AutomationStatus;
        errorMessage?: string;
        createdAt: Date;
        updatedAt: Date;
        origin: string;
    };

    // Timeline de execuções de code review
    codeReviewTimeline: CodeReviewExecutionTimeline[];

    /**
     * Fidelity warnings emitted by the adaptive-fit logic when the
     * configured model's context window forced the pipeline to drop
     * something to fit (compact prompt, dropped callGraph, etc).
     * Surfaced in the web admin dashboard so operators can see when
     * reviews ran in a degraded mode. Absent for full-fidelity runs.
     */
    reviewWarnings?: ReviewWarning[];

    // Dados enriquecidos do dataExecution
    enrichedData?: {
        repository?: {
            id: string;
            name: string;
        };
        pullRequest?: {
            number: number;
            title: string;
            url?: string;
        };
        team?: {
            name: string;
            uuid: string;
        };
        automation?: {
            name: string;
            type: string;
        };
    };
}
