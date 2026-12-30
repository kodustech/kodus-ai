import { ForgejoController } from './forgejo.controller';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    }),
}));

describe('ForgejoController', () => {
    const makeRes = () => {
        const res: any = {};
        res.status = jest.fn().mockReturnValue(res);
        res.send = jest.fn().mockReturnValue(res);
        return res;
    };

    it('enqueues label changes on a pull request', async () => {
        const enqueue = jest.fn().mockResolvedValue(undefined);
        const controller = new ForgejoController({ execute: enqueue } as any);

        for (const action of [
            'label_updated',
            'label_cleared',
            'assigned',
            'milestoned',
        ]) {
            controller.handleWebhook(
                {
                    headers: { 'x-forgejo-event': 'pull_request' },
                    body: {
                        action,
                        repository: { full_name: 'org/repo' },
                        pull_request: { number: 7 },
                    },
                } as any,
                makeRes(),
            );
        }
        await new Promise((resolve) => setImmediate(resolve));

        expect(enqueue.mock.calls.map(([call]) => call.payload.action)).toEqual(
            ['label_updated', 'label_cleared'],
        );
    });
});
