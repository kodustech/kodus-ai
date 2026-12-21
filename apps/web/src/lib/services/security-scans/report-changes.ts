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

/**
 * The heading of the changes block. It never reads "compared" when no area
 * was: with no count moved, it says how many areas were compared, or that
 * none could be.
 */
export function changesHeadline(since: ReportSince): string {
    const when = scanLabel(since);
    const worse = since.changes.filter((c) => c.now > c.before).length;
    if (since.changes.length > 0)
        return `${worse > 0 ? `${worse} ${worse === 1 ? "count went up" : "counts went up"}. ` : ""}Compared with the scan of ${when}.`;
    if (since.unchanged === undefined)
        return `No change found against the scan of ${when}, but some areas could not be compared.`;
    if (since.unchanged === 0)
        return `Not compared with the scan of ${when}: no area was read in full by both scans.`;
    return `No count changed since the scan of ${when} in the ${since.unchanged} ${since.unchanged === 1 ? "area" : "areas"} both scans read in full.`;
}
