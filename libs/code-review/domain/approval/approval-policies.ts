import { isFileMatchingGlob } from '@libs/common/utils/glob-utils';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import {
    approvalPoliciesSchema,
    type NamedApprovalPolicy,
} from '@libs/core/infrastructure/config/types/general/approval-policies';
import type { CodeReviewConfig } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import {
    riskSnapshotMismatch,
    riskApprovalVeto,
    type RiskAssessmentResult,
} from '../risk/risk-assessment';
import { approvalPathsOf, type ApprovalDecision } from './approval-decision';
import { publicName } from '../public-name';
import {
    evaluateApprovalFileConditions,
    type ApprovalChangedFile,
    type ApprovalConditionDetail,
} from './approval-file-conditions';

export type PolicyReason =
    | 'matched'
    | 'disabled'
    | 'global-veto'
    | 'unjudged'
    | 'labels-mismatch'
    | 'labels-unavailable'
    | 'author-mismatch'
    | 'author-unavailable'
    | 'files-unavailable'
    | 'outside-included-files'
    | 'excluded-file'
    | 'line-count-unavailable'
    | 'line-limit-exceeded'
    | 'instruction-mismatch'
    | 'instruction-insufficient-context'
    | 'instruction-diff-unreadable'
    | 'instruction-check-failed'
    /** Stored before #2946 split it by cause; never produced now. */
    | 'instruction-unavailable'
    | 'earlier-policy-matched';

export interface ApprovalPolicyResult {
    policyId: string;
    policyName: string;
    status:
        | 'matched'
        | 'not-matched'
        | 'unavailable'
        | 'disabled'
        | 'not-evaluated';
    reason: PolicyReason;
    /**
     * The model's short justification for an eligibility verdict. For the app
     * only: it never enters the decision comment (#2400). Absent on results
     * computed before it existed.
     */
    rationale?: string;
    /**
     * Identity of what the eligibility verdict was reached on (instruction,
     * model and PR evidence). A different key means a different judgment, so
     * the stored justification is refreshed even when the verdict is the same.
     */
    evidenceKey?: string;
    /**
     * What a failed file condition found (paths, line counts). For the app
     * only: the comment keeps the fixed wording (#2400).
     */
    detail?: ApprovalConditionDetail;
}

/**
 * Why an eligibility instruction got no verdict. Stored and logged; the PR
 * comment shows only its category.
 */
export type EligibilityUnavailableCause =
    /** The model answered that the PR does not show enough. */
    | 'insufficient-context'
    /** Not sent: the evidence is over the size limit. */
    | 'evidence-too-large'
    /** Not sent: a file has no patch, or the snapshot is missing. */
    | 'evidence-incomplete'
    /** The organization's model routing sends the review nowhere. */
    | 'model-unavailable'
    | 'credits'
    | 'error';

export interface PolicyEligibility {
    status: 'eligible' | 'ineligible' | 'unavailable';
    /** Persisted identity for reuse on this exact PR/configuration. */
    key?: string;
    /** Short model justification, app-only. */
    rationale?: string;
    /** Set when unavailable. Absent on results stored before #2946. */
    cause?: EligibilityUnavailableCause;
}

const settledCauses: ReadonlySet<EligibilityUnavailableCause> = new Set([
    'insufficient-context',
    'evidence-too-large',
    'evidence-incomplete',
]);

/** An undecided cause that depends only on what the key covers. */
export const isSettledEligibilityCause = (
    cause: EligibilityUnavailableCause | undefined,
): boolean => !!cause && settledCauses.has(cause);

/**
 * A stored result answers the same input again. A verdict of too little
 * evidence is one: asking again only re-rolls the model until it flips (#2946).
 * A skipped diff is one too. A failure is not.
 */
export function eligibilityReusable(
    cached: PolicyEligibility | undefined,
    key: string,
): cached is PolicyEligibility {
    return (
        cached?.key === key &&
        (cached.status === 'eligible' ||
            cached.status === 'ineligible' ||
            (cached.status === 'unavailable' &&
                isSettledEligibilityCause(cached.cause)))
    );
}

