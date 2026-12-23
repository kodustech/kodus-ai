import { BitbucketController } from './bitbucket.controller';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    }),
}));

describe('BitbucketController', () => {
    const makeRes = () => {
        const res: any = {};
        res.status = jest.fn().mockReturnValue(res);
        res.send = jest.fn().mockReturnValue(res);
        return res;
    };

    it('enqueues a resolved comment on a Cloud pull request', async () => {
        const enqueue = jest.fn().mockResolvedValue(undefined);
        const controller = new BitbucketController({
            execute: enqueue,
        } as any);

        for (const event of [
            'pullrequest:comment_resolved',
            'pullrequest:comment_reopened',
        ]) {
            controller.handleWebhook(
                {
                    headers: { 'x-event-key': event },
                    body: {
                        comment: { id: 1 },
                        pullrequest: { id: 7 },
                        repository: { uuid: '{r}' },
                    },
                } as any,
                makeRes(),
            );
        }
        await new Promise((resolve) => setImmediate(resolve));

        expect(enqueue.mock.calls.map(([call]) => call.event)).toEqual([
            'pullrequest:comment_resolved',
        ]);
        expect(enqueue.mock.calls[0][0].payload.isDataCenterEvent).toBe(false);
    });
});
