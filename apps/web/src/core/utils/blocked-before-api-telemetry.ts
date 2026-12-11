"use server";

import { auth } from "src/core/config/auth";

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

        await capturePostHogEvent({
            userId: user.userId,
            event: "request_blocked_before_api",
            properties: {
                route: input.route.slice(0, 200),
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