/**
 * A cause that stays until the PR or the policy changes counts as not
 * matched, so the PR goes to a person; a failure keeps it waiting for a retry.
 */
const undecidedInstruction: Record<
    EligibilityUnavailableCause,
    { status: ApprovalPolicyResult['status']; reason: PolicyReason }
> = {
    'insufficient-context': {
        status: 'not-matched',
        reason: 'instruction-insufficient-context',
    },
    'evidence-too-large': {
        status: 'not-matched',
        reason: 'instruction-diff-unreadable',
    },
    'evidence-incomplete': {
        status: 'not-matched',
        reason: 'instruction-diff-unreadable',
    },
    'model-unavailable': {
        status: 'unavailable',
        reason: 'instruction-check-failed',
    },
    'credits': { status: 'unavailable', reason: 'instruction-check-failed' },
    'error': { status: 'unavailable', reason: 'instruction-check-failed' },
};

export type TeamMembership = 'member' | 'not-member' | 'unavailable';

export interface ApprovalPolicyInput {
    approvalActive: boolean;
    policies: NamedApprovalPolicy[];
    reviewClean: boolean;
    riskEnabled: boolean;
    risk?: RiskAssessmentResult;
    currentHeadSha: string;
    currentBaseSha: string;
    currentDescription: { title?: string; body?: string };
    platformType?: PlatformType;
    author?: string;
    labels?: string[];
    files?: readonly ApprovalChangedFile[];
    sensitivePaths?: string[];
    resolveTeamMembership?: (
        team: string,
        author: string,
    ) => Promise<TeamMembership>;
    judgeEligibility?: (
        policy: NamedApprovalPolicy,
    ) => Promise<PolicyEligibility>;
}

const normalize = (value: string) => value.trim().toLocaleLowerCase('en-US');

/** Missing policies migrate the old single scope; an explicit empty list stays empty. */
export function approvalPoliciesFromConfig(
    config: Pick<
        CodeReviewConfig,
        'approvalPolicies' | 'approvalLabels' | 'approvalAuthors'
    >,
): NamedApprovalPolicy[] {
    if (config.approvalPolicies !== undefined)
        return approvalPoliciesSchema.parse(config.approvalPolicies);
    return [
        {
            id: 'legacy-approval',
            name: 'Existing approval policy',
            enabled: true,
            labels: config.approvalLabels ?? [],
            authors: config.approvalAuthors ?? [],
        },
    ];
}

/** Public output uses condition categories, never saved filter values or LLM prose. */
export const policyReasonText: Record<PolicyReason, string> = {
    'matched': 'Matched.',
    'disabled': 'Disabled.',
    'global-veto': 'Approval requirements were not met.',
    'unjudged': 'Not checked: approval stopped before policies were evaluated.',
    'labels-mismatch': 'Required labels did not match.',
    'labels-unavailable': 'PR labels could not be verified.',
    'author-mismatch': 'The PR author did not match.',
    'author-unavailable': 'Team membership could not be verified.',
    'files-unavailable': 'The complete PR file list could not be verified.',
    'outside-included-files':
        'The PR changes files outside the included paths.',
    'excluded-file': 'The PR changes an excluded file.',
    'line-count-unavailable': 'Changed lines could not be verified.',
    'line-limit-exceeded': 'The changed-line limit was exceeded.',
    'instruction-mismatch': 'The eligibility instruction did not match.',
    'instruction-insufficient-context':
        'The PR does not show enough to confirm the eligibility instruction. Kody checks again when the PR or the policy changes.',
    'instruction-diff-unreadable':
        'The PR diff is too large or not fully readable, so the eligibility instruction was not checked.',
    'instruction-check-failed':
        'Kody could not check the eligibility instruction. It will try again.',
    'instruction-unavailable':
        'The eligibility instruction could not be evaluated.',
    'earlier-policy-matched': 'An earlier policy matched.',
};

async function fixedConditions(
    policy: NamedApprovalPolicy,
    input: ApprovalPolicyInput,
    membership: (team: string, author: string) => Promise<TeamMembership>,
): Promise<
    { reason: PolicyReason; detail?: ApprovalConditionDetail } | undefined
