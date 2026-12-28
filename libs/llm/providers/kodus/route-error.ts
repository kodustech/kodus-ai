import { AsyncLocalStorage } from 'node:async_hooks';

// A local 429 must keep its SDK retry semantics. Only the gateway knows
// whether it sent any completion during this budgeted model attempt.
export interface KodusAttempt {
    enteredGateway?: boolean;
    stoppedBeforeDispatch?: boolean;
    dispatched: boolean;
    localThrottle: boolean;
}
export const kodusAttempt = new AsyncLocalStorage<KodusAttempt>();

/** The slot may be replaced, but repeating the same completion is unsafe. */
export class KodusRouteUnavailable extends Error {
    readonly name = 'KodusRouteUnavailable';
}

/** The upstream may have completed the request. Never replay this batch. */
export class KodusCompletionUnconfirmed extends KodusRouteUnavailable {}

// A route rejected the call before any billable completion could start.
export class KodusRouteNotStarted extends KodusRouteUnavailable {}

// No eligible provider admitted the request before the queue deadline.
export class KodusRouteSaturated extends KodusRouteNotStarted {}

/** A cooling route rejected this step before sending any completion. */
export class KodusRouteCooling extends KodusRouteNotStarted {
    constructor(
        readonly retryAfterMs: number,
        readonly activeProbe?: { readonly expires: number },
    ) {
        super('Kodus route cooling down');
    }
}

// Waiting for another caller's recovery probe should not consume the
// initial outage budget. Bound both, even when the caller has no signal.
export class KodusWaitBudget {
    // oxlint-disable-next-line no-unused-private-class-members -- read and written through this[key]
    private outage = 0;
    // oxlint-disable-next-line no-unused-private-class-members -- read and written through this[key]
    private probe = 0;
    private lastProbe?: KodusRouteCooling['activeProbe'];
    private lastExpiry = 0;
    constructor(private readonly limit: number) {}
    take(error: KodusRouteCooling) {
        const active = error.activeProbe;
        if (active) {
            // Only progress on the same request renews its inactivity budget.
            // A succession of stuck replacement probes stays bounded.
            if (active === this.lastProbe && active.expires > this.lastExpiry)
                this.probe = 0;
            this.lastProbe = active;
            this.lastExpiry = active.expires;
        }
        const key = active ? 'probe' : 'outage';
        // Allow one full idle probe and its replacement. The caller that
        // dispatched the stalled completion still fails without replaying.
        const budget = active ? this.limit * 2 : this.limit;
        if (this[key] + error.retryAfterMs > budget) return false;
        this[key] += error.retryAfterMs;
        return true;
    }
}
