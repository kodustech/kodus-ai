/**
 * Every organizationId a billing request names: the query, the body (JSON or
 * form, which billing's parsers both read) and the portal path
 * (`/portal/:organizationId/:teamId`). Billing takes the tenant from any of
 * these and trusts it, so all of them are checked.
 */
export function claimedOrganizationIds(
    upstreamPath: string,
    search: string,
    rawBody: string,
): string[] {
    // Express parses `organizationId[]=x` and `organizationId[0]=x` into the
    // same field, so every bracketed spelling counts.
    const ids: string[] = [];
    for (const [key, value] of new URLSearchParams(search.replace(/^\?/, ""))) {
        if (/^organizationId(\[[^\]]*\])*$/.test(key)) ids.push(value);
    }
    const portal = upstreamPath.match(/^\/portal\/([^/]+)/i);
    if (portal) ids.push(decodeURIComponent(portal[1]));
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
            if (value !== undefined && value !== null) ids.push(String(value));
        } else {
            ids.push(...new URLSearchParams(body).getAll("organizationId"));
        }
    }
    return ids;
}
