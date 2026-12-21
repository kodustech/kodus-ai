"use client";

import { Button } from "@components/ui/button";
import type { QueueItem } from "@libs/security-scan/domain/fix-queue";
import {
    DEFERRED_HEADING,
    deferredText,
    FIXED_HEADING,
    fixedText,
    hasOutcome,
    NOT_CHECKED_HEADING,
    notCheckedText,
    outcomeHeadline,
    outcomeSummary,
    type OutcomeFinding,
    type OutcomeScan,
} from "@libs/security-scan/domain/outcome-summary";
import type { IssueListItem } from "@services/issues/types";
import { useAcceptedRisks } from "@services/security-scans/accepted-risks";
import type { SecurityScan } from "@services/security-scans/types";
import { useQueryState } from "nuqs";

/** The newest scan that read code and ended with results. */
export const latestCodeScan = (scans: SecurityScan[]) =>
    scans.find(
        (s) =>
            ["completed", "stopped_by_budget"].includes(s.status) &&
            s.analyses?.includes("code") !== false,
    );

const sameRepository = (
    a: { id: string; platform?: string; host?: string },
    b: { id: string; platform?: string; host?: string },
) =>
    a.id === b.id &&
    (!a.platform || !b.platform || a.platform === b.platform) &&
    (!a.host || !b.host || a.host === b.host);

/** The findings as the summary reads them. */
const asOutcome = (f: IssueListItem): OutcomeFinding => ({
    uuid: f.uuid,
    title: f.title,
    status: f.status,
    filePath: f.filePath,
    createdAt: f.createdAt,
    ...(f.vulnerabilityClass && { vulnerabilityClass: f.vulnerabilityClass }),
    ...(f.startLine && { startLine: f.startLine }),
    ...(f.evidence && { evidence: f.evidence }),
    ...(f.lastSeenCommitSha && { lastSeenCommitSha: f.lastSeenCommitSha }),
    ...(f.lastMissedScanId && { lastMissedScanId: f.lastMissedScanId }),
    ...(f.resolvedAt && { resolvedAt: f.resolvedAt }),
    ...(f.duplicateOf && { duplicateOf: f.duplicateOf }),
    ...(f.verifiedFixes && { verifiedFixes: f.verifiedFixes }),
    ...(f.dismissal && {
        dismissal: { ...f.dismissal, by: f.dismissal.by ?? {} },
    }),
});

function Open({ uuid }: { uuid: string }) {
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

/**
 * What became of the repository's findings after its latest code scan:
 * fixed (gone, and the code changed), not counted as fixed (not read again,
 * or gone without a code change), and what the team deferred or set aside.
 * Built from stored state only; a group with nothing in it is not shown.
 * `alsoFixed`: repository, package and cloud items a full read of both
 * reports no longer lists.
 */
export function OutcomeSummary({
    scans,
    findings,
    alsoFixed = [],
    checkTitles,
    navigate,
}: {
    scans: SecurityScan[];
    findings: IssueListItem[];
    alsoFixed?: QueueItem[];
    /** Each repository check's title by key, from the latest report. */
    checkTitles?: Map<string, string>;
    navigate?: (view: string, tier?: null, item?: string) => void;
}) {
    const latest = latestCodeScan(scans);
    const { marks } = useAcceptedRisks(latest?.teamId, latest?.repository.id);
    const summary = latest
        ? outcomeSummary({
              latest: latest as OutcomeScan,
              findings: findings
                  .filter(
                      (f) =>
                          f.source === "security_scan" &&
                          sameRepository(f.repository, latest.repository),
                  )
                  .map(asOutcome),
              accepted: marks.map((m) => ({
                  ...m,
                  title: checkTitles?.get(m.key),
              })),
          })
        : undefined;
    if (!hasOutcome(summary) && !alsoFixed.length) return null;
    const fixedCount = (summary?.fixed.length ?? 0) + alsoFixed.length;
    return (
        <section
            aria-label="What happened to earlier findings"
            className="space-y-2 rounded-xl border px-3 py-2.5 text-xs">
            <header>
                <h4 className="text-sm font-medium">
                    What happened to earlier findings
                    {latest?.repository.fullName
                        ? ` in ${latest.repository.fullName}`
                        : ""}
                </h4>
                {summary && (
                    <p className="text-text-secondary">
                        {outcomeHeadline(summary, alsoFixed.length)}
                    </p>
                )}
            </header>
            {fixedCount > 0 && (
                <details>
                    <summary className="cursor-pointer font-medium">
                        {FIXED_HEADING} ({fixedCount})
                    </summary>
                    <ul className="divide-y" aria-label="Fixed">
                        {summary?.fixed.map((item) => (
                            <li
                                key={item.issueId}
                                className="flex flex-wrap items-center gap-2 py-1.5">
                                <span className="min-w-0 flex-1">
                                    {fixedText(item)}
                                </span>
                                {item.how === "fix-pr" && (
                                    <a
                                        className="text-primary-light"
                                        href={item.pr.url}
                                        target="_blank"
                                        rel="noreferrer">
                                        Pull request #{item.pr.number}
                                    </a>
                                )}
                                <Open uuid={item.issueId} />
                            </li>
                        ))}
                        {alsoFixed.map((item) => (
                            <li
                                key={item.key}
                                className="flex flex-wrap items-center gap-2 py-1.5">
                                <span className="min-w-0 flex-1">
                                    {item.title}. No longer listed, and both
                                    scans read this area in full.
                                </span>
                                {item.link && navigate && (
                                    <Button
                                        type="button"
                                        variant="helper"
                                        size="xs"
                                        onClick={() =>
                                            navigate(
                                                item.link!.view,
                                                null,
                                                item.link!.item,
                                            )
                                        }>
                                        Open
                                    </Button>
                                )}
                            </li>
                        ))}
                    </ul>
                </details>
            )}
            {!!summary?.notChecked.length && (
                <details>
                    <summary className="cursor-pointer font-medium">
                        {NOT_CHECKED_HEADING} ({summary.notChecked.length})
                    </summary>
                    <ul className="divide-y" aria-label="Not counted as fixed">
                        {summary.notChecked.map((item) => (
                            <li
                                key={item.issueId}
                                className="flex flex-wrap items-center gap-2 py-1.5">
                                <span className="min-w-0 flex-1">
                                    {notCheckedText(item)}
                                </span>
                                <Open uuid={item.issueId} />
                            </li>
                        ))}
                    </ul>
                </details>
            )}
            {!!summary?.deferred.length && (
                <details>
                    <summary className="cursor-pointer font-medium">
                        {DEFERRED_HEADING} ({summary.deferred.length})
                    </summary>
                    <ul className="divide-y" aria-label="Deferred">
                        {summary.deferred.map((item) => (
                            <li
                                key={
                                    item.kind === "finding"
                                        ? item.issueId
                                        : item.key
                                }
                                className="flex flex-wrap items-center gap-2 py-1.5">
                                <span className="min-w-0 flex-1">
                                    {deferredText(item)}
                                    {item.reason && (
                                        <span className="text-text-secondary block">
                                            Why: “{item.reason}”
                                        </span>
                                    )}
                                </span>
                                {item.kind === "finding" ? (
                                    <Open uuid={item.issueId} />
                                ) : (
                                    navigate && (
                                        <Button
                                            type="button"
                                            variant="helper"
                                            size="xs"
                                            onClick={() =>
                                                navigate(
                                                    "infrastructure",
                                                    null,
                                                    item.key,
                                                )
                                            }>
                                            Open
                                        </Button>
                                    )
                                )}
                            </li>
                        ))}
                    </ul>
                </details>
            )}
        </section>
    );
}
