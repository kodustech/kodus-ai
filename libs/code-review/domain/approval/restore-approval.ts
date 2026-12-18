import type { RiskAssessmentResult } from '../risk/risk-assessment';
import type { ApprovalRiskAssessment } from './approval-decision';

/**
 * #3101: the host took Kody's approval away on its own when the branch moved
 * (a push, a rebase, a lower stacked branch rewritten), and the PR still holds
 * exactly what Kody reviewed. The approval check gives it back without a new
 * review.
 */
export const APPROVAL_RESTORED_REASON =
    'Approved again: the Git provider removed the approval when the branch moved, and the PR still holds the code Kody reviewed.';

/**
 * Hosts cap a diff's file list; the smallest cap is GitHub's compare, at 300.
 * Two lists that long may be cut alike, so the files past the cut go
 * uncompared. A shorter reviewed list never passes, because the current
 * list's files missing from it read as new.
 */
export const RESTORE_MAX_FILES = 300;

/** Shorter than this, a sha prefix may match more than one commit. */
const MIN_SHORT_SHA = 7;

/**
 * The same commit, by full sha or by prefix: Bitbucket Cloud names a PR's
 * head and base with 12 characters, while the review stores the full sha.
 */
export function sameCommit(
    a: string | undefined | null,
    b: string | undefined | null,
): boolean {
    if (!a || !b) return false;
    if (a === b) return true;
    const [short, full] = a.length < b.length ? [a, b] : [b, a];
    return short.length >= MIN_SHORT_SHA && full.startsWith(short);
}

/** Where Kody approved: the head and base the approval was given on. */
export type ApprovedAt = { reviewedHeadSha?: string; reviewedBaseSha?: string };

/**
 * Where Kody last approved on a run: the approval check's approval, the one a
 * later hold replaced, or else the review's own. The review's approval counts
 * only while no approval check approved after it.
 */
export function lastKodyApproval(
    data:
        | {
              approvalRecheck?: {
                  kind?: string;
                  reviewedHeadSha?: string;
                  reviewedBaseSha?: string;
                  lastApproved?: ApprovedAt;
              };
              approvalDecision?: {
                  kind?: string;
                  reviewedHeadSha?: string;
                  reviewedBaseSha?: string;
              };
              kodyApproved?: { headSha?: string; baseSha?: string };
          }
        | null
        | undefined,
): ApprovedAt | undefined {
    const recheck = data?.approvalRecheck;
    if (recheck?.kind === 'approve')
        return {
            reviewedHeadSha: recheck.reviewedHeadSha,
            reviewedBaseSha: recheck.reviewedBaseSha,
        };
    if (recheck?.lastApproved) return recheck.lastApproved;
    const own = data?.approvalDecision;
    const kody = data?.kodyApproved;
    if (own ? own.kind !== 'approve' : !kody?.headSha) return undefined;
    // One record gives the whole pair: two records may name two snapshots.
    if (own?.reviewedHeadSha)
        return {
            reviewedHeadSha: own.reviewedHeadSha,
            reviewedBaseSha: own.reviewedBaseSha,
        };
    if (!kody?.headSha) return undefined;
    return { reviewedHeadSha: kody.headSha, reviewedBaseSha: kody.baseSha };
}

/** A list the interdiff reported, and empty: a missing one is no evidence. */
const none = (list: readonly unknown[] | undefined) =>
    Array.isArray(list) && list.length === 0;

/**
 * The PR diff now and the one Kody reviewed carry the same changes, as the
 * rebase interdiff reads them: nothing new to review, and nothing reviewed
 * that left the PR. A diff that could not be read is not the same.
 */
export function holdsReviewedCode(
    interdiff:
        | {
              files: readonly unknown[];
              revertedFiles: readonly unknown[];
              droppedFiles: readonly unknown[];
              renamedFiles?: readonly unknown[];
              statusChangedFiles?: readonly unknown[];
              incompleteFiles?: readonly unknown[];
              reshapedFiles?: readonly unknown[];
              currentFiles?: readonly unknown[];
          }
        | null
        | undefined,
): boolean {
    return (
        !!interdiff &&
        interdiff.files.length === 0 &&
        interdiff.revertedFiles.length === 0 &&
        interdiff.droppedFiles.length === 0 &&
        none(interdiff.renamedFiles) &&
        none(interdiff.statusChangedFiles) &&
        none(interdiff.incompleteFiles) &&
        none(interdiff.reshapedFiles) &&
        Array.isArray(interdiff.currentFiles) &&
        interdiff.currentFiles.length < RESTORE_MAX_FILES
    );
}

/**
 * The review's shared risk assessment, carried to the commits that hold the
 * same code. The description and settings it was made with stay as they were,
 * so a change to either still makes it stale. An assessment of other commits
 * than the reviewed ones is not carried: no assessment is left, and the
 * approval waits for one.
 */
export function riskAtSnapshot(
    risk: RiskAssessmentResult | undefined,
    reviewed: { headSha: string; baseSha: string },
    snapshot: { headSha: string; baseSha: string },
): RiskAssessmentResult | undefined {
    if (!risk || risk.status === 'disabled' || !risk.snapshot) return risk;
    if (
        !sameCommit(risk.snapshot.headSha, reviewed.headSha) ||
        !sameCommit(risk.snapshot.baseSha, reviewed.baseSha)
    )
        return undefined;
    return {
        ...risk,
        snapshot: {
            ...risk.snapshot,
            headSha: snapshot.headSha,
            baseSha: snapshot.baseSha,
        },
    } as RiskAssessmentResult;
}

/** The old approval risk levels, carried the same way. */
export function approvalRiskAtHead(
    risk: ApprovalRiskAssessment | undefined,
    headSha: string,
): ApprovalRiskAssessment | undefined {
    return risk ? { ...risk, reviewedHeadSha: headSha } : risk;
}
