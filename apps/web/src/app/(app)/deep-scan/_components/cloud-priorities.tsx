"use client";

import { Button } from "@components/ui/button";
import type { AccountFinding } from "@services/security-scans/cloud";
import { groupIssues } from "@services/security-scans/cloud-issues";
import type { SecurityScan } from "@services/security-scans/types";
import { formatDistanceToNow } from "date-fns";
import { Sparkles } from "lucide-react";

import { anchor } from "../../settings/plugins/_components/cloud-account-check";

type Priority = NonNullable<
    NonNullable<SecurityScan["applicationReport"]>["cloudPriorities"]
>[number];

/**
 * The scan's AI ranking of what the account read found: what to act on
 * first, why, its impact and a fix for this case. Each item opens the issues
 * it covers in the account check below.
 */
export function CloudPriorities({
    priorities,
    codeRead,
    readAt,
}: {
    priorities: Priority[];
    /** Whether the scan read the repository, so it knew what the code uses. */
    codeRead: boolean;
    /**
     * When the scan that ranked them read the account: the account check
     * below may be a later read, so the ranking says how old it is.
     */
    readAt?: string;
}) {
    if (!priorities.length) return null;
    const show = (p: Priority) => {
        const [issue] = groupIssues(
            p.findings.map(
                (f) =>
                    ({
                        ...f,
                        module:
                            f.source === "S3"
                                ? "posture"
                                : f.source === "IAM" ||
                                    f.source === "Google Cloud"
                                  ? "governance"
                                  : f.source === "EC2"
                                    ? "instances"
                                    : f.source === "CloudTrail"
                                      ? "activity"
                                      : "threats",
                    }) as AccountFinding,
            ),
        );
        if (!issue) return;
        const element = document.getElementById(anchor(issue.key));
        element?.closest("details")?.setAttribute("open", "");
        element?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    };
    return (
        <section
            aria-label="What to act on first"
            className="bg-card-lv2/70 space-y-3 rounded-xl p-4 text-sm">
            <h3 className="text-primary-light flex items-center gap-2 text-xs font-semibold">
                <Sparkles aria-hidden className="size-4" />
                What to act on first
            </h3>
            {readAt && !Number.isNaN(Date.parse(readAt)) && (
                <p className="text-text-tertiary text-xs">
                    Ranked from what the scan read{" "}
                    {formatDistanceToNow(new Date(readAt), {
                        addSuffix: true,
                    })}
                    . Run a new scan to rank a newer read.
                </p>
            )}
            {!codeRead && (
                <p className="text-text-secondary text-xs">
                    This scan did not read the repository, so the ranking does
                    not know what the code uses each resource for. Select
                    Infrastructure with Cloud next time.
                </p>
            )}
            <ol className="space-y-3">
                {priorities.map((p, n) => (
                    <li key={n} className="space-y-1">
                        <div className="flex items-start justify-between gap-3">
                            <p className="font-medium">
                                {n + 1}. {p.title}
                            </p>
                            <Button
                                size="xs"
                                variant="helper"
                                onClick={() => show(p)}>
                                Show issue
                            </Button>
                        </div>
                        <p className="text-text-secondary text-xs leading-5">
                            {p.why}
                        </p>
                        <p className="text-xs leading-5">
                            <span className="font-medium">Impact: </span>
                            {p.impact}
                        </p>
                        <p className="text-xs leading-5">
                            <span className="font-medium">Fix: </span>
                            {p.fix}
                        </p>
                        <p className="text-text-secondary text-xs">
                            {[
                                ...new Set(
                                    p.findings.map(
                                        (f) => f.account + " · " + f.resource,
                                    ),
                                ),
                            ].join(", ")}
                        </p>
                    </li>
                ))}
            </ol>
        </section>
    );
}
