import { getSecurityScan } from "./fetch";

/**
 * One cache entry per scan report, shared by every view that reads it. Apart
 * from the whole scan's ["security-scan", id]: the shapes differ.
 */
export const securityScanReportQuery = (id: string) => ({
    queryKey: ["security-scan", id, "report"] as const,
    queryFn: () => getSecurityScan(id, { parts: "report" }),
});