> {
    // A policy for other authors never applied to this PR, whatever else it would
    // also fail, so that verdict goes first and the comment can leave it out
    // (#2949). A membership we could not read is only unknown: a label that is
    // missing for certain still decides, so the team is sent to add the label.
    const labelsReason = (): PolicyReason | undefined => {
        if (!policy.labels?.length) return undefined;
        if (
            input.platformType === PlatformType.BITBUCKET ||
            !Array.isArray(input.labels)
        )
            return 'labels-unavailable';
        const labels = new Set(input.labels.map(normalize));
        return policy.labels.some((label) => labels.has(normalize(label)))
            ? undefined
            : 'labels-mismatch';
    };
    if (policy.authors?.length || policy.authorTeams?.length) {
        const author = normalize(input.author ?? '');
        let authorReason: PolicyReason | undefined;
        if (!author) authorReason = 'author-unavailable';
        else if (
            !policy.authors?.some(
                (candidate) => normalize(candidate) === author,
            )
        ) {
            let unknown = false;
            let matched = false;
            for (const team of policy.authorTeams ?? []) {
                const result = await membership(team, author);
                if (result === 'member') {
                    matched = true;
                    break;
                }
                unknown ||= result === 'unavailable';
            }
            if (!matched)
                authorReason = unknown
                    ? 'author-unavailable'
                    : 'author-mismatch';
        }
        if (authorReason === 'author-unavailable') {
            const labels = labelsReason();
            return {
                reason: labels === 'labels-mismatch' ? labels : authorReason,
            };
        }
        if (authorReason) return { reason: authorReason };
    }
    const labels = labelsReason();
    if (labels) return { reason: labels };
    const fileResult = evaluateApprovalFileConditions(policy, input.files);
    return 'code' in fileResult
        ? { reason: fileResult.code, detail: fileResult.detail }
        : undefined;
}

/**
 * The rows for a hold that stopped before any policy was judged (a risk veto,
 * a changed PR): enabled policies were not evaluated, disabled ones are off.
 */
export function policyResultsNotEvaluated(
    policies: ReadonlyArray<{ id: string; name: string; enabled: boolean }>,
    reason: 'global-veto' | 'unjudged' = 'global-veto',
): ApprovalPolicyResult[] {
    return policies.map((policy) => ({
        policyId: policy.id,
        policyName: policy.name,
        status: policy.enabled ? 'not-evaluated' : 'disabled',
        reason: policy.enabled ? reason : 'disabled',
    }));
}

