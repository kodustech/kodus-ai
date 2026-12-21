"use client";

import {
    CHANGE_AREA_TEXT,
    comparedWithText,
    notComparedText,
    scanLabel,
    type ReportSince,
} from "@services/security-scans/report-changes";

const label = (c: { area: keyof typeof CHANGE_AREA_TEXT; account?: string }) =>
    CHANGE_AREA_TEXT[c.area] + (c.account ? ` · ${c.account}` : "");

/**
 * What moved since the last completed scan of the repository: counts only,
 * and only where both scans read the area in full. An area one of them left
 * unread is named as not compared, never shown as a change.
 */
export function ReportChanges({ since }: { since?: ReportSince }) {
    if (!since) return null;
    const { changes, notComparable } = since;
    if (!changes.length && !notComparable.length) return null;
    const when = scanLabel(since);
    // An entry stored before the cause was recorded keeps the generic line.
    const legacy = notComparable.filter((n) => !n.reason);
    const named = notComparable.filter((n) => n.reason);
    const worse = changes.filter((c) => c.now > c.before);
    return (
        <section
            aria-label="Changes since the last scan"
            className="space-y-2 rounded-xl border px-3 py-2.5">
            <header>
                <h5 className="text-xs font-medium">
                    {worse.length > 0 &&
                        `${worse.length} ${worse.length === 1 ? "count went up" : "counts went up"}. `}
                    {`Compared with the scan of ${when}.`}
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
                                {c.unit
                                    ? `${c.now} ${c.unit} (was ${c.before})`
                                    : `${c.before} → ${c.now}`}
                            </span>
                            {c.against && (
                                <span className="text-text-secondary w-full">
                                    {comparedWithText(c, since)}
                                </span>
                            )}
                        </li>
                    ))}
                </ul>
            )}
            {legacy.length > 0 && (
                <p className="text-text-secondary text-xs">
                    Not compared: {legacy.map(notComparedText).join(", ")}.
                </p>
            )}
            {named.map((n, i) => (
                <p key={i} className="text-text-secondary text-xs">
                    {notComparedText(n)}
                </p>
            ))}
        </section>
    );
}
