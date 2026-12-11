"use server";

import { auth } from "src/core/config/auth";

import { blockedRouteTemplate } from "./blocked-before-api";
import { capturePostHogEvent } from "./posthog";

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

/** See `reportBlockedBeforeApi`. Telemetry only: never throws. */
export async function captureBlockedBeforeApi(input: {
    route: string;
    method?: string;
}) {
    try {
        const session = await auth();
        // Session user is the JWT payload (see auth.ts session callback).
        const user = session?.user as
            { userId?: string; organizationId?: string } | undefined;
        if (!user?.userId || typeof input?.route !== "string") return;
        // A server action takes any input from the client: template the
        // route again so only plain-word segments ever reach PostHog.
        const route = blockedRouteTemplate(input.route);
        if (!route) return;

        await capturePostHogEvent({
            userId: user.userId,
            event: "request_blocked_before_api",
            properties: {
                route,
                method:
                    input.method && METHODS.has(input.method)
                        ? input.method
                        : undefined,
                organizationId: user.organizationId,
            },
            groups: { organization: user.organizationId },
        });
    } catch {
        // ignore: telemetry only
    }
}
