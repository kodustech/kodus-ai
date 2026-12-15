/** The slot may be replaced, but repeating the same completion is unsafe. */
export class KodusRouteUnavailable extends Error {
    readonly name = 'KodusRouteUnavailable';
}
