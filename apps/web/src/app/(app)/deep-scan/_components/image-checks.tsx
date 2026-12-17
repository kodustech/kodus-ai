"use client";

import { useState } from "react";
import { imageIssues } from "@services/security-scans/image-issues";
import type { SecurityScan } from "@services/security-scans/types";
import {
    anchor,
    FixFirst,
    IssueRow,
} from "src/app/(app)/settings/plugins/_components/cloud-account-check";

type Sources = NonNullable<SecurityScan["applicationReport"]>["sources"];

/**
 * What to act on in the repository's infrastructure: base images that are not
 * pinned to a digest, moving ones first, each with the lines that use it and
 * how to pin it. Read from the inventory only; no registry is called.
 */
export function ImageChecks({ sources }: { sources: Sources }) {
    const issues = imageIssues(sources);
    const [open, setOpen] = useState<string[]>([]);
    const images = sources.reduce(
        (n, s) => n + s.resources.filter((r) => r.kind === "image").length,
        0,
    );
    if (!images) return null;
    const show = (key: string) => {
        setOpen((o) => (o.includes(key) ? o : [...o, key]));
        requestAnimationFrame(() =>
            document
                .getElementById(anchor(key))
                ?.scrollIntoView?.({ behavior: "smooth", block: "start" }),
        );
    };
    return (
        <section aria-label="Base images" className="space-y-3">
            <header>
                <h4 className="flex items-center justify-between font-medium">
                    Base images
                    <span className="text-text-secondary text-xs font-normal">
                        {issues.length
                            ? issues.length + " not pinned to a digest"
                            : "All pinned to a digest"}
                    </span>
                </h4>
                <p className="text-text-secondary text-xs">
                    An image not pinned to a digest can change under your build
                    without a commit: the same Dockerfile builds something else,
                    and a compromised tag reaches production.
                </p>
            </header>
            <FixFirst
                issues={issues.filter((i) => i.severity === "high")}
                onShow={show}
            />
            {issues.length > 0 && (
                <ul className="divide-y rounded-lg border">
                    {issues.map((issue) => (
                        <IssueRow
                            key={issue.key}
                            issue={issue}
                            open={open.includes(issue.key)}
                            onToggle={(o) =>
                                setOpen((all) =>
                                    o
                                        ? [...all, issue.key]
                                        : all.filter((k) => k !== issue.key),
                                )
                            }
                        />
                    ))}
                </ul>
            )}
        </section>
    );
}
