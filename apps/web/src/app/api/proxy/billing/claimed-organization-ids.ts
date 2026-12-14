/**
 * Every organizationId a billing request names: the query, the body (JSON or
 * form, which billing's parsers both read) and the portal path
 * (`/portal/:organizationId/:teamId`). Any of them can name the tenant, so
 * all of them are checked.
 */
export function claimedOrganizationIds(
    upstreamPath: string,
    search: string,
    rawBody: string,
): string[] {
    // Express parses `organizationId[]=x` and `organizationId[0]=x` into the
    // same field, so every bracketed spelling counts.
    const ids: string[] = [];
    ids.push(...formFieldValues(search.replace(/^\?/, "")));
    const portal = upstreamPath.match(/^\/portal\/([^/]+)/i);
    if (portal) {
        try {
            ids.push(decodeURIComponent(portal[1]));
        } catch {
            ids.push(INVALID); // malformed %-escape: refuse, do not throw
        }
    }
    const body = rawBody.trim();
    if (body) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(body);
        } catch {
            parsed = undefined;
        }
        if (parsed && typeof parsed === "object") {
            const value = (parsed as Record<string, unknown>).organizationId;
            // Anything but a string (an array, an object billing might
            // coerce) can never equal the session's org, so it is refused.
            if (typeof value === "string") ids.push(value);
            else if (value !== undefined && value !== null) ids.push(INVALID);
        } else {
            ids.push(...formFieldValues(body));
        }
    }
    return ids;
}

/** Never equal to a real organization id: makes the guard refuse. */
const INVALID = "\u0000invalid-organizationId";

/**
 * Values of `organizationId` in a query string or a form body, in every
 * spelling Express's extended parser folds into that field:
 * `organizationId[]=x`, `organizationId[0]=x`, `organizationId[a][b]=x`.
 */
function formFieldValues(encoded: string): string[] {
    const ids: string[] = [];
    for (const [key, value] of new URLSearchParams(encoded)) {
        if (/^organizationId(\[[^\]]*\])*$/.test(key)) ids.push(value);
    }
    return ids;
}
