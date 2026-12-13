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
    /** The commit this decision was made for, when the run recorded it. */
    reviewedHeadSha?: string;
    /** The PR's head now, read from the Git provider; absent when it could not be read. */
    currentHeadSha?: string;
    /** False when a newer run stored no decision, so this one is the last known. */
    isLatestRun?: boolean;
    /** A review of this PR is running now and has not stored its decision yet. */
    reviewInProgress?: boolean;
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

const DECISION_KINDS: readonly ApprovalDecision['kind'][] = [
    'approve',
    'hold',
    'out-of-scope',
    'disabled',
];
const POLICY_STATUSES: readonly ApprovalPolicyResult['status'][] = [
    'matched',
    'not-matched',
    'unavailable',
    'disabled',
    'not-evaluated',
];
const RISK_STATUSES: readonly RiskAssessmentResult['status'][] = [
    'disabled',
    'assessed',
    'unavailable',
];

const count = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
        ? value
        : undefined;

/** Stored detail is read back untyped: keep only the fields and shapes we wrote. */
function cleanDetail(value: unknown): ApprovalConditionDetail | undefined {
    const detail = value as Record<string, unknown> | undefined;
    if (!detail || typeof detail !== 'object') return undefined;
    const files = Array.isArray(detail.files)
        ? detail.files
              .filter((file): file is string => typeof file === 'string')
              .slice(0, 5)
        : undefined;
    const clean: ApprovalConditionDetail = {
        ...(files?.length && { files }),
        ...(count(detail.moreFiles) !== undefined && {
            moreFiles: count(detail.moreFiles),
        }),
        ...(count(detail.changedLines) !== undefined && {
            changedLines: count(detail.changedLines),
        }),
        ...(count(detail.maxChangedLines) !== undefined && {
            maxChangedLines: count(detail.maxChangedLines),
        }),
    };
    return Object.keys(clean).length ? clean : undefined;
}

const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value : undefined;

const UNFINISHED_STATUSES = ['pending', 'in_progress'];
const isRecord = (value: unknown) =>
    !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * A run the PR's approval decision can be read from: it has finished, and it
 * recorded a re-check or a decision of its own. This is the one definition of
 * "the run that decided": the PR page's card, the review stage looking back at
 * the earlier decision, and the PR list (in SQL, `findStandingApprovalDecisions`)
 * all select with it.
 */
export function isDecidedRun(run: {
    status?: string;
    dataExecution?: Record<string, any> | null;
}): boolean {
    return (
        !UNFINISHED_STATUSES.includes(run.status ?? '') &&
        (isRecord(run.dataExecution?.approvalRecheck) ||
            isRecord(run.dataExecution?.approvalDecision))
    );
}

/** The newest run that decided, from runs ordered newest first. */
export function newestDecidedRun<
    T extends { status?: string; dataExecution?: Record<string, any> | null },
>(runs: readonly T[]): T | undefined {
    return runs.find(isDecidedRun);
}

/**
 * The decision the PR carries now: the approval check's own re-decision when it
 * made one on this run (`approvalRecheck`), else the review's. Both the PR page
 * and the PR list read it here, so they never disagree.
 */
export function currentApprovalDecision(
    data: Record<string, any> | null | undefined,
): Partial<ApprovalDecision> | undefined {
    const recheck = data?.approvalRecheck;
    const stored = (
        recheck && typeof recheck === 'object'
            ? recheck
            : data?.approvalDecision
    ) as Partial<ApprovalDecision> | undefined;
    // The run did not approve because the PR already had an approval: the PR
    // is approved, and that is what the app says too.
    return stored?.kind === 'hold' && stored.alreadyApproved === true
        ? { ...stored, kind: 'approve' }
        : stored;
}

/** Stored executions are not schema-validated on read, so every field is checked. */
export function projectPrDecision(execution: {
    uuid: string;
    createdAt?: Date | string;
    dataExecution?: Record<string, any> | null;
}): PrDecisionView {
    const data = execution.dataExecution ?? {};
    const stored = currentApprovalDecision(data);
    const risk = data.riskAssessment as
        Partial<RiskAssessmentResult> | undefined;

    const view: PrDecisionView = {
        executionId: execution.uuid,
        reviewedAt: execution.createdAt
            ? new Date(execution.createdAt).toISOString()
            : undefined,
        policies: [],
    };

    const identity = (value: unknown) => {
        const row = value as { id?: unknown; name?: unknown } | undefined;
        return typeof row?.id === 'string' && typeof row?.name === 'string'
            ? { id: row.id, name: row.name }
            : undefined;
    };

    if (
        stored &&
        DECISION_KINDS.includes(stored.kind as ApprovalDecision['kind']) &&
        text(stored.reason)
    ) {
        view.decision = {
            kind: stored.kind!,
            reason: stored.reason!,
            matchedPolicy: identity(stored.matchedPolicy),
            heldBy: stored.heldBy === 'risk' ? 'risk' : undefined,
            requiresHumanApproval:
                stored.requiresHumanApproval === true ? true : undefined,
        };
    }

    // A re-check that held before judging any policy has no results of its own:
    // the review's list is the last one that was evaluated.
    const storedPolicies = stored?.policies?.length
        ? stored.policies
        : data.approvalDecision?.policies;
    for (const row of Array.isArray(storedPolicies) ? storedPolicies : []) {
        if (
            !row ||
            typeof row.policyId !== 'string' ||
            !POLICY_STATUSES.includes(row.status) ||
            // Own keys only: a stored "constructor" must not find a function.
            !Object.hasOwn(policyReasonText, row.reason)
        )
            continue;
        view.policies.push({
            id: row.policyId,
            name: String(row.policyName ?? row.policyId),
            status: row.status,
            reason: row.reason,
            reasonText: policyReasonText[row.reason],
            rationale: text(row.rationale),
            detail: cleanDetail(row.detail),
        });
    }

    if (
        risk &&
        RISK_STATUSES.includes(risk.status as RiskAssessmentResult['status'])
    ) {
        view.risk = { status: risk.status! };
        if (risk.status === 'assessed') {
            view.risk.riskIdentified = risk.riskIdentified === true;
            view.risk.reason = text(risk.reason);
            view.risk.rules = Array.isArray(risk.rules)
                ? risk.rules.flatMap((rule) => identity(rule) ?? [])
                : undefined;
            view.risk.reviewedHeadSha =
                typeof risk.snapshot?.headSha === 'string'
                    ? risk.snapshot.headSha
                    : undefined;
        } else if (risk.status === 'unavailable') {
            view.risk.reason = text(risk.reason);
        }
    }
    // The decision's own commit, else the one the risk assessment read.
    view.reviewedHeadSha =
        text(stored?.reviewedHeadSha) ??
        text(data.approvalDecision?.reviewedHeadSha) ??
        view.risk?.reviewedHeadSha;
    return view;
}
