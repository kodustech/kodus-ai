import { AutomationCodeReviewService } from './automationCodeReview';

/**
 * The approval cron reads the latest execution, not the pipeline context, so
 * the "does this partial error block approval" answer has to travel with the
 * execution. Without it a summary-only partial review is stored as
 * PARTIAL_ERROR and the cron holds a review the pipeline approved (#2408).
 */
describe('AutomationCodeReviewService — reviewApprovalBlocked', () => {
    const service = Object.create(
        AutomationCodeReviewService.prototype,
    ) as AutomationCodeReviewService;

    const payload = {
        platformType: 'GITHUB',
        organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
        pullRequest: { number: 7 },
        repository: { id: '42' },
    };

    const build = (result: unknown) =>
        (
            service as unknown as {
                _buildExecutionData: (
                    payload: unknown,
                    result: unknown,
                ) => Record<string, unknown>;
            }
        )._buildExecutionData(payload, result);

    it('persists the handler’s non-blocking answer', () => {
        const data = build({ reviewApprovalBlocked: false });

        expect(data.reviewApprovalBlocked).toBe(false);
    });

    it('persists a blocking answer', () => {
        const data = build({ reviewApprovalBlocked: true });

        expect(data.reviewApprovalBlocked).toBe(true);
    });

    it('leaves the marker off a result that does not carry it', () => {
        expect(build({})).not.toHaveProperty('reviewApprovalBlocked');
    });
});

/**
 * The review stage posts its approval note even when file comment creation
 * failed and no commit was analyzed. The run has to keep that decision, or the
 * PR page and the list read an older run and disagree with the comment.
 */
describe('AutomationCodeReviewService — approvalDecision of a run with no analyzed commit', () => {
    const service = Object.create(
        AutomationCodeReviewService.prototype,
    ) as AutomationCodeReviewService;
    const payload = {
        platformType: 'GITHUB',
        organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
        pullRequest: { number: 7 },
        repository: { id: '42' },
    };
    const build = (result: unknown) =>
        (service as any)._buildExecutionData(payload, result);
    const hold = { kind: 'hold', reason: 'No approval policy matched.' };

    it('keeps the decision when lastAnalyzedCommit is null', () => {
        const data = build({
            lastAnalyzedCommit: null,
            approvalDecision: hold,
        });
        expect(data.approvalDecision).toEqual(hold);
        expect(data).not.toHaveProperty('lastAnalyzedCommit');
        expect(data).not.toHaveProperty('commentId');
    });

    it('keeps it, as before, when the commit is valid', () => {
        const data = build({
            lastAnalyzedCommit: { sha: 'abc' },
            approvalDecision: hold,
        });
        expect(data.approvalDecision).toEqual(hold);
        expect(data.lastAnalyzedCommit).toEqual({ sha: 'abc' });
    });

    it('stores nothing when the run decided nothing', () => {
        expect(build({ lastAnalyzedCommit: null })).not.toHaveProperty(
            'approvalDecision',
        );
    });
});

/**
 * The approval cron finds the PRs Kody approved by this mark, and puts the
 * approval back when the host drops it on an equivalent push (#3101).
 */
describe('AutomationCodeReviewService — kodyApproved', () => {
    const service = Object.create(
        AutomationCodeReviewService.prototype,
    ) as AutomationCodeReviewService;
    const payload = {
        platformType: 'GITHUB',
        organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
        pullRequest: { number: 7 },
        repository: { id: '42' },
    };
    const build = (result: unknown) =>
        (service as any)._buildExecutionData(payload, result);

    it('persists the pair Kody approved', () => {
        const kodyApproved = { headSha: 'head-1', baseSha: 'base-1' };
        const data = build({
            lastAnalyzedCommit: { sha: 'head-1' },
            kodyApproved,
        });
        expect(data.kodyApproved).toEqual(kodyApproved);
    });

    it('stores nothing when Kody did not approve', () => {
        expect(
            build({ lastAnalyzedCommit: { sha: 'head-1' } }),
        ).not.toHaveProperty('kodyApproved');
    });
});
