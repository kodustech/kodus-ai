import {
    actualCostLines,
    coverageSummaryLines,
} from "@services/security-scans/plan-forecast";
import type { SecurityScan } from "@services/security-scans/types";

import {
    VULNERABILITY_CLASS_LABEL,
    VULNERABILITY_CLASS_TECHNICAL,
} from "../../issues/_components/security-scan/format";

type Row = NonNullable<
    NonNullable<SecurityScan["coverage"]>["byClass"]
>[number];

const STATE_TEXT: Record<Row["state"], string> = {
    not_read: "Not read",
    partly: "Read in part",
    read: "Read",
};
const STATE_CLASS: Record<Row["state"], string> = {
    not_read: "text-warning",
    partly: "text-warning",
    read: "text-text-secondary",
};

/**
 * How far the scan read each type of vulnerability it planned: every area
 * that called for it, some, or none. "Read" means read to the end, never
 * that the code is safe; types no area called for are not listed.
 */
export function ClassCoverage({ scan }: { scan: SecurityScan }) {
    const rows = scan.coverage?.byClass ?? [];
    // How far the scan read comes first, in files, outside the details: it is
    // what a clean list of findings must be read against.
    // Only once it ended: a running scan has not "not examined" anything yet.
    const ended = ["completed", "stopped_by_budget", "failed"].includes(
        scan.status,
    );
    const stated =
        ended && scan.coverage
            ? coverageSummaryLines(
                  scan.coverage,
                  scan.budget?.maxUsd,
                  scan.status,
              )
            : [];
    // A scan that read its whole plan still says what it spent per lens run.
    const summary =
        stated.length || !ended
            ? stated
            : actualCostLines(scan.coverage?.forecast);
    if (!rows.length && !summary.length) return null;
    const gaps = rows.filter((r) => r.state !== "read").length;
    return (
        <>
            {summary.length > 0 && (
                <div className="col-span-full text-sm">
                    <p className="text-text-primary font-medium">
                        {summary[0]}
                    </p>
                    {summary.slice(1).map((line) => (
                        <p key={line} className="text-text-secondary">
                            {line}
                        </p>
                    ))}
                </div>
            )}
            {rows.length > 0 && (
                <details className="border-card-lv3 col-span-full min-w-0 rounded-xl border p-3 text-sm">
                    <summary className="cursor-pointer font-medium">
                        Coverage by vulnerability type ·{" "}
                        {gaps
                            ? `${gaps} not read in full`
                            : "every type read in full"}
                    </summary>
                    <div className="text-text-secondary mt-3 space-y-3">
                        <p className="text-text-tertiary text-xs">
                            Read means the scan read every area that called for
                            this type to the end, not that the code is safe.
                            Types the code gave no reason to check are not
                            listed.
                        </p>
                        {scan.coverage?.examinedFiles && (
                            <p className="text-text-tertiary text-xs">
                                Files the findings could cite:{" "}
                                {scan.coverage.examinedFiles.length.toLocaleString(
                                    "en-US",
                                )}
                                .
                            </p>
                        )}
                        <ul className="divide-y text-xs">
                            {rows.map((r) => (
                                <li
                                    key={r.vulnerabilityClass}
                                    className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                                    <span className="text-text-primary">
                                        {VULNERABILITY_CLASS_LABEL[
                                            r.vulnerabilityClass
                                        ] ?? r.vulnerabilityClass}
                                        {VULNERABILITY_CLASS_TECHNICAL[
                                            r.vulnerabilityClass
                                        ] && (
                                            <span className="text-text-tertiary">
                                                {" "}
                                                (
                                                {
                                                    VULNERABILITY_CLASS_TECHNICAL[
                                                        r.vulnerabilityClass
                                                    ]
                                                }
                                                )
                                            </span>
                                        )}
                                    </span>
                                    <span
                                        className={`${STATE_CLASS[r.state]} tabular-nums`}>
                                        {STATE_TEXT[r.state]}:{" "}
                                        {r.read.toLocaleString("en-US")} of{" "}
                                        {r.total.toLocaleString("en-US")}{" "}
                                        {r.total === 1 ? "file" : "files"}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    </div>
                </details>
            )}
        </>
    );
}
