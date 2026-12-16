import type { SecurityScan } from "@services/security-scans/types";

export function InstructionReview({ scan }: { scan: SecurityScan }) {
    if (!scan.customInstructions) return null;
    const review = scan.instructionReview;
    const budget =
        scan.status === "stopped_by_budget" ||
        (review && "skipped" in review && review.skipped === "budget");
    return (
        <details className="border-card-lv3 col-span-full min-w-0 rounded-xl border p-3 text-sm">
            <summary className="cursor-pointer font-medium">
                Custom report · {scan.repository.fullName}
            </summary>
            <div className="text-text-secondary mt-3 space-y-2 [overflow-wrap:anywhere] whitespace-pre-wrap">
                {review && "summary" in review ? (
                    <>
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
                            : scan.status === "running" ||
                                scan.status === "queued"
                              ? "The summary will appear here when the scan finishes."
                              : "No summary available for this run."}
                    </p>
                )}
                <strong className="text-text-primary block">
                    Instructions
                </strong>
                <p>{scan.customInstructions}</p>
            </div>
        </details>
    );
}
