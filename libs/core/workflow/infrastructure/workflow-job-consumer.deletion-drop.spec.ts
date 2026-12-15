import { WorkflowJobConsumer } from './workflow-job-consumer.service';

function amqpMsg(messageId: string) {
    return {
        properties: { messageId, correlationId: 'corr-1', headers: {} },
    };
}

function makeConsumer(deleting: boolean) {
    const inboxRepository = {
        claim: jest.fn().mockResolvedValue({}),
        findByConsumerAndMessageId: jest.fn().mockResolvedValue(null),
        completeIfHeldBy: jest.fn().mockResolvedValue(undefined),
        releaseIfHeldBy: jest.fn().mockResolvedValue(undefined),
        heartbeat: jest.fn().mockResolvedValue(true),
        releaseAllByInstance: jest.fn().mockResolvedValue(0),
    };
    const jobProcessor = { process: jest.fn().mockResolvedValue(undefined) };
    const jobRepository = {
        update: jest.fn().mockResolvedValue(undefined),
        findOne: jest.fn().mockResolvedValue(null),
        failIfProcessing: jest.fn().mockResolvedValue(true),
    };
    const observability = {
        setContext: jest.fn(),
        runInSpan: jest.fn(async (_name: string, fn: (span: any) => unknown) =>
            fn({ setAttributes: jest.fn() }),
        ),
    };
    const consumer = new WorkflowJobConsumer(
        jobProcessor as any,
        inboxRepository as any,
        jobRepository as any,
        observability as any,
        {
            protectTask: jest.fn().mockResolvedValue(undefined),
            unprotectTask: jest.fn().mockResolvedValue(undefined),
        } as any,
    );
    const guard = { isDeleting: jest.fn().mockResolvedValue(deleting) };
    (consumer as any).deletionGuard = guard;
    return { consumer, inboxRepository, jobProcessor, jobRepository, guard };
}

describe('WorkflowJobConsumer drop for deleting organizations', () => {
    it('acks a message of a deleting or deleted organization before any claim', async () => {
        const {
            consumer,
            inboxRepository,
            jobProcessor,
            jobRepository,
            guard,
        } = makeConsumer(true);

        await expect(
            consumer.handleCodeReviewJob(
                { jobId: 'job-1', organizationId: 'org-gone' },
                amqpMsg('msg-1') as never,
            ),
        ).resolves.toBeUndefined();

        expect(guard.isDeleting).toHaveBeenCalledWith('org-gone');
        expect(inboxRepository.claim).not.toHaveBeenCalled();
        expect(jobProcessor.process).not.toHaveBeenCalled();
        expect(jobRepository.update).not.toHaveBeenCalled();
    });

    it('processes a live organization as before', async () => {
        const { consumer, inboxRepository, jobProcessor } = makeConsumer(false);

        await consumer.handleCodeReviewJob(
            { jobId: 'job-1', organizationId: 'org-live' },
            amqpMsg('msg-1') as never,
        );

        expect(inboxRepository.claim).toHaveBeenCalled();
        expect(jobProcessor.process).toHaveBeenCalled();
    });
});
