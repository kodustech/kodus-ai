"use client";

import { useEffect, useState } from "react";
import { IssueSeverityLevelBadge } from "@components/system/issue-severity-level-badge";
import { Badge } from "@components/ui/badge";
import { fixedSince, fixQueue } from "@libs/security-scan/domain/fix-queue";
import { repositoryChecks } from "@libs/security-scan/domain/repository-checks";
import type { IssueListItem } from "@services/issues/types";
import { getSecurityScan } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";

import { formatOwner } from "../../issues/_components/security-scan/format";

type Report = NonNullable<SecurityScan["applicationReport"]>;

const areaCopy = {
    code: "Code",
    repository: "Repository",
    dependency: "Dependency",
    cloud: "Cloud",
} as const;
const sureCopy = {
    confirmed: "Confirmed by a second agent",
    checked: "Found by a check",
    reported: "Published advisory",
} as const;

const keysOf = (report?: Report) =>
    report
        ? fixQueue({
              checks: repositoryChecks(report.sources as never),
              packages: report.monitoring?.packages,
              cloud: report.cloudPriorities,
          }).map((i) => i.key)
        : [];

/**
 * What to fix first, across code, repository checks, dependencies and
 * cloud, in one order. Reads the two latest context reports to tell what
 * the latest one no longer lists.
 */
export function FixQueue({
    scans,
    findings,
}: {
    scans: SecurityScan[];
    findings: IssueListItem[];
}) {
    const withReport = scans
        .filter((s) => s.status === "completed" && s.contextProfile)
        .slice(0, 2);
    const [reports, setReports] = useState<(Report | undefined)[]>([]);
    const ids = withReport.map((s) => s.uuid).join(",");
    useEffect(() => {
        let live = true;
        Promise.all(
            withReport.map((s) =>
                getSecurityScan(s.uuid)
                    .then((d) => d.applicationReport)
                    .catch(() => undefined),
            ),
        ).then((r) => live && setReports(r));
        return () => {
            live = false;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ids]);
    const [latest, earlier] = reports;
    const queue = fixQueue({
        findings: findings.map((f) => ({
            uuid: f.uuid,
            title: f.title,
            severity: f.severity,
            status: f.status,
            filePath: f.filePath,
            ...(f.owner ? { owner: formatOwner(f.owner) } : {}),
        })),
        ...(latest
            ? {
                  checks: repositoryChecks(latest.sources as never),
                  packages: latest.monitoring?.packages,
                  cloud: latest.cloudPriorities,
              }
            : {}),
    });
    const fixed = earlier ? fixedSince(keysOf(earlier), keysOf(latest)) : [];
    const first = queue.filter(
        (i) => i.severity === "critical" || i.severity === "high",
    );
    const [all, setAll] = useState(false);
    if (!queue.length && !fixed.length) return null;
    const shown = all ? queue : first.length ? first : queue.slice(0, 10);
    return (
        <section aria-label="Fix first" className="space-y-3">
            <header className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="font-medium">Fix first, in this order</h3>
                <span className="text-text-secondary text-xs">
                    {first.length} to fix now · {queue.length} open
                    {earlier
                        ? ` · ${fixed.length} fixed since the last scan`
                        : ""}
                </span>
            </header>
            <ol className="divide-y rounded-lg border text-sm">
                {shown.map((item, n) => (
                    <li
                        key={item.key}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                        <span className="text-text-secondary w-5 text-xs">
                            {n + 1}
                        </span>
                        <IssueSeverityLevelBadge severity={item.severity} />
                        <span className="min-w-0 flex-1 font-medium">
                            {item.title}
                        </span>
                        <Badge variant="helper">{areaCopy[item.area]}</Badge>
                        <span className="text-text-secondary text-xs">
                            {sureCopy[item.sure]}
                        </span>
                        {(item.where || item.owner) && (
                            <span className="text-text-secondary w-full pl-8 text-xs break-all">
                                {[item.where, item.owner]
                                    .filter(Boolean)
                                    .join(" · ")}
                            </span>
                        )}
                    </li>
                ))}
            </ol>
            {(all || shown.length < queue.length) && (
                <button
                    type="button"
                    aria-expanded={all}
                    className="text-primary-light text-xs"
                    onClick={() => setAll(!all)}>
                    {all
                        ? "Show only the first to fix"
                        : `Show ${queue.length - shown.length} lower priority`}
                </button>
            )}
        </section>
    );
}