export async function evaluateApprovalPolicies(
    input: ApprovalPolicyInput,
): Promise<ApprovalDecision & { policies: ApprovalPolicyResult[] }> {
    let policies: NamedApprovalPolicy[];
    try {
        policies = approvalPoliciesSchema.parse(input.policies);
    } catch {
        return {
            kind: 'hold',
            reason: 'Approval policies are invalid.',
            policies: [],
        };
    }
    const results = policyResultsNotEvaluated(policies);
    const hold = (reason: string) => ({
        kind: 'hold' as const,
        reason,
        policies: results,
    });
    if (!input.approvalActive)
        return {
            kind: 'disabled',
            reason: 'Automatic approval is disabled.',
            policies: results,
        };
    if (!input.reviewClean)
        return hold('The review is not clean or did not complete.');
    const veto = riskApprovalVeto(input.riskEnabled, input.risk, {
        headSha: input.currentHeadSha,
        baseSha: input.currentBaseSha,
        description: input.currentDescription,
    });
    if (veto)
        return {
            ...hold(veto),
            ...(input.risk?.status === 'assessed' &&
                input.risk.riskIdentified &&
                !riskSnapshotMismatch(input.risk, {
                    headSha: input.currentHeadSha,
                    baseSha: input.currentBaseSha,
                    description: input.currentDescription,
                }) && { requiresHumanApproval: true as const }),
        };
    if (input.sensitivePaths?.length) {
        if (!input.files?.length || input.files.some((file) => !file.filename))
            return hold('The complete PR file list could not be verified.');
        if (
            approvalPathsOf([...input.files]).some((path) =>
                isFileMatchingGlob(path, input.sensitivePaths),
            )
        ) {
            return {
                ...hold('The PR changes a file requiring human approval.'),
                requiresHumanApproval: true,
            };
        }
    }
    if (!policies.some((policy) => policy.enabled))
        return {
            ...hold('No approval policies are enabled.'),
            requiresHumanApproval: true,
        };
    const membershipCache = new Map<string, Promise<TeamMembership>>();
    const membership = (team: string, author: string) => {
        const key = `${normalize(team)}\0${author}`;
        if (!membershipCache.has(key))
            membershipCache.set(
                key,
                input.resolveTeamMembership
                    ? Promise.resolve()
                          .then(() =>
                              input.resolveTeamMembership!(team, author),
                          )
                          .catch(() => 'unavailable')
                    : Promise.resolve('unavailable'),
            );
        return membershipCache.get(key)!;
    };
    // Check every policy's cheap conditions before any eligibility instruction.
    for (const [index, policy] of policies.entries()) {
        if (!policy.enabled) continue;
        const failed = await fixedConditions(policy, input, membership);
        if (failed) {
            const { reason } = failed;
            results[index].reason = reason;
            if (failed.detail) results[index].detail = failed.detail;
            results[index].status = reason.endsWith('unavailable')
                ? 'unavailable'
                : 'not-matched';
        } else results[index].reason = 'matched';
    }
    for (const [index, policy] of policies.entries()) {
        if (!policy.enabled || results[index].reason !== 'matched') continue;
        if (policy.instruction?.trim()) {
            let judgment: PolicyEligibility = {
                status: 'unavailable',
                cause: 'error',
            };
            try {
                judgment = (await input.judgeEligibility?.(policy)) ?? judgment;
            } catch {
                /* No instruction result can authorize. */
            }
            if (judgment.rationale)
                results[index].rationale = judgment.rationale;
            if (judgment.key) results[index].evidenceKey = judgment.key;
            if (judgment.status !== 'eligible') {
                const outcome =
                    judgment.status === 'ineligible'
                        ? {
                              status: 'not-matched' as const,
                              reason: 'instruction-mismatch' as const,
                          }
                        : (judgment.cause &&
                              Object.hasOwn(
                                  undecidedInstruction,
                                  judgment.cause,
                              ) &&
                              undecidedInstruction[judgment.cause]) ||
                          undecidedInstruction.error;
                results[index].status = outcome.status;
                results[index].reason = outcome.reason;
                continue;
            }
        }
        results[index].status = 'matched';
        for (const later of results.slice(index + 1)) {
            if (later.status === 'not-evaluated' && later.reason === 'matched')
                later.reason = 'earlier-policy-matched';
        }
        return {
            kind: 'approve',
            reason: `Approved by policy ${publicName(policy.name)}.`,
            matchedPolicy: { id: policy.id, name: policy.name },
            policies: results,
        };
    }
    // A policy that targets other authors never applied to this PR, so the
    // comment does not list it; the count says something was left out, and
    // `policies` keeps every result for the audit trail (#2949).
    const evaluated = results.filter((result) => result.status !== 'disabled');
    const listed = evaluated.filter(
        (result) => result.reason !== 'author-mismatch',
    );
    const hidden = evaluated.length - listed.length;
    const lines = listed.map(
        (result) =>
            `- ${publicName(result.policyName)}: ${policyReasonText[result.reason]}`,
    );
    if (hidden > 0)
        lines.push(
            listed.length
                ? `${hidden === 1 ? '1 other policy applies' : `${hidden} other policies apply`} only to different PR authors.`
                : `No approval policy applies to this PR's author.`,
        );
    return {
        kind: 'out-of-scope',
        ...(results.every((result) => result.status !== 'unavailable') && {
            requiresHumanApproval: true as const,
        }),
        reason: `No approval policy matched.\n${lines.join('\n')}`,
        policies: results,
    };
}
