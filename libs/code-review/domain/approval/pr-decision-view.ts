import type { ApprovalDecision } from './approval-decision';
import {
    policyReasonText,
    type ApprovalPolicyResult,
    type PolicyReason,
} from './approval-policies';
import type { ApprovalConditionDetail } from './approval-file-conditions';
import type { RiskAssessmentResult } from '../risk/risk-assessment';

/**
 * What the app shows about a PR's approval decision (#2955). Built from what
 * the review execution already stored, so it is the result the PR actually got,
 * not a new assessment (the Risk "Preview" reruns one).
 *
 * Rationale and risk reason are model prose: they are for people in the app
 * and are never copied into the PR comment (#2400). The view carries them as
 * plain strings; the client must render them as text, not markup.
 */
export interface PrDecisionView {
    executionId: string;
    reviewedAt?: string;
    decision?: {
        kind: ApprovalDecision['kind'];
        reason: string;
        matchedPolicy?: { id: string; name: string };
        heldBy?: 'risk';
        requiresHumanApproval?: boolean;
    };
    policies: Array<{
        id: string;
        name: string;
        status: ApprovalPolicyResult['status'];
        reason: PolicyReason;
        /** The same fixed wording the PR comment uses for this reason. */
        reasonText: string;
        rationale?: string;
        detail?: ApprovalConditionDetail;
    }>;
    risk?: {
        status: RiskAssessmentResult['status'];
        riskIdentified?: boolean;
        reason?: string;
        rules?: Array<{ id: string; name: string }>;
        reviewedHeadSha?: string;
    };
}

const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value : undefined;

/** Stored executions are not schema-validated on read, so every field is checked. */
export function projectPrDecision(execution: {
    uuid: string;
    createdAt?: Date | string;
    dataExecution?: Record<string, any> | null;
}): PrDecisionView {
    const data = execution.dataExecution ?? {};
    const stored = data.approvalDecision as
        Partial<ApprovalDecision> | undefined;
    const risk = data.riskAssessment as
        Partial<RiskAssessmentResult> | undefined;

    const view: PrDecisionView = {
        executionId: execution.uuid,
        reviewedAt: execution.createdAt
            ? new Date(execution.createdAt).toISOString()
            : undefined,
        policies: [],
    };

    if (stored && typeof stored.kind === 'string' && text(stored.reason)) {
        view.decision = {
            kind: stored.kind,
            reason: stored.reason!,
            matchedPolicy: stored.matchedPolicy,
            heldBy: stored.heldBy,
            requiresHumanApproval: stored.requiresHumanApproval,
        };
    }

    for (const row of Array.isArray(stored?.policies) ? stored!.policies : []) {
        if (!row || typeof row.policyId !== 'string') continue;
        view.policies.push({
            id: row.policyId,
            name: String(row.policyName ?? row.policyId),
            status: row.status,
            reason: row.reason,
            reasonText: policyReasonText[row.reason] ?? '',
            rationale: text(row.rationale),
            detail: row.detail,
        });
    }

    if (risk && typeof risk.status === 'string') {
        view.risk = { status: risk.status };
        if (risk.status === 'assessed') {
            view.risk.riskIdentified = risk.riskIdentified === true;
            view.risk.reason = text(risk.reason);
            view.risk.rules = Array.isArray(risk.rules)
                ? risk.rules
                : undefined;
            view.risk.reviewedHeadSha = risk.snapshot?.headSha;
        } else if (risk.status === 'unavailable') {
            view.risk.reason = text(risk.reason);
        }
    }
    return view;
}
