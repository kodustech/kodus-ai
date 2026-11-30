import "server-only";

import { NextResponse } from "next/server";
import { auth } from "src/core/config/auth";
import { createUrl } from "src/core/utils/helpers";
import { billingSignatureHeader } from "src/features/ee/subscription/_services/billing/signature";

import { createProxyHandler } from "../../_lib/create-proxy-handler";
import { claimedOrganizationIds } from "../claimed-organization-ids";

function resolveBillingUpstream(path: string, search: string): string {
    let hostName = process.env.WEB_HOSTNAME_BILLING;
    if (hostName === "localhost") {
        hostName =
            process.env.GLOBAL_BILLING_CONTAINER_NAME ||
            "kodus-service-billing";
    }
    const port = process.env.WEB_PORT_BILLING;
    // The billing service expects its own routes under /api/billing/*,
    // so prefix the forwarded path here instead of leaking it into
    // every client caller. `internal: true` tells createUrl this is an
    // intra-network hop — http + port, no protocol guessing.
    return createUrl(hostName, port, "/api/billing" + path + search, {
        internal: true,
    });
}

/**
 * Proxy route that forwards browser fetches to the internal billing
 * service. Keeps WEB_HOSTNAME_BILLING out of the client bundle.
 *
 * Billing does not authenticate its callers on these routes and takes the
 * organizationId from the request, so this proxy is where the tenant is
 * enforced: a session is required, every organizationId the request names
 * must be the session's, and what is forwarded is signed with the service
 * secret so billing can require the signature. Until 2026-11-30 the proxy
 * forwarded anonymous requests for any org (assign-license, migrate-to-free,
 * users-with-license, portal).
 */
export const { GET, POST, PUT, PATCH, DELETE } = createProxyHandler({
    resolveUpstream: resolveBillingUpstream,
    proxyMountPath: "/api/proxy/billing",
    // The billing service has no caller auth of its own: every /credits/*
    // route takes a client-chosen organizationId, so a browser must never
    // reach any of them. The app reads and mutates credits through server
    // actions only (session-derived org, server-side billingFetch).
    denyPathPrefixes: ["/admin", "/internal", "/metrics", "/debug", "/credits"],
    guard: async ({ method, upstreamPath, search, rawBody }) => {
        const organizationId = (await auth())?.user?.organizationId;
        if (!organizationId) {
            return NextResponse.json(
                { error: "Unauthorized" },
                { status: 401 },
            );
        }
        const foreign = claimedOrganizationIds(
            upstreamPath,
            search,
            rawBody,
        ).some((claimed) => claimed !== organizationId);
        if (foreign) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        return billingSignatureHeader(
            method,
            upstreamPath.replace(/^\//, "") + search,
            rawBody,
        );
    },
});
