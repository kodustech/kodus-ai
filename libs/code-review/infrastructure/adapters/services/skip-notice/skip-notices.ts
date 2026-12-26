import { AutomationMessage } from '@libs/automation/domain/automation/enum/automation-status';
import { publicName } from '@libs/code-review/domain/public-name';
import { codeHostLabel } from '@libs/code-review/infrastructure/adapters/services/code-host-credential-alert.service';
import { CodeReviewPipelineContext } from '@libs/code-review/pipeline/context/code-review-pipeline.context';
import {
    MAX_REVIEW_FILES,
    SkipReason,
} from '@libs/code-review/pipeline/constants/skip-reason';
import { CodeReviewConfig } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { PipelineReasons } from '@libs/core/infrastructure/pipeline/constants/pipeline-reasons.const';
import { kodyCommentBody } from '@libs/core/infrastructure/pipeline/constants/pipeline-comments.const';

/**
 * What a skip notice reads from the run. The handler passes only this, so
 * the run's free-form content (PR body, instructions, prompts) never reaches
 * the notice.
 */
export type SkipNoticeContext = Pick<
    CodeReviewPipelineContext,
    | 'organizationAndTeamData'
    | 'repository'
    | 'platformType'
    | 'origin'
    | 'teamAutomationId'
    | 'triggerCommentId'
> & {
    pullRequest: {
        number: number;
        title?: string;
        base?: { ref?: string; sha?: string };
        head?: { sha?: string };
    };
    /** Set once the run loaded its review settings. */
    codeReviewConfig?: Pick<CodeReviewConfig, 'ignoredTitleKeywords'>;
    lastExecution?: { lastAnalyzedCommit?: unknown };
    pipelineMetadata?: { forceFullRerun?: boolean };
};

export const skipNoticeContext = (
    context: CodeReviewPipelineContext,
): SkipNoticeContext => {
    const { pullRequest, codeReviewConfig, lastExecution } = context;
    return {
        organizationAndTeamData: context.organizationAndTeamData,
        repository: context.repository,
        platformType: context.platformType,
        origin: context.origin,
        teamAutomationId: context.teamAutomationId,
        triggerCommentId: context.triggerCommentId,
        pullRequest: {
            number: pullRequest?.number,
            title: pullRequest?.title,
            base: { ref: pullRequest?.base?.ref, sha: pullRequest?.base?.sha },
            head: { sha: pullRequest?.head?.sha },
        },
        codeReviewConfig: codeReviewConfig
            ? { ignoredTitleKeywords: codeReviewConfig.ignoredTitleKeywords }
            : undefined,
        lastExecution: lastExecution
            ? { lastAnalyzedCommit: lastExecution.lastAnalyzedCommit }
            : undefined,
        pipelineMetadata: {
            forceFullRerun: context.pipelineMetadata?.forceFullRerun,
        },
    };
};

type NoticeContext = Pick<
    SkipNoticeContext,
    | 'platformType'
    | 'pullRequest'
    | 'codeReviewConfig'
    | 'lastExecution'
    | 'pipelineMetadata'
>;

type SkipNotice = {
    /** What the Kodus UI records for the run, quoted so both say the same. */
    label: string;
    why: (context: NoticeContext) => string;
    next: string;
};

const withoutPeriod = (text: string) => text.replace(/\.$/, '');

