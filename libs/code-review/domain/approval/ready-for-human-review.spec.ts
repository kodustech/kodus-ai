import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import type { CodeReviewPipelineContext } from '@libs/code-review/pipeline/context/code-review-pipeline.context';
import { readyForHumanReview } from './ready-for-human-review';

const clean = {
    mainReviewCompleted: true,
    noPendingReviewFindings: true,
    statusInfo: { status: AutomationStatus.SUCCESS },
    lastAnalyzedCommit: { sha: 'a' },
    pullRequest: { head: { sha: 'a' }, base: { sha: 'base' } },
    changedFiles: [{ filename: 'example.txt' }],
    lineComments: [],
    errors: [],
    codeReviewConfig: { pullRequestApprovalActive: false },
};

const ready = (patch: Record<string, unknown> = {}) =>
    readyForHumanReview({
        ...clean,
        ...patch,
    } as unknown as CodeReviewPipelineContext);

it('records why the reviewed commit requires a person when automatic approval and labeling are off', () => {
    expect(ready()).toEqual({
        baseSha: 'base',
        headSha: 'a',
        reason: 'Automatic approval is disabled.',
    });
});

it.each([
    { mainReviewCompleted: undefined },
    { mainReviewCompleted: false },
    { noPendingReviewFindings: false },
    { statusInfo: { status: 'error' } },
    { statusInfo: { status: 'partial_error' } },
    { statusInfo: { status: 'skipped' } },
    { statusInfo: {} },
    { lineComments: undefined },
    { lineComments: [{}] },
    { prLevelCommentResults: [{}] },
    { lastAnalyzedCommit: { sha: 'older' } },
    { changedFiles: [] },
    { onlyCustomAgent: 'extra' },
    { errors: [{}] },
    { validSuggestions: [{}] },
    { riskConfigurationUnavailable: true },
])(
    'withholds readiness without current, complete, clean evidence (%j)',
    (patch) => {
        expect(ready(patch)).toBeUndefined();
    },
);

it('uses a positive human-policy disposition and keeps an ordinary hold or approval separate', () => {
    const config = { pullRequestApprovalActive: true };
    const reason = 'The PR changes a file requiring human approval.';
    expect(
        ready({
            codeReviewConfig: config,
            approvalDecision: {
                kind: 'hold',
                reason,
                requiresHumanApproval: true,
            },
        })?.reason,
    ).toBe(reason);
    for (const kind of ['approve', 'hold', 'disabled', 'out-of-scope']) {
        expect(
            ready({
                codeReviewConfig: config,
                approvalDecision: { kind, reason },
            }),
        ).toBeUndefined();
    }
});
