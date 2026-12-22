// Whether an environment already has a setup on its way, so a second request
// for one answers with it instead of starting another machine.

/**
 * How long a requested setup counts as on its way with no answer from the
 * worker: past the Run queue's timeout (RUNTIME_QUEUE_TIMEOUT_MS, 2 h) and a
 * setup's boot, a request is taken as lost and a new one may start.
 */
export const SETUP_IN_FLIGHT_MAX_MS = 3 * 60 * 60 * 1_000;

const IN_FLIGHT_STATES: ReadonlySet<string> = new Set(['setup_requested', 'setting_up']);

/**
 * The worker's record when it answers the product row's latest request, else undefined (the row's own state stands):
 * - a record of that request or a later one;
 * - an earlier setup that ended at or after the request, once the request is SETUP_IN_FLIGHT_MAX_MS old. A request
 *   made while an earlier setup ran waits for it (the worker's SETUP_TURN_MAX_WAIT_MS, the same 3 h) and then writes
 *   its own record; past that wait it ended without writing one (it never replaces a setup still running), and the
 *   earlier setup's end is the last word. Sooner, that end is not the answer: the setup asked for still starts after
 *   it, and until it does the request stays on its way (a second one is not taken).
 */
export function setupRecordAnswering<R extends { state: string; requestedAt: string; finishedAt?: string }>(
    env: { setupRequestedAt?: string },
    record: R | null | undefined,
    now: Date,
): R | undefined {
    if (!record) return undefined;
    if (!env.setupRequestedAt || record.requestedAt >= env.setupRequestedAt) return record;
    const asked = Date.parse(env.setupRequestedAt);
    const ended = record.state !== 'setting_up' && record.finishedAt ? Date.parse(record.finishedAt) : NaN;
    return ended >= asked && now.getTime() - asked >= SETUP_IN_FLIGHT_MAX_MS ? record : undefined;
}

/**
 * The product row says what was asked last; the worker's record wins once it answers that request (setupRecordAnswering,
 * the same rule as the environment view's state). A setup is on its way while that state is requested or setting up,
 * and the request is younger than SETUP_IN_FLIGHT_MAX_MS.
 */
export function isSetupInFlight(
    env: { state?: string; setupRequestedAt?: string },
    record: { state: string; requestedAt: string; finishedAt?: string } | null | undefined,
    now: Date,
): boolean {
    const ours = setupRecordAnswering(env, record, now);
    const state = ours ? ours.state : env.state;
    const requestedAt = ours?.requestedAt ?? env.setupRequestedAt;
    if (!state || !IN_FLIGHT_STATES.has(state) || !requestedAt) return false;
    const age = now.getTime() - Date.parse(requestedAt);
    return Number.isFinite(age) && age < SETUP_IN_FLIGHT_MAX_MS;
}
