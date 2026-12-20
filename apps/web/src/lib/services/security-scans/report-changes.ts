import {
    CHANGE_AREA_TEXT,
    NOT_COMPARED_REASON,
    type ChangeArea,
    type NotComparable,
    type ReportChange,
    type ReportSince,
} from "@libs/security-scan/domain/report-changes";

export {
    CHANGE_AREA_TEXT,
    NOT_COMPARED_REASON,
    type ChangeArea,
    type NotComparable,
    type ReportChange,
    type ReportSince,
};

/** "20 Dec 2026": the one date form on every screen. */
export const scanDate = (at: string) =>
    new Date(at).toLocaleDateString("en-GB", {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone: "UTC",
    });

/** A scan as its date and the first 8 characters of its id. */
export const scanLabel = (scan: { scanId: string; at: string }) =>
    `${scanDate(scan.at)} (${scan.scanId.slice(0, 8)})`;

const areaLabel = (c: { area: ChangeArea; account?: string }) =>
    CHANGE_AREA_TEXT[c.area] + (c.account ? ` · ${c.account}` : "");

/**
 * One area that was not compared, as sentences naming the earlier scan and
 * the cause. An entry stored before the cause was recorded has no reason:
 * it keeps the generic text.
 */
export function notComparedText(n: NotComparable): string {
    const area = areaLabel(n);
    if (!n.reason) return `${area} (${NOT_COMPARED_REASON[n.area]})`;
    const cause = n.detail ?? "did not read it in full";
    const earlier = n.against ? scanLabel(n.against) : undefined;
    if (n.reason === "earlier-unread")
        return `Not compared: ${area}. The scan of ${earlier ?? "before"} ${cause}.`;
    if (n.reason === "now-unread")
        return `Not compared: ${area}. This scan ${cause}.${earlier ? ` Earlier scan: ${earlier}.` : ""}`;
    return `Not compared: ${area}. ${earlier ? `The scan of ${earlier} or this scan` : "One of the scans"} did not analyse it.`;
}

/** Why a change was compared with a scan other than the baseline. */
export const comparedWithText = (
    change: ReportChange,
    baseline: { scanId: string; at: string },
) =>
    change.against
        ? `Compared with the scan of ${scanLabel(change.against)}: the scan of ${scanDate(baseline.at)} did not read it in full.`
        : undefined;
