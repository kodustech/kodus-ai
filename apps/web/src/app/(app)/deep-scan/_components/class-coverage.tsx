import type { SecurityScan } from "@services/security-scans/types";

import { VULNERABILITY_CLASS_LABEL } from "../../issues/_components/security-scan/format";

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
    if (!rows.length) return null;
    const gaps = rows.filter((r) => r.state !== "read").length;
    return (
        <details className="border-card-lv3 col-span-full min-w-0 rounded-xl border p-3 text-sm">
            <summary className="cursor-pointer font-medium">
                Coverage by vulnerability type ·{" "}
                {gaps
                    ? `${gaps} not read in full`
                    : "every type read in full"}
            </summary>
            <div className="text-text-secondary mt-3 space-y-3">
                <p className="text-text-tertiary text-xs">
                    Read means the scan read every area that called for this
                    type to the end, not that the code is safe. Types the code
                    gave no reason to check are not listed.
                </p>
                <ul className="divide-y text-xs">
                    {rows.map((r) => (
                        <li
                            key={r.vulnerabilityClass}
                            className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                            <span className="text-text-primary">
                                {VULNERABILITY_CLASS_LABEL[
                                    r.vulnerabilityClass
                                ] ?? r.vulnerabilityClass}
                            </span>
                            <span
                                className={`${STATE_CLASS[r.state]} tabular-nums`}>
                                {STATE_TEXT[r.state]} · {r.read} of {r.total}{" "}
                                {r.total === 1 ? "area" : "areas"}
                            </span>
                        </li>
                    ))}
                </ul>
            </div>
        </details>
    );
}
