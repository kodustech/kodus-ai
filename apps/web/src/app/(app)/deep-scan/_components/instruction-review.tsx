import type { SecurityScan } from "@services/security-scans/types";

export function InstructionReview({ scan }: { scan: SecurityScan }) {
    const rules = scan.businessPolicies ?? [];
    if (!scan.customInstructions && !rules.length) return null;
    const result = scan.instructionReview;
    const review = result && "summary" in result ? result : undefined;
    const budget =
        scan.status === "stopped_by_budget" ||
        (result && "skipped" in result && result.skipped === "budget");
    const pending = scan.status === "running" || scan.status === "queued";
    return (
        <details className="border-card-lv3 col-span-full min-w-0 rounded-xl border p-3 text-sm">
            <summary className="cursor-pointer font-medium">
                {rules.length ? "Policy review" : "Custom report"} ·{" "}
                {scan.repository.fullName}
            </summary>
            <div className="text-text-secondary mt-3 space-y-3 [overflow-wrap:anywhere] whitespace-pre-wrap">
                {rules.length > 0 && (
                    <p className="text-text-tertiary text-xs">
                        Sampled evidence only. Signed-in sessions and cross-app
                        access were not tested.
                    </p>
                )}
                {review ? (
                    <>
                        {review.sources?.length ? (
                            <p>
                                Sources ·{" "}
                                {review.sources
                                    .map(
                                        (name, i) =>
                                            "R" + (i + 1) + " · " + name,
                                    )
                                    .join(", ")}
                            </p>
                        ) : null}
                        {review.partial && (
                            <p>
                                Partial coverage. Some observations or sources
                                are outside this sample.
                            </p>
                        )}
                        <p>{review.summary}</p>
                        <strong className="text-text-primary block">
                            What remains unverified
                        </strong>
                        <p>{review.limitations}</p>
                    </>
                ) : (
                    <p>
                        {budget
                            ? "Skipped due to the spending limit."
                            : pending
                              ? "Review pending."
                              : "No review available for this run."}
                    </p>
                )}
                {rules.map((rule, index) => {
                    const item = review?.policies?.find(
                        (p) => p.index === index,
                    );
                    return (
                        <section
                            key={index}
                            className="border-card-lv3 space-y-2 border-t pt-3">
                            <h4 className="text-text-primary font-medium">
                                {rule}
                            </h4>
                            <p className="text-text-tertiary text-xs">
                                {!item
                                    ? pending
                                        ? "Pending"
                                        : "Not reviewed"
                                    : item.evidence.length
                                      ? "Related evidence · policy not verified"
                                      : "Inconclusive · no supporting evidence in the sample"}
                            </p>
                            {item?.summary && <p>{item.summary}</p>}
                            {item?.evidence.map((entry, i) => (
                                <div
                                    key={i}
                                    className="bg-card-lv2 rounded-lg p-2 text-xs">
                                    <p>{entry.label}</p>
                                    <code className="text-text-tertiary">
                                        {entry.source}
                                    </code>
                                </div>
                            ))}
                            {item && <p>{item.limitations}</p>}
                        </section>
                    );
                })}
                {scan.customInstructions && (
                    <>
                        <strong className="text-text-primary block">
                            Report focus
                        </strong>
                        <p>{scan.customInstructions}</p>
                    </>
                )}
            </div>
        </details>
    );
}
