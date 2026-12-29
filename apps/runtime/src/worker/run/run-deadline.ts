import { CanaryLeakError } from '../canary/canary';
import { SecurityViolationError } from './security-violation';

const LATE = Symbol('late');

/**
 * What a Run keeps of its 45 min (RUN_TIMEOUT_MS) to say what it found: its tests stop this long before the sweeper
 * would end it, so the Run classifies its findings, decides and publishes instead of being cancelled with nothing.
 */
export const RUN_REPORT_RESERVE_MS = 3 * 60_000;
/** Of that reserve, what the intent classifier may use: past it a finding stays `uncertain`, as when the model is down. */
export const RUN_CLASSIFY_GRACE_MS = 90_000;

/** What a call still open at the deadline has to end, so a canary or a security violation it met still stops the Run. */
export const LATE_HALT_MS = 15_000;

export interface UntilDeadline {
    /** Epoch ms, from durable facts (the Run's start); absent: no limit. */
    deadlineAt?: number;
    now?: () => number;
    cancellation?: () => AbortSignal | undefined;
}

/**
 * Plays `body` until `deadlineAt`; at or after it the answer is `late`, whatever `body` is still waiting for. `body` is
 * given the cancellation to ask before each call: the caller's, and aborted from the deadline on, so what is left of it
 * reaches no machine and writes no evidence. With `halts`, the call open at the deadline is waited for LATE_HALT_MS more:
 * an answer it says stops the Run, or a security error, counts whenever it comes; any other is `late`. Called inside a durable step: a resumed workflow reads the recorded answer.
 */
export async function untilDeadline<T>(o: UntilDeadline, body: (cancellation: UntilDeadline['cancellation']) => Promise<T>, late: () => T, halts?: (answer: T) => boolean): Promise<T> {
    const { deadlineAt } = o;
    if (deadlineAt === undefined) return body(o.cancellation);
    const now = o.now ?? Date.now;
    if (now() >= deadlineAt) return late();
    const over = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reached = new Promise<typeof LATE>((resolve) => {
        // The timer only wakes it up: `now` says whether the time is over.
        const wait = () => {
            timer = setTimeout(() => {
                if (now() < deadlineAt) return wait();
                over.abort();
                resolve(LATE);
            }, Math.max(1, deadlineAt - now()));
        };
        wait();
    });
    const played = body(() => (over.signal.aborted ? over.signal : o.cancellation?.()));
    try {
        // The body left behind ends on its own (its next call is refused); the race has already taken its rejection.
        const answer = await Promise.race([played, reached]);
        if (answer !== LATE) return answer as T;
    } finally {
        clearTimeout(timer);
    }
    if (!halts) return late();
    const drained = played.then(
        (answer) => (halts(answer) ? answer : late()),
        (e: unknown) => {
            if (e instanceof CanaryLeakError || e instanceof SecurityViolationError) throw e;
            // Any other error of a call nobody waits for any more is the time that ended.
            return late();
        },
    );
    try {
        return await Promise.race([drained, new Promise<T>((resolve) => (timer = setTimeout(() => resolve(late()), LATE_HALT_MS)))]);
    } finally {
        clearTimeout(timer);
    }
}
