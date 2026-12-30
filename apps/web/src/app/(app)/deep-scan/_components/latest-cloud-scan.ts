import type { SecurityScan } from "@services/security-scans/types";

/**
 * The newest scan that read the cloud and kept what it read (`scans` comes
 * newest first). A scan stopped at its budget counts: the account read comes
 * before the code. A failed one counts only when its accounts are listed; the
 * list leaves the report out, so `hasReport` stands for a kept read.
 */
export function latestCloudAccountScan(
    scans: SecurityScan[],
): SecurityScan | undefined {
    return scans.find(
        (s) =>
            !!s.analyses?.includes("cloud") &&
            (!!s.applicationReport?.accounts?.length ||
                (["completed", "stopped_by_budget"].includes(s.status) &&
                    (!!s.hasReport || !!s.applicationReport))),
    );
}
