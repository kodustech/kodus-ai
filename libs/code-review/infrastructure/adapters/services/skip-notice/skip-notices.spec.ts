import { AutomationMessage } from '@libs/automation/domain/automation/enum/automation-status';
import { KODY_IDENTIFIERS } from '@libs/common/utils/kody-identifiers';
import { PlatformType } from '@libs/core/domain/enums';
import { PipelineReasons } from '@libs/core/infrastructure/pipeline/constants/pipeline-reasons.const';
import {
    SkipReason,
    isSkipReason,
} from '@libs/code-review/pipeline/constants/skip-reason';

import {
    SKIP_NOTICES,
    skipNoticeBody,
    skipNoticeContext,
} from './skip-notices';

const context = (over: Record<string, unknown> = {}) =>
    ({
        platformType: PlatformType.GITHUB,
        pullRequest: {
            title: 'Add hive inspection dates',
            base: { ref: 'main' },
        },
        codeReviewConfig: undefined,
        ...over,
    }) as any;

describe('skip notices', () => {
    it('has a notice for every reason the PR is told about', () => {
        expect(Object.keys(SKIP_NOTICES).sort()).toEqual(
            Object.values(SkipReason).sort(),
        );
    });

    it('quotes the label Kodus records for each reason', () => {
        expect(SKIP_NOTICES[SkipReason.ONLY_MERGE_COMMITS].label).toBe(
            PipelineReasons.COMMITS.ONLY_MERGE.message,
        );
        expect(SKIP_NOTICES[SkipReason.REBASE_NO_CHANGES].label).toBe(
            PipelineReasons.COMMITS.REBASE_NO_CHANGES.message,
        );
        expect(SKIP_NOTICES[SkipReason.REBASE_ONLY_REMOVALS].label).toBe(
            PipelineReasons.COMMITS.REBASE_ONLY_REMOVALS.message,
        );
        expect(SKIP_NOTICES[SkipReason.PROVIDER_RATE_LIMITED].label).toBe(
            PipelineReasons.COMMITS.PROVIDER_RATE_LIMITED.message,
        );
        expect(SKIP_NOTICES[SkipReason.CHANGES_UNREADABLE].label).toBe(
            PipelineReasons.FILES.UNREADABLE.message,
        );
        expect(SKIP_NOTICES[SkipReason.NO_FILES_CHANGED].label).toBe(
            PipelineReasons.FILES.NO_CHANGES.message,
        );
        expect(SKIP_NOTICES[SkipReason.NO_CHANGED_FILES_IN_PR].label).toBe(
            'No changed files in this pull request',
        );
        expect(AutomationMessage.NO_FILES_IN_PR).toBe(
            `${SKIP_NOTICES[SkipReason.NO_CHANGED_FILES_IN_PR].label}.`,
        );
        expect(SKIP_NOTICES[SkipReason.ALL_FILES_IGNORED].label).toBe(
            PipelineReasons.FILES.ALL_IGNORED.message,
        );
        expect(SKIP_NOTICES[SkipReason.TOO_MANY_FILES].label).toBe(
            PipelineReasons.FILES.TOO_MANY.message,
        );
        expect(SKIP_NOTICES[SkipReason.DRAFT].label).toBe(
            PipelineReasons.CONFIG.DRAFT.message,
        );
        expect(SKIP_NOTICES[SkipReason.TITLE_IGNORED].label).toBe(
            PipelineReasons.CONFIG.IGNORED_TITLE.message,
        );
        expect(SKIP_NOTICES[SkipReason.BRANCH_MISMATCH].label).toBe(
            PipelineReasons.CONFIG.BRANCH_MISMATCH.message,
        );
        expect(AutomationMessage.MANUAL_REQUIRED_TO_START).toBe(
            `${SKIP_NOTICES[SkipReason.MANUAL_CADENCE].label}.`,
        );
    });

    it('writes the heading, why, what to do and the recorded label, with the hidden marker', () => {
        const body = skipNoticeBody(SkipReason.ONLY_MERGE_COMMITS, context());

        expect(body).toBe(
            '## Kody skipped this review\n\n' +
                'The new commits only merge another branch into this one, so there is no new change to review.\n\n' +
                'Push a code change, or comment `@kody review --force` to review the PR now.\n\n' +
                'Recorded in Kodus as: Only Merge Commits.\n\n' +
                `<!-- ${KODY_IDENTIFIERS.MARKDOWN_IDENTIFIERS.DEFAULT} -->`,
        );
    });

    it('opens with the Kody chip on Bitbucket, which shows HTML comments as text', () => {
        const body = skipNoticeBody(
            SkipReason.DRAFT,
            context({ platformType: PlatformType.BITBUCKET }),
        );

        expect(body).toBe(
            `\`${KODY_IDENTIFIERS.MARKDOWN_IDENTIFIERS.BITBUCKET}\`\n\n` +
                '## Kody skipped this review\n\n' +
                "This PR is a draft, and this repository's Kody settings don't review drafts.\n\n" +
                'Mark it ready for review, or comment `@kody review` to review it now.\n\n' +
                'Recorded in Kodus as: Draft PR Skipped.',
        );
    });

    it('names the provider that throttled or could not return the changes', () => {
        expect(
            SKIP_NOTICES[SkipReason.PROVIDER_RATE_LIMITED].why(
                context({ platformType: PlatformType.AZURE_REPOS }),
            ),
        ).toBe(
            'Azure Repos limited how many requests Kody can make, so it could not read this PR.',
        );
        expect(
            SKIP_NOTICES[SkipReason.CHANGES_UNREADABLE].why(
                context({ platformType: PlatformType.GITLAB }),
            ),
        ).toBe(
            "GitLab did not return this PR's changes in full, so Kody could not read them.",
        );
    });

    it('names the target branch, without the Azure refs/heads/ prefix', () => {
        expect(
            SKIP_NOTICES[SkipReason.BRANCH_MISMATCH].why(
                context({
                    platformType: PlatformType.AZURE_REPOS,
                    pullRequest: { base: { ref: 'refs/heads/release/2.1' } },
                }),
            ),
        ).toBe(
            "This PR targets `release/2.1`, a branch this repository's Kody settings don't review.",
        );
    });

    it('keeps a branch name from breaking out of its code span', () => {
        const why = SKIP_NOTICES[SkipReason.BRANCH_MISMATCH].why(
            context({ pullRequest: { base: { ref: 'a`b\nc' } } }),
        );

        expect(why).toBe(
            "This PR targets `a b c`, a branch this repository's Kody settings don't review.",
        );
    });

    it('never cuts a long branch name in half of an emoji', () => {
        const why = SKIP_NOTICES[SkipReason.BRANCH_MISMATCH].why(
            context({
                pullRequest: { base: { ref: 'x'.repeat(119) + '😀tail' } },
            }),
        );

        expect(why).toBe(
            `This PR targets \`${'x'.repeat(119)}\`, a branch this repository's Kody settings don't review.`,
        );
    });

    it('names the ignored keyword the title matched, in any case', () => {
        const why = SKIP_NOTICES[SkipReason.TITLE_IGNORED].why(
            context({
                pullRequest: { title: '[WIP] hive dates' },
                codeReviewConfig: { ignoredTitleKeywords: ['release', 'wip'] },
            }),
        );

        expect(why).toBe(
            "The title contains `wip`, a keyword this repository's Kody settings skip.",
        );
    });

    it('still explains a title skip when the keyword cannot be found', () => {
        expect(SKIP_NOTICES[SkipReason.TITLE_IGNORED].why(context())).toBe(
            "The title contains a keyword this repository's Kody settings skip.",
        );
    });

    it('states the file limit', () => {
        expect(SKIP_NOTICES[SkipReason.TOO_MANY_FILES].why(context())).toBe(
            'This PR changes more than 2,000 files, the most Kody reviews in one PR.',
        );
    });

    const NOTHING_NEW =
        'Kody found nothing new to review since its last review of this PR.';
    const NO_FILES =
        'This PR has no changed files Kody can review. Deleted files are not reviewed.';

    it.each([SkipReason.NO_FILES_CHANGED, SkipReason.NO_CHANGED_FILES_IN_PR])(
        '%s after an earlier review says what Kody read since it',
        (reason) => {
            expect(
                SKIP_NOTICES[reason].why(
                    context({
                        lastExecution: { lastAnalyzedCommit: 'abc123' },
                    }),
                ),
            ).toBe(NOTHING_NEW);
        },
    );

    it.each([SkipReason.NO_FILES_CHANGED, SkipReason.NO_CHANGED_FILES_IN_PR])(
        '%s on a forced full review reads the whole PR, so it has no files',
        (reason) => {
            expect(
                SKIP_NOTICES[reason].why(
                    context({
                        lastExecution: { lastAnalyzedCommit: 'abc123' },
                        pipelineMetadata: { forceFullRerun: true },
                    }),
                ),
            ).toBe(NO_FILES);
        },
    );

    it('a PR never reviewed before has no changed files Kody can review', () => {
        expect(SKIP_NOTICES[SkipReason.NO_FILES_CHANGED].why(context())).toBe(
            NO_FILES,
        );
    });

    it('takes from the run only what a notice reads, never its free-form content', () => {
        const CANARY = 'canary-4c1e9b';
        const run = {
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            repository: { id: 'repo-1', name: 'hive-inventory' },
            platformType: PlatformType.GITLAB,
            origin: 'command',
            teamAutomationId: 'automation-1',
            triggerCommentId: 42,
            pullRequest: {
                number: 7,
                title: 'Add hive inspection dates',
                body: CANARY,
                base: {
                    ref: 'main',
                    sha: 'base-sha',
                    repo: { fullName: CANARY },
                },
                head: { sha: 'head-sha', ref: CANARY },
            },
            codeReviewConfig: {
                ignoredTitleKeywords: ['wip'],
                v2PromptOverrides: { generation: { main: CANARY } },
            },
            lastExecution: { lastAnalyzedCommit: 'abc123', commentId: CANARY },
            pipelineMetadata: {
                forceFullRerun: false,
                reviewDirective: CANARY,
            },
            reviewDirective: CANARY,
            prBodyContext: CANARY,
        } as any;

        const projected = skipNoticeContext(run);

        expect(projected).toEqual({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            repository: { id: 'repo-1', name: 'hive-inventory' },
            platformType: PlatformType.GITLAB,
            origin: 'command',
            teamAutomationId: 'automation-1',
            triggerCommentId: 42,
            pullRequest: {
                number: 7,
                title: 'Add hive inspection dates',
                base: { ref: 'main', sha: 'base-sha' },
                head: { sha: 'head-sha' },
            },
            codeReviewConfig: { ignoredTitleKeywords: ['wip'] },
            lastExecution: { lastAnalyzedCommit: 'abc123' },
            pipelineMetadata: { forceFullRerun: false },
        });
        expect(JSON.stringify(projected)).not.toContain(CANARY);
    });

    it('leaves the settings out of a run that had not loaded them yet', () => {
        const projected = skipNoticeContext({
            ...context(),
            pullRequest: { number: 7 },
        });

        expect(projected.codeReviewConfig).toBeUndefined();
        expect(projected.lastExecution).toBeUndefined();
    });

    it('recognizes only the reasons it has a notice for', () => {
        expect(isSkipReason(SkipReason.DRAFT)).toBe(true);
        expect(isSkipReason('no_new_commits')).toBe(false);
        expect(isSkipReason(undefined)).toBe(false);
    });
});
