/** A call that Discord keeps refusing is given up on after this many. */
const ATTEMPTS = 5;
/** Longer than Discord asks for in what a bot like this one sends. */
const LONGEST_WAIT_MS = 30_000;

export type DiscordFetch = (
    path: string,
    method: string,
    body?: unknown,
) => Promise<Response>;

/** What the SDK throws when Discord refuses a call. */
interface Refusal {
    originalError?: { status?: number; message?: string };
}

/**
 * The SDK gives up at the first refusal, and the message is lost: five
 * messages in five seconds in a channel are enough. A rate limit says how
 * long to wait, and nothing was done, so any call is sent again. A failure of
 * Discord's own may have happened after the fact: only a read is.
 */
export function retried(
    call: DiscordFetch,
    wait: (ms: number) => Promise<void> = (ms) =>
        new Promise((resolve) => setTimeout(resolve, ms)),
): DiscordFetch {
    return async (path, method, body) => {
        for (let attempt = 1; ; attempt += 1) {
            try {
                return await call(path, method, body);
            } catch (error) {
                const pause = pauseAfter(error, method, attempt);
                if (pause === undefined || attempt === ATTEMPTS) throw error;
                await wait(pause);
            }
        }
    };
}

function pauseAfter(
    error: unknown,
    method: string,
    attempt: number,
): number | undefined {
    const { status, message = '' } = (error as Refusal)?.originalError ?? {};
    const backoff = 500 * 2 ** attempt;
    if (status === 429) {
        const seconds = Number(
            /"retry_after":\s*([\d.]+)/.exec(message)?.[1] ?? NaN,
        );
        const asked = Number.isFinite(seconds) ? seconds * 1000 : backoff;
        // A little apart, so those that waited together do not collide again.
        return Math.min(asked, LONGEST_WAIT_MS) + Math.random() * 500;
    }
    const failed = status === undefined || status >= 500;
    return failed && method === 'GET' ? backoff : undefined;
}