const targetBranch = (context: NoticeContext) =>
    String(context.pullRequest?.base?.ref ?? '').replace(/^refs\/heads\//, '');

const matchedTitleKeyword = (context: NoticeContext) => {
    const title = String(context.pullRequest?.title ?? '').toLowerCase();
    return context.codeReviewConfig?.ignoredTitleKeywords?.find(
        (keyword) => keyword && title.includes(keyword.toLowerCase()),
    );
};

const FORCE_REVIEW_AGAIN =
    'Push a code change, or comment `@kody review --force` to review the whole PR again.';

const NO_FILES: Omit<SkipNotice, 'label'> = {
    // After a review, a run reads only what changed since it, unless it was
    // asked to review the whole PR again.
    why: (context) =>
        context.lastExecution?.lastAnalyzedCommit &&
        !context.pipelineMetadata?.forceFullRerun
            ? 'Kody found nothing new to review since its last review of this PR.'
            : 'This PR has no changed files Kody can review. Deleted files are not reviewed.',
    next: 'Push a change, or comment `@kody review --force` to review the whole PR.',
};

export const SKIP_NOTICES: Record<SkipReason, SkipNotice> = {
    [SkipReason.ONLY_MERGE_COMMITS]: {
        label: PipelineReasons.COMMITS.ONLY_MERGE.message,
        why: () =>
            'The new commits only merge another branch into this one, so there is no new change to review.',
        next: 'Push a code change, or comment `@kody review --force` to review the PR now.',
    },
    [SkipReason.REBASE_NO_CHANGES]: {
        label: PipelineReasons.COMMITS.REBASE_NO_CHANGES.message,
        why: () =>
            'The rebase or force push changed nothing in the code Kody already reviewed.',
        next: FORCE_REVIEW_AGAIN,
    },
    [SkipReason.REBASE_ONLY_REMOVALS]: {
        label: PipelineReasons.COMMITS.REBASE_ONLY_REMOVALS.message,
        why: () =>
            'The rebase or force push only took reviewed changes out of the PR, and added nothing new to review.',
        next: FORCE_REVIEW_AGAIN,
    },
    [SkipReason.PROVIDER_RATE_LIMITED]: {
        label: PipelineReasons.COMMITS.PROVIDER_RATE_LIMITED.message,
        why: (context) =>
            `${codeHostLabel(context.platformType)} limited how many requests Kody can make, so it could not read this PR.`,
        next: 'Comment `@kody review` in a few minutes to try again.',
    },
    [SkipReason.CHANGES_UNREADABLE]: {
        label: PipelineReasons.FILES.UNREADABLE.message,
        why: (context) =>
            `${codeHostLabel(context.platformType)} did not return this PR's changes in full, so Kody could not read them.`,
        next: 'Comment `@kody review` to try again.',
    },
    [SkipReason.NO_FILES_CHANGED]: {
        label: PipelineReasons.FILES.NO_CHANGES.message,
        ...NO_FILES,
    },
    [SkipReason.NO_CHANGED_FILES_IN_PR]: {
        label: withoutPeriod(AutomationMessage.NO_FILES_IN_PR),
        ...NO_FILES,
    },
    [SkipReason.ALL_FILES_IGNORED]: {
        label: PipelineReasons.FILES.ALL_IGNORED.message,
        why: () =>
            "Every file this PR changes matches a path this repository's Kody settings ignore.",
        next: 'If these files should be reviewed, ask a Kodus admin to change Ignored files.',
    },
    [SkipReason.TOO_MANY_FILES]: {
        label: PipelineReasons.FILES.TOO_MANY.message,
        why: () =>
            `This PR changes more than ${MAX_REVIEW_FILES.toLocaleString('en-US')} files, the most Kody reviews in one PR.`,
        next: 'Split it into smaller PRs.',
    },
    [SkipReason.DRAFT]: {
        label: PipelineReasons.CONFIG.DRAFT.message,
        why: () =>
            "This PR is a draft, and this repository's Kody settings don't review drafts.",
        next: 'Mark it ready for review, or comment `@kody review` to review it now.',
    },
    [SkipReason.TITLE_IGNORED]: {
        label: PipelineReasons.CONFIG.IGNORED_TITLE.message,
        why: (context) => {
            const keyword = matchedTitleKeyword(context);
            return keyword
                ? `The title contains ${publicName(keyword)}, a keyword this repository's Kody settings skip.`
                : "The title contains a keyword this repository's Kody settings skip.";
        },
        next: 'Comment `@kody review` to review it anyway, or remove the keyword before your next push.',
    },
    [SkipReason.BRANCH_MISMATCH]: {
        label: PipelineReasons.CONFIG.BRANCH_MISMATCH.message,
        why: (context) =>
            `This PR targets ${publicName(targetBranch(context))}, a branch this repository's Kody settings don't review.`,
        next: 'Comment `@kody review` to review it anyway, or ask a Kodus admin to add the branch to Base Branches.',
    },
    [SkipReason.MANUAL_CADENCE]: {
        label: withoutPeriod(AutomationMessage.MANUAL_REQUIRED_TO_START),
        why: () => 'This repository reviews new pushes only when asked.',
        next: 'Comment `@kody start-review` to review the latest changes.',
    },
};

/** The comment that tells the PR why Kody skipped it. */
export const skipNoticeBody = (
    reason: SkipReason,
    context: NoticeContext,
): string => {
    const notice = SKIP_NOTICES[reason];
    return kodyCommentBody(
        '## Kody skipped this review\n\n' +
            `${notice.why(context)}\n\n` +
            `${notice.next}\n\n` +
            `Recorded in Kodus as: ${notice.label}.`,
        context.platformType,
    );
};
