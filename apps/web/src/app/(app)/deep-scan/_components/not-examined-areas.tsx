import { classQuestion } from "@libs/security-scan/domain/class-words";
import type { SecurityScan } from "@services/security-scans/types";

/**
 * The areas a scan did not read to the end, by file and check: a clean
 * result covers only what was read. Running the scan again reads them.
 */
export function NotExaminedAreas({ scan }: { scan: SecurityScan }) {
    const areas = scan.coverage?.notExamined ?? [];
    if (!areas.length) return null;
    const total = scan.coverage?.notExaminedTotal ?? areas.length;
    const hidden = total - areas.length;

    return (
        <details className="border-card-lv3 col-span-full min-w-0 rounded-xl border p-3 text-sm">
            <summary className="cursor-pointer font-medium">
                Not read to the end · {total} {total === 1 ? "area" : "areas"}
            </summary>
            <div className="text-text-secondary mt-3 space-y-3">
                <p className="text-text-tertiary text-xs">
                    No finding here does not mean safe: these checks did not
                    finish. Run the scan again to read them.
                </p>
                <ul className="space-y-1.5">
                    {areas.map((area) => (
                        <li
                            key={area.file}
                            className="[overflow-wrap:anywhere]">
                            <code className="text-text-primary">
                                {area.file}
                            </code>
                            {" · "}
                            {/* A question, never a claim: nothing was found here. */}
                            Not finished:{" "}
                            {area.classes
                                .map((c) => {
                                    const q = classQuestion(c);
                                    return (
                                        q[0].toUpperCase() + q.slice(1) + "?"
                                    );
                                })
                                .join(" ")}
                            <span className="text-text-tertiary">
                                {" · "}
                                {area.state === "failed"
                                    ? "did not finish"
                                    : area.findings
                                      ? `stopped part way; ${area.findings} ${area.findings === 1 ? "finding" : "findings"} kept`
                                      : "not read"}
                            </span>
                        </li>
                    ))}
                </ul>
                {hidden > 0 && (
                    <p className="text-text-tertiary text-xs">
                        And {hidden} more.
                    </p>
                )}
            </div>
        </details>
    );
}
