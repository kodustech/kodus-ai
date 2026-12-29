import { CanaryLeakError } from '../canary/canary';
import { LATE_HALT_MS, untilDeadline } from './run-deadline';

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

    // Behavior: a call open at the deadline that brought a canary back stops the Run; any other late answer is dropped.
    it('waits a little for a late answer that stops the Run, and for no other', async () => {
        const at = () => ({ deadlineAt: Date.now() + 10 });
        const after = <T>(answer: () => T | Promise<T>) => () => new Promise<T>((resolve, reject) => setTimeout(() => Promise.resolve().then(answer).then(resolve, reject), 40));
        const halts = (r: string) => r === 'leaked';
        await expect(untilDeadline(at(), after(() => 'leaked'), () => 'late', halts)).resolves.toBe('leaked');
        await expect(untilDeadline(at(), after(() => 'done'), () => 'late', halts)).resolves.toBe('late');
        await expect(untilDeadline(at(), after<string>(() => Promise.reject(new CanaryLeakError('exec_output'))), () => 'late', halts)).rejects.toBeInstanceOf(CanaryLeakError);
        await expect(untilDeadline(at(), after<string>(() => Promise.reject(new Error('lost'))), () => 'late', halts)).resolves.toBe('late');
        jest.useFakeTimers();
        try {
            const hung = untilDeadline(at(), never, () => 'late', halts);
            await jest.advanceTimersByTimeAsync(10 + LATE_HALT_MS);
            await expect(hung).resolves.toBe('late');
        } finally {
            jest.useRealTimers();
        }
    });

    it("passes the body's own error on", async () => {
        await expect(untilDeadline({ deadlineAt: Date.now() + 5_000 }, async () => Promise.reject(new Error('lost')), () => 'late')).rejects.toThrow('lost');
    });
});
