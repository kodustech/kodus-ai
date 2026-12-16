/** The slot may be replaced, but repeating the same completion is unsafe. */
export class KodusRouteUnavailable extends Error {
    readonly name = 'KodusRouteUnavailable';
}

/** A cooling route rejected this step before sending any completion. */
export class KodusRouteCooling extends KodusRouteUnavailable {
    constructor(readonly retryAfterMs: number) {
        super('Kodus route cooling down');
    }
}
