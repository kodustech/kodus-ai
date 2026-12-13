import { ReactionSyncDeadlineError } from '@libs/code-review/domain/codeReviewFeedback/errors/reaction-sync-aborted.error';
import { CodeReviewFeedbackConsumer } from './codeReviewFeedback.consumer';

it('republishes only unfinished repository/PR pairs after a deadline', async () => {
    const refs = ['a', 'b'].map((repositoryId) => ({
        repositoryId,
        number: 2,
    }));
    const error = new ReactionSyncDeadlineError([], refs);
    const consumer = new CodeReviewFeedbackConsumer(
        { execute: jest.fn().mockRejectedValue(error) } as any,
        {
            runInSpan: (_: string, run: Function) =>
                run({ setAttributes: jest.fn() }),
        } as any,
    );
    const message = {
        payload: { teamId: 'team', automationExecutionsPRs: [1, 2] },
    };
    const raw = { content: Buffer.from(JSON.stringify(message)) };
    await expect(
        consumer.handleSyncCodeReviewReactions(message, raw as any),
    ).rejects.toBe(error);
    expect(JSON.parse(raw.content.toString())).toEqual({
        payload: {
            teamId: 'team',
            automationExecutionsPRs: [2],
            pullRequestRefs: refs,
        },
    });
});
