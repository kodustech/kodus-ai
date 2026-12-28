import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import { EnqueueWebhookUseCase } from './enqueue-webhook.use-case';

/**
 * The webhooks app only reads the signature; the worker checks it from the
 * job, so it must travel with the job and stay out of the error log (it can
 * carry the whole body).
 */
describe('EnqueueWebhookUseCase — signature', () => {
    const setup = () => {
        const jobQueueService = {
            enqueue: jest.fn().mockResolvedValue(undefined),
        };
        const useCase = new EnqueueWebhookUseCase(jobQueueService as any);
        const error = jest
            .spyOn((useCase as any).logger, 'error')
            .mockImplementation();
        return { useCase, jobQueueService, error };
    };

    it('stores the signature on the job for the worker', async () => {
        const { useCase, jobQueueService } = setup();
        const signature = {
            kind: 'hmac',
            digest: 'ab',
            rawBody: 'e30=',
        } as const;

        await useCase.execute({
            platformType: PlatformType.GITHUB,
            event: 'pull_request',
            payload: { action: 'opened' },
            signature,
        });

        expect(jobQueueService.enqueue).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: {
                    platformType: PlatformType.GITHUB,
                    event: 'pull_request',
                    signature,
                },
            }),
        );
    });

    it('stores an unsigned delivery as null', async () => {
        const { useCase, jobQueueService } = setup();

        await useCase.execute({
            platformType: PlatformType.GITLAB,
            event: 'Merge Request Hook',
            payload: {},
        });

        expect(
            jobQueueService.enqueue.mock.calls[0][0].metadata.signature,
        ).toBeNull();
    });

    it('keeps the signature out of the log when enqueueing fails', async () => {
        const { useCase, jobQueueService, error } = setup();
        jobQueueService.enqueue.mockRejectedValue(new Error('db down'));

        await expect(
            useCase.execute({
                platformType: PlatformType.GITHUB,
                event: 'pull_request',
                payload: { action: 'opened' },
                signature: {
                    kind: 'hmac',
                    digest: 'ab',
                    rawBody: 'c2VjcmV0LWJvZHk=',
                },
            }),
        ).rejects.toThrow('db down');

        const logged = error.mock.calls[0][0] as any;
        expect(logged.metadata.input.signature).toBeUndefined();
        expect(logged.metadata.input.event).toBe('pull_request');
        expect(JSON.stringify(logged.metadata)).not.toContain(
            'c2VjcmV0LWJvZHk=',
        );
    });
});
