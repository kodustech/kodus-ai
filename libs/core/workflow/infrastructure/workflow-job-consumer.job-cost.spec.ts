import { updateActivity } from '@libs/core/infrastructure/activity/activity-registry';

import { WorkflowJobConsumer } from './workflow-job-consumer.service';

function run(process: () => Promise<void>) {
    const inbox = {
        claim: jest.fn().mockResolvedValue({}),
        completeIfHeldBy: jest.fn().mockResolvedValue(undefined),
        releaseIfHeldBy: jest.fn().mockResolvedValue(undefined),
    };
    const consumer = new WorkflowJobConsumer(
        { process } as any,
        inbox as any,
        { update: jest.fn().mockResolvedValue(undefined) } as any,
        {
            setContext: jest.fn(),
            runInSpan: (_: string, fn: (span: any) => unknown) =>
                fn({ setAttributes: jest.fn() }),
        } as any,
        {
            protectTask: jest.fn().mockResolvedValue(undefined),
            unprotectTask: jest.fn().mockResolvedValue(undefined),
        } as any,
    );
    const log = jest
        .spyOn((consumer as any).logger, 'log')
        .mockImplementation(() => undefined);
    jest.spyOn((consumer as any).logger, 'error').mockImplementation(
        () => undefined,
    );
    const done: Promise<void> = (consumer as any).handleWorkflowJob(
        'consumer-1',
        'queue-1',
        { jobId: 'job-1' },
        { properties: { messageId: 'm-1', headers: {} } },
    );
    const costLines = () =>
        log.mock.calls
            .map(([line]: any[]) => line)
            .filter((line) => line.context === 'JobCost');
    return { done, costLines };
}

describe('WorkflowJobConsumer job cost line', () => {
    const review = async () =>
        updateActivity({
            workflowType: 'CODE_REVIEW',
            organizationId: 'org-1',
            prNumber: 7,
        });

    it('writes one line per job, naming its org and PR', async () => {
        const { done, costLines } = run(review);
        await done;

        expect(costLines()).toHaveLength(1);
        expect(costLines()[0].metadata).toMatchObject({
            jobId: 'job-1',
            queue: 'queue-1',
            workflowType: 'CODE_REVIEW',
            organizationId: 'org-1',
            prNumber: 7,
            outcome: 'ok',
        });
    });

    it('writes it for a job that fails, and still fails the job', async () => {
        const { done, costLines } = run(async () => {
            await review();
            throw new TypeError('boom');
        });
        await expect(done).rejects.toThrow('boom');

        expect(costLines()).toHaveLength(1);
        expect(costLines()[0].metadata).toMatchObject({
            prNumber: 7,
            outcome: 'error',
            errorName: 'TypeError',
        });
    });
});
