"use server";

import { auth } from "src/core/config/auth";
import { capturePostHogEvent } from "src/core/utils/posthog";

export type SubscriptionExportTable = "pr_licenses" | "workspace_members";

/**
 * Records a CSV export from the subscription page. The file is built in the
 * browser, so this is the only server-side trace that an export happened and
 * how big it was. Counts and flags only: never names or emails.
 */
export async function captureSubscriptionTableExport(input: {
    table: SubscriptionExportTable;
    teamId: string;
    rowCount: number;
    /** PR licenses only: false when the git member list was partial or unavailable. */
    membersComplete?: boolean;
}) {
    try {
        const session = await auth();
        const user = session?.user as
            { userId?: string; organizationId?: string } | undefined;
        if (!user?.userId) return;

        await capturePostHogEvent({
            userId: user.userId,
            event: "subscription_table_exported",
            properties: {
                table: input.table,
                rowCount: input.rowCount,
                membersComplete: input.membersComplete,
                organizationId: user.organizationId,
                teamId: input.teamId,
            },
            groups: { organization: user.organizationId, team: input.teamId },
        });
    } catch {
        // ignore: telemetry only
    }
}
