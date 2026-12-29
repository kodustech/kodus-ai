/**
 * Every organizationId a billing request names: the query, the JSON body
 * (the proxy forwards no other kind) and the portal path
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
    // The path is read the way billing will: decoded, with "\\" as "/".
    const path = decodedPath(upstreamPath);
    if (path === null) {
        ids.push(INVALID_ORGANIZATION_ID); // malformed or never settles: refuse, do not throw
    } else {
        const portal = path.match(/^\/+portal\/+([^/]+)/i);
        if (portal) ids.push(portal[1]);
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
            else if (value !== undefined && value !== null)
                ids.push(INVALID_ORGANIZATION_ID);
        } else if (parsed === undefined) {
            ids.push(INVALID_ORGANIZATION_ID); // not JSON: never forwarded, never matched
        }
    }
    return ids;
}

/** Never equal to a real organization id: makes the guard refuse. */
export const INVALID_ORGANIZATION_ID = "\u0000invalid-organizationId";

/**
 * Values of `organizationId` in a query string, in every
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

/** Decoding passes before a path that keeps changing is refused. */
const MAX_DECODE_PASSES = 4;

/**
 * Fully percent-decoded, with "\\" read as "/". Null when malformed, or when
 * it still decodes further after MAX_DECODE_PASSES: such a path is refused,
 * never matched half-decoded.
 */
function decodedPath(path: string): string | null {
    let current = path;
    for (let i = 0; i <= MAX_DECODE_PASSES; i++) {
        let next: string;
        try {
            next = decodeURIComponent(current);
        } catch {
            return null;
        }
        if (next === current) return current.replace(/\\/g, "/");
        current = next;
    }
    return null;
}

const WRITES = new Set(["POST", "PUT", "PATCH"]);
/** Keys a JSON body must not carry: a parser may fold them into the object. */
const UNSAFE_BODY_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Whether a tenant request names the session's organization where billing
 * reads it, and names it one way only: the JSON body of a write, the query
 * (or the portal path) of anything else.
 *
 * "No other organization named" is not enough: a request that names none
 * still carries a `teamId`, and billing answers for whichever tenant that
 * is. So is a query key with brackets, which one parser reads as
 * `organizationId` and another does not: it has no reading both sides share.
 */
export function namesTheOrganization(
    request: {
        method: string;
        upstreamPath: string;
        search: string;
        rawBody: string;
    },
    organizationId: string,
): boolean {
    const query = new URLSearchParams(request.search.replace(/^\?/, ""));
    const inQuery: string[] = [];
    for (const [key, value] of query) {
        if (/[[\]]/.test(key)) return false;
        if (key === "organizationId") inQuery.push(value);
    }
    if (inQuery.some((id) => id !== organizationId)) return false;

    const path = decodedPath(request.upstreamPath);
    if (path === null) return false;
    const portal = path.match(/^\/+portal\/+([^/]+)/i)?.[1];
    if (portal !== undefined && portal !== organizationId) return false;

    const body = request.rawBody.trim();
    let inBody: unknown;
    if (body) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(body);
        } catch {
            return false;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return false;
        }
        if (Object.keys(parsed).some((key) => UNSAFE_BODY_KEYS.has(key))) {
            return false;
        }
        inBody = (parsed as Record<string, unknown>).organizationId;
        if (inBody !== undefined && inBody !== organizationId) return false;
    }

    if (WRITES.has(request.method.toUpperCase()) && body) {
        return inBody === organizationId;
    }
    return inQuery.length === 1 || portal === organizationId;
}
