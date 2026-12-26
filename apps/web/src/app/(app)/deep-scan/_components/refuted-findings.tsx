"use client";

import { useState } from "react";
import { classQuestion } from "@libs/security-scan/domain/class-words";
import { refutedReopenWhen } from "@libs/security-scan/domain/fix-queue";
import { securityScanReportQuery } from "@services/security-scans/report-query";
import type { SecurityScan } from "@services/security-scans/types";
import { useQuery } from "@tanstack/react-query";

/**
 * What the independent check looked at and set aside, and why: read from the
 * scan's detail only when opened. The reasons are the verifier's own words,
 * shown as plain text.
 */
export function RefutedFindings({ scan }: { scan: SecurityScan }) {
    const [open, setOpen] = useState(false);
    const count = scan.outcome?.refuted ?? 0;
    const detail = useQuery({
        ...securityScanReportQuery(scan.uuid),
        enabled: open && !scan.refutedFindings,
    });
    if (!count) return null;
    const records = scan.refutedFindings ?? detail.data?.refutedFindings;

    return (
        <details
            className="border-card-lv3 col-span-full min-w-0 rounded-xl border p-3 text-sm"
            onToggle={(e) => setOpen(e.currentTarget.open)}>
            <summary className="cursor-pointer font-medium">
                Set aside on verification · {count}
            </summary>
            <div className="text-text-secondary mt-3 space-y-3">
                <p className="text-text-tertiary text-xs">
                    Reported by the first check, then ruled out by a second,
                    independent check that read the code. Nothing to fix here. A
                    later scan reads these places again when their code changes.
                </p>
                {records?.length ? (
                    <ul className="space-y-3">
                        {records.map((r) => (
                            <li
                                key={`${r.filePath}:${r.startLine}:${r.vulnerabilityClass}`}
                                className="[overflow-wrap:anywhere]">
                                <p className="text-text-primary">{r.title}</p>
                                <p className="text-text-tertiary text-xs">
                                    <code>
                                        {r.filePath}:{r.startLine}
                                    </code>
                                    {" · "}
                                    {/* A question: the second check ruled it out. */}
                                    Checked:{" "}
                                    {classQuestion(r.vulnerabilityClass)}?
                                    {r.cwe ? ` · ${r.cwe}` : ""}
                                </p>
                                {r.rationale && <p>{r.rationale}</p>}
                                {/* Display only: it never hides or filters a finding. */}
                                <p
                                    className="text-text-tertiary text-xs"
                                    data-testid="refuted-reopen-when">
                                    {refutedReopenWhen(r)}
                                </p>
                            </li>
                        ))}
                    </ul>
                ) : null}
                {records?.length && count > records.length ? (
                    <p className="text-text-tertiary text-xs">
                        And {count - records.length} more not listed.
                    </p>
                ) : null}
                {records?.length ? null : (
                    <p>
                        {detail.isFetching
                            ? "Loading…"
                            : detail.isError
                              ? "Could not load what was set aside. Close this and open it again."
                              : open
                                ? "Not recorded for this scan."
                                : ""}
                    </p>
                )}
            </div>
        </details>
    );
}
