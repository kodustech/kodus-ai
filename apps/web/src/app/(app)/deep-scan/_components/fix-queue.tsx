"use client";

import { useEffect, useState } from "react";
import { IssueSeverityLevelBadge } from "@components/system/issue-severity-level-badge";
import { Badge } from "@components/ui/badge";
import {
    cloudFindingId,
    diffQueues,
    fixQueue,
    type QueueItem,
} from "@libs/security-scan/domain/fix-queue";
import {
    areaComparable,
    NOT_COMPARED_REASON,
    type ChangeArea,
    type CountedReport,
} from "@libs/security-scan/domain/report-changes";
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

const cloudOf = (report: Report) =>
    report.cloudPriorities?.map((p) => ({
        title: p.title,
        findings: p.findings.map((f) => ({
            severity: f.severity,
            id: cloudFindingId(f.account, f),
        })),
    }));

const queueOf = (report?: Report): QueueItem[] =>
    report
        ? fixQueue({
              checks: repositoryChecks(report.sources as never),
              packages: report.monitoring?.packages,
              cloud: cloudOf(report),
          })
        : [];

/** Which count of a report an item belongs to; code findings have none. */
function countArea(item: QueueItem): string | undefined {
    const prefix = item.key.split(":")[0];
    if (prefix === "secret") return "secrets";
    if (prefix === "agent") return "agents";
    if (["container", "terraform", "image"].includes(prefix))
        return "container-risks";
    if (prefix === "package") return "vulnerable-packages";
    return undefined;
}

const areaName: Record<string, string> = {
    "secrets": "credentials in the code",
    "agents": "AI agent risks",
    "vulnerable-packages": "vulnerable packages",
    "container-risks": "container setup",
};
const reasonKey: Record<string, ChangeArea> = {
    "secrets": "secrets",
    "agents": "agents",
    "vulnerable-packages": "vulnerable-packages",
    "container-risks": "container-risks",
};

type Scanned = { report: Report; analyses?: string[] };

/**
 * What the latest scan lists against the earlier one, only where both read
 * the area in full. Cloud is told per finding, from the accounts, and only
 * for accounts read in both scans with every finding kept.
 */
export function compareQueues(
    latest: Scanned,
    earlier: Scanned,
    repo: { id: string; host?: string },
) {
    const host =
        repo.host ??
        (
            latest.report.sources as {
                repository?: { id?: string; host?: string };
            }[]
        )?.find((s) => s.repository?.id === repo.id)?.repository?.host ??
        "";
    const repository = { id: repo.id, host };
    const counted = (r: Scanned) => r.report as unknown as CountedReport;
    const repoComparable = (area: string) =>
        areaComparable(
            counted(earlier),
            counted(latest),
            repository,
            { earlier: earlier.analyses, latest: latest.analyses },
            area,
        );
    const read = (accounts: Report["accounts"], name: string) => {
        const a = accounts?.find((x) => x.name === name);
        return a && a.status === "read" && a.total <= (a.findings?.length ?? 0)
            ? a
            : undefined;
    };
    // Items are keyed by account name, so a name that two connections share, or
    // that moved to another connection, is not the same account on both scans.
    const sameAccount = (name: string) => {
        const was = earlier.report.accounts?.filter((x) => x.name === name);
        const now = latest.report.accounts?.filter((x) => x.name === name);
        return (
            was?.length === 1 &&
            now?.length === 1 &&
            was[0].connectionId === now[0].connectionId
        );
    };
    const cloudOk = (name: string) =>
        sameAccount(name) &&
        !!read(earlier.report.accounts, name) &&
        !!read(latest.report.accounts, name);
    const accountOf = (id: string) =>
        (latest.report.accounts ?? earlier.report.accounts ?? [])
            .concat(earlier.report.accounts ?? [])
            .find((a) => id.startsWith(a.name + "|"))?.name;
    const comparable = (item: QueueItem) => {
        if (item.area === "cloud")
            return (
                !!item.members?.length &&
                item.members.every((m) => {
                    const name = accountOf(m);
                    return !!name && cloudOk(name);
                })
            );
        const area = countArea(item);
        return !!area && repoComparable(area);
    };
    const nowIds = new Set(
        (latest.report.accounts ?? []).flatMap((a) =>
            (a.findings ?? []).map((f) => cloudFindingId(a.name, f)),
        ),
    );
    const was = queueOf(earlier.report);
    const now = queueOf(latest.report);
    const diff = diffQueues(was, now, comparable, (id) => nowIds.has(id));
    const notCompared = new Set<string>();
    for (const item of [...was, ...now]) {
        if (comparable(item)) continue;
        if (item.area === "cloud") {
            for (const m of item.members ?? []) {
                const name = accountOf(m);
                if (name && !cloudOk(name))
                    notCompared.add(`cloud account ${name} (not read in full)`);
            }
            continue;
        }
        const area = countArea(item);
        if (area)
            notCompared.add(
                `${areaName[area]} (${NOT_COMPARED_REASON[reasonKey[area]]})`,
            );
    }
    return { ...diff, notCompared: [...notCompared] };
}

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
    const comparison =
        latest && earlier
            ? compareQueues(
                  { report: latest, analyses: withReport[0]?.analyses },
                  { report: earlier, analyses: withReport[1]?.analyses },
                  withReport[0].repository,
              )
            : undefined;
    const date = withReport[1]
        ? new Date(withReport[1].createdAt).toLocaleDateString(undefined, {
              month: "short",
              day: "numeric",
          })
        : "";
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
                  cloud: cloudOf(latest),
              }
            : {}),
    });
    const fixed = comparison?.fixed ?? [];
    const newKeys = new Set(comparison?.new.map((i) => i.key));
    const openKeys = new Set(comparison?.open.map((i) => i.key));
    const first = queue.filter(
        (i) => i.severity === "critical" || i.severity === "high",
    );
    const [all, setAll] = useState(false);
    if (!queue.length && !fixed.length && !comparison?.notCompared.length)
        return null;
    const shown = all ? queue : first.length ? first : queue.slice(0, 10);
    return (
        <section aria-label="Fix first" className="space-y-3">
            <header className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="font-medium">Fix first, in this order</h3>
                <span className="text-text-secondary text-xs">
                    {first.length} to fix now · {queue.length} open
                    {comparison &&
                    (!comparison.notCompared.length ||
                        comparison.new.length + fixed.length > 0)
                        ? ` · ${comparison.new.length} new · ${fixed.length} fixed since the scan of ${date}`
                        : ""}
                </span>
            </header>
            {comparison && comparison.notCompared.length > 0 && (
                <p className="text-text-secondary text-xs">
                    {comparison.new.length +
                    fixed.length +
                    comparison.open.length
                        ? `Not compared: ${comparison.notCompared.join(", ")}.`
                        : `Not compared with the scan of ${date}: the earlier or the latest scan did not read these areas in full.`}
                </p>
            )}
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
                        {newKeys.has(item.key) && (
                            <Badge variant="helper">New</Badge>
                        )}
                        {openKeys.has(item.key) && (
                            <span className="text-text-secondary text-xs">
                                Still open since {date}
                            </span>
                        )}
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
            {fixed.length > 0 && (
                <details className="text-sm">
                    <summary className="text-text-secondary cursor-pointer text-xs">
                        Fixed since the last scan ({fixed.length})
                    </summary>
                    <ul className="divide-y rounded-lg border">
                        {fixed.map((item) => (
                            <li key={item.key} className="px-3 py-2">
                                {item.title}
                            </li>
                        ))}
                    </ul>
                </details>
            )}
        </section>
    );
}
