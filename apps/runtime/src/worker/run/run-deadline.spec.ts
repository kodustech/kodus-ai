import { untilDeadline } from './run-deadline';

describe('untilDeadline', () => {
    const never = () => new Promise<string>(() => undefined);

    it('answers what the body does when it ends in time, and `late` at the deadline when it does not', async () => {
        await expect(untilDeadline({ deadlineAt: Date.now() + 5_000 }, async () => 'done', () => 'late')).resolves.toBe('done');
        await expect(untilDeadline({ deadlineAt: Date.now() + 10 }, never, () => 'late')).resolves.toBe('late');
    });

    it('does not start the body at or after the deadline, and has no limit without one', async () => {
        const body = jest.fn(async () => 'done');
        await expect(untilDeadline({ deadlineAt: 1_000, now: () => 1_000 }, body, () => 'late')).resolves.toBe('late');
        expect(body).not.toHaveBeenCalled();
        await expect(untilDeadline({}, body, () => 'late')).resolves.toBe('done');
    });

    it("hands the body the caller's cancellation, and an aborted one from the deadline on", async () => {
        const stop = new AbortController();
        let asked: (() => AbortSignal | undefined) | undefined;
        const played = untilDeadline({ deadlineAt: Date.now() + 10, cancellation: () => stop.signal }, (c) => ((asked = c), never()), () => 'late');
        expect(asked!()).toBe(stop.signal);
        await played;
        expect(asked!()!.aborted).toBe(true);
    });

    it("passes the body's own error on", async () => {
        await expect(untilDeadline({ deadlineAt: Date.now() + 5_000 }, async () => Promise.reject(new Error('lost')), () => 'late')).rejects.toThrow('lost');
    });
});
