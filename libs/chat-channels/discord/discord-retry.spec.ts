import { retried } from './discord-retry';

const refusal = (status: number, message = '') =>
    Object.assign(new Error('Discord API error'), {
        originalError: { status, message },
    });

function setup(...answers: unknown[]) {
    const call = jest.fn(async () => {
        const next = answers.length > 1 ? answers.shift() : answers[0];
        if (next instanceof Error) throw next;
        return next as Response;
    });
    const wait = jest.fn(async (_ms: number) => undefined);
    return { call, wait, send: retried(call, wait) };
}

describe('retried', () => {
    it('sends again what was rate limited, after the wait Discord asks for', async () => {
        const { send, call, wait } = setup(
            refusal(
                429,
                '{"message":"slow","retry_after": 3.2,"global":false}',
            ),
            'ok',
        );
        expect(await send('/channels/1/messages', 'POST', { a: 1 })).toBe('ok');
        expect(call).toHaveBeenCalledTimes(2);
        expect(call).toHaveBeenLastCalledWith('/channels/1/messages', 'POST', {
            a: 1,
        });
        expect(wait.mock.calls[0][0]).toBeGreaterThanOrEqual(3200);
        expect(wait.mock.calls[0][0]).toBeLessThan(3800);
    });

    it('reads again when Discord fails, and never writes twice', async () => {
        const read = setup(refusal(503), new Error('socket hang up'), 'ok');
        expect(await read.send('/channels/1', 'GET')).toBe('ok');

        const write = setup(refusal(503));
        await expect(write.send('/x', 'POST')).rejects.toThrow();
        expect(write.call).toHaveBeenCalledTimes(1);
    });

    it('gives up on what stays refused, and at once on what is not allowed', async () => {
        const limited = setup(refusal(429, '{}'));
        await expect(limited.send('/x', 'POST')).rejects.toThrow();
        expect(limited.call).toHaveBeenCalledTimes(5);

        const denied = setup(refusal(403));
        await expect(denied.send('/x', 'GET')).rejects.toThrow();
        expect(denied.call).toHaveBeenCalledTimes(1);
    });
});
