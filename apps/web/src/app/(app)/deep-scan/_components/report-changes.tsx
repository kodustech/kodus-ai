"use client";

import {
    CHANGE_AREA_TEXT,
    NOT_COMPARED_REASON,
    type ReportSince,
} from "@services/security-scans/report-changes";

const label = (c: { area: keyof typeof CHANGE_AREA_TEXT; account?: string }) =>
    CHANGE_AREA_TEXT[c.area] + (c.account ? ` · ${c.account}` : "");

const reason = (c: { area: keyof typeof CHANGE_AREA_TEXT; account?: string }) =>
    `${label(c)} (${NOT_COMPARED_REASON[c.area]})`;

/**
 * What moved since the last completed scan of the repository: counts only,
 * and only where both scans read the area in full. An area one of them left
 * unread is named as not compared, never shown as a change.
 */
export function ReportChanges({ since }: { since?: ReportSince }) {
    if (!since) return null;
    const { changes, notComparable } = since;
    if (!changes.length && !notComparable.length) return null;
    const date = new Date(since.at).toLocaleDateString();
    const worse = changes.filter((c) => c.now > c.before);
    return (
        <section
            aria-label="Changes since the last scan"
            className="space-y-2 rounded-xl border px-3 py-2.5">
            <header>
                <h5 className="text-xs font-medium">
                    {worse.length
                        ? `${worse.length} ${worse.length === 1 ? "count went up" : "counts went up"} since the scan of ${date}`
                        : `Since the scan of ${date}`}
                </h5>
                <p className="text-text-secondary text-xs">
                    Compared only where both scans read the area in full.
                </p>
            </header>
            {changes.length > 0 && (
                <ul className="divide-y text-xs">
                    {changes.map((c, i) => (
                        <li
                            key={i}
                            className="flex flex-wrap items-center justify-between gap-2 py-2">
                            <span>{label(c)}</span>
                            <span
                                className={
                                    c.now > c.before
                                        ? "text-warning tabular-nums"
                                        : "text-success tabular-nums"
                                }>
                                {c.before} → {c.now}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
            {notComparable.length > 0 && (
                <p className="text-text-secondary text-xs">
                    Not compared: {notComparable.map(reason).join(", ")}.
                </p>
            )}
        </section>
    );
}
