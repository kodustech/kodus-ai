import { CodeReviewFeedbackConsumer } from './codeReviewFeedback.consumer';

jest.mock(
    '@libs/code-review/application/use-cases/codeReviewFeedback/save-feedback.use-case',
    () => ({ SaveCodeReviewFeedbackUseCase: class {} }),
);

function make(deleting: boolean) {
    const save = { execute: jest.fn().mockResolvedValue(undefined) };
    const observability = {
        setContext: jest.fn(),
        runInSpan: jest.fn(async (_n: string, fn: (s: any) => unknown) =>
            fn({ setAttributes: jest.fn() }),
        ),
    };
    const consumer = new CodeReviewFeedbackConsumer(
        save as any,
        observability as any,
    );
    (consumer as any).deletionGuard = {
        isDeleting: jest.fn().mockResolvedValue(deleting),
    };
    return { consumer, save };
}

const amqp = { properties: { messageId: 'm-1', headers: {} } } as any;

describe('CodeReviewFeedbackConsumer and deleting organizations', () => {
    it('drops the reaction sync of an organization being deleted', async () => {
        const { consumer, save } = make(true);
        await consumer.handleSyncCodeReviewReactions(
            { payload: { organizationId: 'org-gone', teamId: 't' } },
            amqp,
        );
        expect(save.execute).not.toHaveBeenCalled();
    });

    it('syncs a live organization', async () => {
        const { consumer, save } = make(false);
        await consumer.handleSyncCodeReviewReactions(
            { payload: { organizationId: 'org-live', teamId: 't' } },
            amqp,
        );
        expect(save.execute).toHaveBeenCalled();
    });
});
