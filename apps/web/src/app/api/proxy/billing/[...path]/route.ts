import "server-only";

import { NextResponse } from "next/server";
import { auth } from "src/core/config/auth";
import { createUrl } from "src/core/utils/helpers";
import { canManageBilling } from "src/features/ee/subscription/_services/billing/permission";
import { billingSignatureHeader } from "src/features/ee/subscription/_services/billing/signature";

import { createProxyHandler } from "../../_lib/create-proxy-handler";
import {
    claimedOrganizationIds,
    namesTheOrganization,
} from "../claimed-organization-ids";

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
 * A session is required, a tenant request must name the session's
 * organization and no other, its caller must manage billing, and what is
 * forwarded is signed with the service secret.
 */
/** Billing routes with no tenant in them, which billing answers unsigned. */
const UNSIGNED_OK = new Set(["GET /plans", "GET /trial-terms"]);

export const { GET, POST, PUT, PATCH, DELETE } = createProxyHandler({
    resolveUpstream: resolveBillingUpstream,
    proxyMountPath: "/api/proxy/billing",
    // The billing service has no caller auth of its own: every /credits/*
    // route takes a client-chosen organizationId, so a browser must never
    // reach any of them. The app reads and mutates credits through server
    // actions only (session-derived org, server-side billingFetch).
    denyPathPrefixes: [
        "/admin",
        "/internal",
        "/metrics",
        "/debug",
        "/credits",
        "/connections",
    ],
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
        // The catalogue routes have no tenant in them. Every other route
        // answers for a tenant, so the request has to name the session's.
        const catalogue = UNSIGNED_OK.has(
            `${method.toUpperCase()} ${upstreamPath}`,
        );
        if (
            foreign ||
            (!catalogue &&
                !namesTheOrganization(
                    { method, upstreamPath, search, rawBody },
                    organizationId,
                ))
        ) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        // Billing trusts the signature and reads no role, so the role is
        // decided here. The catalogue is the only thing every member reads
        // through this proxy; the plan and seats the screens show to every
        // role are read on the server, not here.
        if (!catalogue && !(await canManageBilling())) {
            return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const signature = billingSignatureHeader(
            method,
            upstreamPath.replace(/^\//, "") + search,
            rawBody,
        );
        // Fail closed: without the service secret the request would reach
        // billing unsigned. Only the catalogue routes billing serves to
        // anyone (no tenant in them) go through unsigned.
        if (
            Object.keys(signature).length === 0 &&
            !UNSIGNED_OK.has(`${method.toUpperCase()} ${upstreamPath}`)
        ) {
            return NextResponse.json(
                { error: "Billing service unavailable" },
                { status: 503 },
            );
        }
        return signature;
    },
});
