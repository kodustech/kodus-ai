/** The slot may be replaced, but repeating the same completion is unsafe. */
export class KodusRouteUnavailable extends Error {
    readonly name = 'KodusRouteUnavailable';
}

/** A cooling route rejected this step before sending any completion. */
export class KodusRouteCooling extends KodusRouteUnavailable {
    constructor(
        readonly retryAfterMs: number,
        readonly waitingForProbe = false,
    ) {
        super('Kodus route cooling down');
    }
}

// Waiting for another caller's recovery probe should not consume the
// initial outage budget. Bound both, even when the caller has no signal.
export class KodusWaitBudget {
    private outage = 0;
    private probe = 0;
    constructor(private readonly limit: number) {}
    take(error: KodusRouteCooling) {
        const key = error.waitingForProbe ? 'probe' : 'outage';
        if (this[key] + error.retryAfterMs > this.limit) return false;
        this[key] += error.retryAfterMs;
        return true;
    }
}
