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
 * The product row says what was asked last; the worker's record wins once it answers that request (the same rule as
 * the environment view's state). A setup is on its way while that state is requested or setting up, and the request
 * is younger than SETUP_IN_FLIGHT_MAX_MS.
 */
export function isSetupInFlight(
    env: { state?: string; setupRequestedAt?: string },
    record: { state: string; requestedAt: string } | null | undefined,
    now: Date,
): boolean {
    const ours = record && (!env.setupRequestedAt || record.requestedAt >= env.setupRequestedAt) ? record : undefined;
    const state = ours ? ours.state : env.state;
    const requestedAt = ours?.requestedAt ?? env.setupRequestedAt;
    if (!state || !IN_FLIGHT_STATES.has(state) || !requestedAt) return false;
    const age = now.getTime() - Date.parse(requestedAt);
    return Number.isFinite(age) && age < SETUP_IN_FLIGHT_MAX_MS;
}
