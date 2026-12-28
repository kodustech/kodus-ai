/**
 * What a Run keeps of its 45 min (RUN_TIMEOUT_MS) to say what it found: its tests stop this long before the sweeper
 * would end it, so the Run classifies its findings, decides and publishes instead of being cancelled with nothing.
 */
export const RUN_REPORT_RESERVE_MS = 3 * 60_000;
/** Of that reserve, what the intent classifier may use: past it a finding stays `uncertain`, as when the model is down. */
export const RUN_CLASSIFY_GRACE_MS = 90_000;

export interface UntilDeadline {
    /** Epoch ms, from durable facts (the Run's start); absent: no limit. */
    deadlineAt?: number;
    now?: () => number;
    cancellation?: () => AbortSignal | undefined;
}

/**
 * Plays `body` until `deadlineAt`; at or after it the answer is `late`, whatever `body` is still waiting for. `body` is
 * given the cancellation to ask before each call: the caller's, and aborted from the deadline on, so what is left of it
 * reaches no machine and writes no evidence. Called inside a durable step: a resumed workflow reads the recorded answer.
 */
export async function untilDeadline<T>(o: UntilDeadline, body: (cancellation: UntilDeadline['cancellation']) => Promise<T>, late: () => T): Promise<T> {
    const { deadlineAt } = o;
    if (deadlineAt === undefined) return body(o.cancellation);
    const now = o.now ?? Date.now;
    if (now() >= deadlineAt) return late();
    const over = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reached = new Promise<T>((resolve) => {
        // The timer only wakes it up: `now` says whether the time is over.
        const wait = () => {
            timer = setTimeout(() => {
                if (now() < deadlineAt) return wait();
                over.abort();
                resolve(late());
            }, Math.max(1, deadlineAt - now()));
        };
        wait();
    });
    const played = body(() => (over.signal.aborted ? over.signal : o.cancellation?.()));
    // The body left behind ends on its own (its next call is refused): nobody waits for it.
    played.catch(() => undefined);
    try {
        return await Promise.race([played, reached]);
    } finally {
        clearTimeout(timer);
    }
}
