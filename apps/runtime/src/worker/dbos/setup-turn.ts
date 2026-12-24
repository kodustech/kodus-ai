/** A workflow of the setup queue, as far as the turn of one environment's setups needs. */
export interface SetupWorkflowLite {
    workflowID: string;
    createdAt: number;
    status: string;
}

/**
 * What a setup does when it starts, given the other setups of its environment (workflow ids `setup:<environmentId>:...`):
 * - `wait`: an earlier setup is running, so it builds after it (the later one builds on the first's cache);
 * - `superseded`: none runs before it, but a newer one already runs or already ended, so this one's result would be
 *   the older one landing last: it ends without building and without writing a record;
 * - `go`: it is the environment's newest running setup;
 * - `expired`: it would wait, but it has waited past SETUP_TURN_MAX_WAIT_MS since it was created (`now`): the earlier
 *   setup is stuck, so this one ends blocked (`setup:turn_timeout`) instead of waiting for ever.
 * A newer setup that is only queued does not supersede this one: it waits behind it.
 */
export type SetupTurn = 'wait' | 'superseded' | 'go' | 'expired';

/**
 * How long a setup waits for an earlier one of its environment, from its workflow's creation: as long as the product
 * keeps a request on its way (the API's SETUP_IN_FLIGHT_MAX_MS, 3 h), past which it takes a new one anyway.
 */
export const SETUP_TURN_MAX_WAIT_MS = 3 * 60 * 60 * 1_000;

const isEarlierThan = (me: SetupWorkflowLite) => (w: SetupWorkflowLite) => w.createdAt < me.createdAt || (w.createdAt === me.createdAt && w.workflowID < me.workflowID);
const peersOf = (me: SetupWorkflowLite, others: readonly SetupWorkflowLite[]) => others.filter((w) => w.workflowID !== me.workflowID && !w.workflowID.endsWith(':admission-rejected'));

/** The earlier setups still running that this one waits for: when it expires, the environment's record is theirs. */
export function earlierRunningSetups(me: SetupWorkflowLite, others: readonly SetupWorkflowLite[]): SetupWorkflowLite[] {
    return peersOf(me, others).filter((w) => isEarlierThan(me)(w) && w.status === 'PENDING');
}

export function setupTurn(me: SetupWorkflowLite, others: readonly SetupWorkflowLite[], now?: number, maxWaitMs: number = SETUP_TURN_MAX_WAIT_MS): SetupTurn {
    const isEarlier = isEarlierThan(me);
    if (earlierRunningSetups(me, others).length) return now !== undefined && now - me.createdAt > maxWaitMs ? 'expired' : 'wait';
    if (peersOf(me, others).some((w) => !isEarlier(w) && (w.status === 'PENDING' || w.status === 'SUCCESS'))) return 'superseded';
    return 'go';
}
