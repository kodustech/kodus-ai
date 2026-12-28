import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { reviewsOnlyIgnoredFiles } from '@libs/code-review/infrastructure/agents/custom-agents/custom-agent-scope';
import type { CodeReviewPipelineContext } from '@libs/code-review/pipeline/context/code-review-pipeline.context';

export function humanReviewCandidate(review: CodeReviewPipelineContext) {
    const config = review.codeReviewConfig;
    const headSha = review.pullRequest?.head?.sha;
    if (
        (review.mainReviewCompleted !== true &&
            review.ultra?.outcome !== 'success') ||
        !review.pullRequest?.base?.sha ||
        !headSha ||
        review.lastAnalyzedCommit?.sha !== headSha ||
        ![AutomationStatus.IN_PROGRESS, AutomationStatus.SUCCESS].includes(
            review.statusInfo?.status,
        ) ||
        review.errors?.length ||
        review.onlyCustomAgent ||
        review.origin === 'cli' ||
        reviewsOnlyIgnoredFiles(review) ||
        !review.changedFiles?.length ||
        !Array.isArray(review.lineComments) ||
        review.lineComments.length ||
        review.prLevelCommentResults?.length ||
        review.validSuggestions?.length ||
        review.validSuggestionsByPR?.length ||
        review.validCrossFileSuggestions?.length ||
        !config ||
        config.reviewSettingsError ||
        review.riskConfigurationUnavailable
    )
        return undefined;

    const reason =
        config.pullRequestApprovalActive === false
            ? 'Automatic approval is disabled.'
            : review.approvalDecision?.requiresHumanApproval
              ? review.approvalDecision.reason
              : undefined;
    return reason
        ? { headSha, baseSha: review.pullRequest.base.sha, reason }
        : undefined;
}

export function readyForHumanReview(review: CodeReviewPipelineContext) {
    if (
        review.statusInfo?.status !== AutomationStatus.SUCCESS ||
        !review.noPendingReviewFindings
    )
        return undefined;
    return humanReviewCandidate(review);
}
