import { AutomationMessage } from '@libs/automation/domain/automation/enum/automation-status';
import { KODY_IDENTIFIERS } from '@libs/common/utils/kody-identifiers';
import { PlatformType } from '@libs/core/domain/enums';
import { PipelineReasons } from '@libs/core/infrastructure/pipeline/constants/pipeline-reasons.const';
import {
    SkipReason,
    isSkipReason,
} from '@libs/code-review/pipeline/constants/skip-reason';

import { SKIP_NOTICES, skipNoticeBody } from './skip-notices';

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
        for (const reason of Object.values(SkipReason)) {
            expect(SKIP_NOTICES[reason]).toBeDefined();
        }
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

        expect(
            body.startsWith(
                `\`${KODY_IDENTIFIERS.MARKDOWN_IDENTIFIERS.BITBUCKET}\`\n\n## Kody skipped this review`,
            ),
        ).toBe(true);
        expect(body).not.toContain('<!--');
    });

    it('names the provider that throttled or could not return the changes', () => {
        expect(
            skipNoticeBody(
                SkipReason.PROVIDER_RATE_LIMITED,
                context({ platformType: PlatformType.AZURE_REPOS }),
            ),
        ).toContain('Azure Repos limited how many requests Kody can make');
        expect(
            skipNoticeBody(
                SkipReason.CHANGES_UNREADABLE,
                context({ platformType: PlatformType.GITLAB }),
            ),
        ).toContain("GitLab did not return this PR's changes in full");
    });

    it('names the target branch, without the Azure refs/heads/ prefix', () => {
        expect(
            skipNoticeBody(
                SkipReason.BRANCH_MISMATCH,
                context({
                    platformType: PlatformType.AZURE_REPOS,
                    pullRequest: { base: { ref: 'refs/heads/release/2.1' } },
                }),
            ),
        ).toContain('This PR targets `release/2.1`,');
    });

    it('keeps a branch name from breaking out of its code span', () => {
        const body = skipNoticeBody(
            SkipReason.BRANCH_MISMATCH,
            context({ pullRequest: { base: { ref: 'a`b\nc' } } }),
        );

        expect(body).toContain('This PR targets `a b c`,');
    });

    it('names the ignored keyword the title matched, in any case', () => {
        const body = skipNoticeBody(
            SkipReason.TITLE_IGNORED,
            context({
                pullRequest: { title: '[WIP] hive dates' },
                codeReviewConfig: { ignoredTitleKeywords: ['release', 'wip'] },
            }),
        );

        expect(body).toContain('The title contains `wip`,');
    });

    it('still explains a title skip when the keyword cannot be found', () => {
        const body = skipNoticeBody(SkipReason.TITLE_IGNORED, context());

        expect(body).toContain(
            "The title contains a keyword this repository's Kody settings skip.",
        );
    });

    it('states the file limit', () => {
        expect(skipNoticeBody(SkipReason.TOO_MANY_FILES, context())).toContain(
            'more than 2,000 files',
        );
    });

    it.each([SkipReason.NO_FILES_CHANGED, SkipReason.NO_CHANGED_FILES_IN_PR])(
        '%s after an earlier review says nothing changed since it',
        (reason) => {
            const body = skipNoticeBody(
                reason,
                context({ lastExecution: { lastAnalyzedCommit: 'abc123' } }),
            );

            expect(body).toContain(
                'Nothing in this PR changed since Kody last reviewed it.',
            );
            expect(body).not.toContain('This PR has no changed files');
        },
    );

    it('a PR never reviewed before has no changed files Kody can review', () => {
        const body = skipNoticeBody(SkipReason.NO_FILES_CHANGED, context());

        expect(body).toContain(
            'This PR has no changed files Kody can review. Deleted files are not reviewed.',
        );
    });

    it('recognizes only the reasons it has a notice for', () => {
        expect(isSkipReason(SkipReason.DRAFT)).toBe(true);
        expect(isSkipReason('no_new_commits')).toBe(false);
        expect(isSkipReason(undefined)).toBe(false);
    });
});
