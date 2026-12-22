"use client";

import { useState } from "react";
import { IssueSeverityLevelBadge } from "@components/system/issue-severity-level-badge";
import { Badge } from "@components/ui/badge";
import { Button } from "@components/ui/button";
import {
    diffQueues,
    findingIds,
    fixQueue,
    touchesText,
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
import { signInText } from "@services/security-scans/cloud-sign-in";
import { queueItemPrompt } from "@services/security-scans/queue-prompt";
import { securityScanReportQuery } from "@services/security-scans/report-query";
import type { SecurityScan } from "@services/security-scans/types";
import { useQueries } from "@tanstack/react-query";
import { Copy, Link2 } from "lucide-react";
import { useQueryState } from "nuqs";
import { ClipboardHelpers } from "src/core/utils/clipboard";

import { CopyFixPromptButton } from "../../issues/_components/copy-fix-prompt-button";
import { FindingTierBadge } from "../../issues/_components/security-scan/finding-tier-badge";
import { formatOwner } from "../../issues/_components/security-scan/format";
import { cloudOf, itemUrl } from "./item-link";
import { OutcomeSummary } from "./outcome-summary";
import { reportPresent } from "./security-overview";

type Report = NonNullable<SecurityScan["applicationReport"]>;

const areaCopy = {
    code: "Code",
    repository: "Repository",
    dependency: "Dependency",
    cloud: "Cloud",
} as const;
const sureCopy = {
    confirmed: "Confirmed by a second read",
    checked: "Found by a check",
    reported: "Published advisory",
} as const;

/** Connected accounts whose sign-in or read failed: nothing was read from them. */
const unreadOf = (report: Report) =>
    (report.accounts ?? [])
        .filter((a) => a.status === "failed")
        .map((a) => ({
            name: a.name,
            connectionId: a.connectionId,
            cause: signInText(
                a.cause ?? "unknown",
                a.error,
                a.stage,
                a.detail,
                a.signedWith?.issuer,
                a.signedWith?.stackIssuer,
                !!a.signedWith?.stackIssuer,
            ),
        }));

const queueOf = (report?: Report): QueueItem[] =>
    report
        ? fixQueue({
              checks: repositoryChecks(report.sources as never),
              packages: report.monitoring?.packages,
              cloud: cloudOf(report),
          })
        : [];

const QUEUE_STATUSES = ["completed", "stopped_by_budget", "failed"];

/** Opens the finding in the existing side sheet, staying on the page. */
function PeekButton({ uuid }: { uuid: string }) {
    const [, setPeek] = useQueryState("peek");
    return (
        <Button
            type="button"
            variant="helper"
            size="xs"
            onClick={() => setPeek(uuid)}>
            Open
        </Button>
    );
}

/** Copies this page's address, opened at this row. */
function CopyLinkButton({ item }: { item: QueueItem }) {
    const [copied, setCopied] = useState(false);
    if (!item.link) return null;
    return (
        <Button
            type="button"
            variant="helper"
            size="xs"
            leftIcon={<Link2 />}
            onClick={() => {
                ClipboardHelpers.copyTextToClipboard(
                    itemUrl(window.location.href, item.link!, item.key),
                );
                setCopied(true);
            }}>
            {copied ? "Copied" : "Copy link"}
        </Button>
    );
}

/** A check's places: the first few, the rest one click away. */
const PLACES_SHOWN = 5;
function Places({ places }: { places: string[] }) {
    const [more, setMore] = useState(false);
    const shown = more ? places : places.slice(0, PLACES_SHOWN);
    return (
        <div className="text-text-secondary w-full pl-8 text-xs">
            <ul className="space-y-0.5 break-all" aria-label="Places">
                {shown.map((place, n) => (
                    <li key={n + place}>{place}</li>
                ))}
            </ul>
            {places.length > PLACES_SHOWN && !more && (
                <button
                    type="button"
                    className="text-primary-light mt-1"
                    onClick={() => setMore(true)}>
                    Show {places.length - PLACES_SHOWN} more
                </button>
            )}
        </div>
    );
}

/**
 * One row of a check, a package or a cloud item: the fix, a link to the
 * item, and a prompt for the developer's coding agent. A check shows its
 * fix in full and every place; the others a short fix that opens in full.
 */
function ItemActions({
    item,
    repository,
    navigate,
}: {
    item: QueueItem;
    repository: string;
    navigate?: (view: string, tier?: null, item?: string) => void;
}) {
    const [full, setFull] = useState(false);
    const [copied, setCopied] = useState(false);
    const check = item.area === "repository";
    return (
        <>
            {item.fix && (
                <div className="w-full pl-8 text-xs">
                    <p
                        className={
                            "text-text-secondary whitespace-pre-wrap" +
                            (full || check ? "" : " line-clamp-2")
                        }>
                        {full || check ? (item.fullFix ?? item.fix) : item.fix}
                    </p>
                    {item.fullFix && !check && (
                        <button
                            type="button"
                            aria-expanded={full}
                            className="text-primary-light mt-1"
                            onClick={() => setFull(!full)}>
                            {full ? "Hide full fix" : "Show full fix"}
                        </button>
                    )}
                </div>
            )}
            {check && item.places && item.places.length > 1 && (
                <Places places={item.places} />
            )}
            <div className="flex w-full flex-wrap items-center gap-2 pl-8">
                {item.link && navigate && (
                    <Button
                        type="button"
                        variant="helper"
                        size="xs"
                        onClick={() =>
                            navigate(item.link!.view, null, item.link!.item)
                        }>
                        Open
                    </Button>
                )}
                <CopyLinkButton item={item} />
                <Button
                    type="button"
                    variant="helper"
                    size="xs"
                    leftIcon={<Copy />}
                    onClick={() => {
                        ClipboardHelpers.copyTextToClipboard(
                            queueItemPrompt(item, repository),
                        );
                        setCopied(true);
                    }}>
                    {copied ? "Copied" : "Copy prompt"}
                </Button>
            </div>
        </>
    );
}

/** Which count of a report an item belongs to; code findings have none. */
function countArea(item: QueueItem): string | undefined {
    const prefix = item.key.split(":")[0];
    if (prefix === "secret") return "secrets";
    if (prefix === "agent") return "agents";
    if (prefix === "sensitive") return "sensitive-files";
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
    "sensitive-files": "credential files committed",
};
const reasonKey: Record<string, ChangeArea> = {
    "secrets": "secrets",
    "agents": "agents",
    "vulnerable-packages": "vulnerable-packages",
    "container-risks": "container-risks",
    "sensitive-files": "sensitive-files",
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
            (a.findings ?? []).flatMap((f) => findingIds(a.name, f)),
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
    navigate,
}: {
    scans: SecurityScan[];
    findings: IssueListItem[];
    navigate?: (view: string, tier?: null, item?: string) => void;
}) {
    // The newest scan that has a report, even one that stopped: its code
    // findings are a floor, the rest it read on its own.
    const withReport = scans
        .filter(
            (s) =>
                QUEUE_STATUSES.includes(s.status) &&
                reportPresent(s) &&
                s.contextProfile,
        )
        .slice(0, 2);
    // The cache the overview reads too: one request per scan, whoever asks.
    const reports = useQueries({
        queries: withReport.map((s) => securityScanReportQuery(s.uuid)),
    });
    const [latest, earlier] = reports.map(
        (r): Report | undefined => r.data?.applicationReport,
    );
    const comparison =
        latest && earlier
            ? compareQueues(
                  { report: latest, analyses: withReport[0]?.analyses },
                  { report: earlier, analyses: withReport[1]?.analyses },
                  withReport[0].repository,
              )
            : undefined;
    const latestScan = withReport[0];
    const latestDate = latestScan
        ? new Date(latestScan.createdAt).toLocaleDateString(undefined, {
              month: "short",
              day: "numeric",
          })
        : "";
    const cut =
        latestScan?.status === "stopped_by_budget"
            ? "which stopped at the spending limit. Code findings are a sample."
            : latestScan?.status === "failed"
              ? "which failed before it finished."
              : "";
    const reportMissing =
        !!latestScan && reports.every((r) => !r.isPending) && !latest;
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
            ...(f.vulnerabilityClass
                ? { vulnerabilityClass: f.vulnerabilityClass }
                : {}),
            ...(f.startLine ? { startLine: f.startLine } : {}),
            ...(f.owner ? { owner: formatOwner(f.owner) } : {}),
            ...(f.evidence ? { evidence: f.evidence } : {}),
        })),
        ...(latest
            ? {
                  checks: repositoryChecks(latest.sources as never),
                  packages: latest.monitoring?.packages,
                  cloud: cloudOf(latest),
                  unreadAccounts: unreadOf(latest),
              }
            : {}),
    });
    const fixed = comparison?.fixed ?? [];
    const newKeys = new Set(comparison?.new.map((i) => i.key));
    const openKeys = new Set(comparison?.open.map((i) => i.key));
    const first = queue.filter(
        (i) => i.severity === "critical" || i.severity === "high",
    );
    // The card above counts code findings only: say what else is in here.
    const areaCount = (area: QueueItem["area"]) =>
        queue.filter((i) => i.area === area).length;
    const otherAreas = queue.some((i) => i.area !== "code")
        ? (Object.keys(areaCopy) as QueueItem["area"][])
              .filter(areaCount)
              .map((area) => `${areaCopy[area]}: ${areaCount(area)}`)
              .join(", ")
        : "";
    const [all, setAll] = useState(false);
    const outcome = (
        <OutcomeSummary
            scans={scans}
            findings={findings}
            alsoFixed={fixed}
            checkTitles={
                latest
                    ? new Map(
                          repositoryChecks(latest.sources as never).map((c) => [
                              c.key,
                              c.title,
                          ]),
                      )
                    : undefined
            }
            navigate={navigate}
        />
    );
    // Nothing to fix: only what became of earlier findings, if anything.
    if (!queue.length && !comparison?.notCompared.length) return outcome;
    const shown = all ? queue : first.length ? first : queue.slice(0, 10);
    return (
        <section aria-label="Fix first" className="space-y-3">
            <header className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="font-medium">Fix first, in this order</h3>
                <span className="text-text-secondary text-xs">
                    {first.length} to fix now · {queue.length} open
                    {otherAreas && ` (${otherAreas})`}
                    {comparison &&
                    (!comparison.notCompared.length ||
                        comparison.new.length + fixed.length > 0)
                        ? ` · ${comparison.new.length} new since the scan of ${date}`
                        : ""}
                </span>
            </header>
            {cut && (
                <p className="text-text-secondary text-xs">
                    From the scan of {latestDate}, {cut}
                </p>
            )}
            {reportMissing && (
                <p className="text-text-secondary text-xs">
                    Only code findings are listed: the report of this scan could
                    not be loaded.
                </p>
            )}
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
                        {/* On a phone the title takes a line of its own. */}
                        <span className="min-w-0 flex-1 basis-56 font-medium">
                            {item.title}
                        </span>
                        <Badge variant="helper">{areaCopy[item.area]}</Badge>
                        {item.readiness && (
                            <FindingTierBadge readiness={item.readiness} />
                        )}
                        <span className="text-text-secondary text-xs">
                            {item.area === "code" && item.sure === "reported"
                                ? "Reported, not re-checked"
                                : sureCopy[item.sure]}
                        </span>
                        {newKeys.has(item.key) && (
                            <Badge variant="helper">New</Badge>
                        )}
                        {openKeys.has(item.key) && (
                            <span className="text-text-secondary text-xs">
                                Still open since {date}
                            </span>
                        )}
                        {item.readiness?.assumption && (
                            <span
                                className="text-text-secondary w-full pl-8 text-xs break-words"
                                data-testid="queue-assumption">
                                If: {item.readiness.assumption}
                            </span>
                        )}
                        {item.readiness?.recheck && (
                            <span
                                className="text-text-secondary w-full pl-8 text-xs break-words"
                                data-testid="queue-recheck">
                                {item.readiness.recheck}
                            </span>
                        )}
                        {/* The assumption is already told, as "If". */}
                        {item.needs &&
                            item.needs !==
                                `Needs: ${item.readiness?.assumption}` && (
                                <span
                                    className="text-text-primary w-full pl-8 text-xs break-words"
                                    data-testid="queue-needs">
                                    {item.needs}
                                </span>
                            )}
                        {(item.where || item.owner || item.touches) && (
                            <span className="text-text-secondary w-full pl-8 text-xs wrap-anywhere">
                                {[
                                    item.where,
                                    item.touches
                                        ? touchesText(item.touches)
                                        : undefined,
                                    item.owner
                                        ? `Owner: ${item.owner}`
                                        : undefined,
                                ]
                                    .filter(Boolean)
                                    .join(" · ")}
                            </span>
                        )}
                        {item.area === "code" ? (
                            (item.issueId || (item.link && navigate)) && (
                                <div className="flex w-full flex-wrap items-center gap-2 pl-8">
                                    {item.issueId ? (
                                        <PeekButton uuid={item.issueId} />
                                    ) : (
                                        <Button
                                            type="button"
                                            variant="helper"
                                            size="xs"
                                            onClick={() =>
                                                navigate?.(item.link!.view)
                                            }>
                                            Open
                                        </Button>
                                    )}
                                    <CopyLinkButton item={item} />
                                    {item.issueId && (
                                        <CopyFixPromptButton
                                            ids={[item.issueId]}
                                            label="Copy fix prompt"
                                        />
                                    )}
                                </div>
                            )
                        ) : (
                            <ItemActions
                                item={item}
                                repository={
                                    latestScan?.repository.fullName ?? ""
                                }
                                navigate={navigate}
                            />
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
            {outcome}
        </section>
    );
}
