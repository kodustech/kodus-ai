"use client";

import { isCloudTarget } from "@libs/security-scan/domain/cloud-target";
import {
    compareQueueItems,
    diffQueues,
    findingIds,
    fixQueue,
    type QueueItem,
} from "@libs/security-scan/domain/fix-queue";
import {
    areaComparable,
    NOT_COMPARED_REASON,
    type ChangeArea,
    type CountedReport,
} from "@libs/security-scan/domain/report-changes";
import {
    isBroadKey,
    normalizeMarkKey,
    repositoryChecks,
    visiblePlaces,
    type CheckIssue,
} from "@libs/security-scan/domain/repository-checks";
import type { IssueListItem, IssueStatus } from "@services/issues/types";
import {
    acceptedRisksQuery,
    type AcceptedRisk,
} from "@services/security-scans/accepted-risks";
import { signInText } from "@services/security-scans/cloud-sign-in";
import { securityScanReportQuery } from "@services/security-scans/report-query";
import type { Analysis, SecurityScan } from "@services/security-scans/types";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";

import { formatOwner } from "../../issues/_components/security-scan/format";
import { cloudCut, cloudOf } from "./item-link";
import { repositoryKey } from "./repository-filter";
import { includesArea, reportPresent } from "./security-overview";

type Report = NonNullable<SecurityScan["applicationReport"]>;

/** One line of the Issues tab: a finding, a check, a package or a cloud item. */
export type SecurityRow = {
    /** What `?item=` holds for a row that is not a code finding. */
    id: string;
    item: QueueItem;
    status: IssueStatus;
    /** When it was found; for the rest, the oldest scan known to list it. */
    found: string;
    repository?: SecurityScan["repository"] | IssueListItem["repository"];
    teamId?: string;
    /** A repository check, to accept its places or take that back. */
    check?: CheckIssue;
    /** The team's decision on an accepted check. */
    accepted?: AcceptedRisk[];
    /** The latest scan lists it and the one before did not. */
    isNew?: boolean;
    /** The latest scan could not read its account: when it was last read. */
    lastRead?: string;
};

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

/** The analyses that read each area; either one is enough. */
const areaAnalyses: Record<string, string[]> = {
    "secrets": ["supply", "infrastructure"],
    "agents": ["supply", "infrastructure"],
    "vulnerable-packages": ["supply"],
    "container-risks": ["infrastructure"],
    "sensitive-files": ["infrastructure"],
    "cloud": ["cloud"],
};
const ONE_SCAN_ONLY = "only one of the two scans covered it";

type Scanned = { report: Report; analyses?: string[] };

/**
 * What the latest scan lists against the earlier one, only where both read
 * the area in full. Cloud is told per finding, from the accounts, and only
 * for accounts read in both scans with every finding kept.
 */
export function compareQueues(
    latest: Scanned,
    earlier: Scanned,
    repo: { id: string; host?: string; platform?: string },
) {
    const host =
        repo.host ??
        (
            latest.report.sources as {
                repository?: { id?: string; host?: string; platform?: string };
            }[]
        )?.find(
            ({ repository: r }) =>
                r?.id === repo.id &&
                (!repo.platform || !r.platform || r.platform === repo.platform),
        )?.repository?.host ??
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
    // An area nobody asked one of the scans to read is not one it left unread.
    const covered = (area: string) =>
        [earlier, latest].every(
            ({ analyses }) =>
                !analyses ||
                areaAnalyses[area].some((a) => analyses.includes(a)),
        );
    const notCompared = new Set<string>();
    for (const item of [...was, ...now]) {
        if (comparable(item)) continue;
        if (item.area === "cloud") {
            for (const m of item.members ?? []) {
                const name = accountOf(m);
                if (name && !cloudOk(name))
                    notCompared.add(
                        `cloud account ${name} (${covered("cloud") ? "not read in full" : ONE_SCAN_ONLY})`,
                    );
            }
            continue;
        }
        const area = countArea(item);
        if (area)
            notCompared.add(
                `${areaName[area]} (${covered(area) ? NOT_COMPARED_REASON[reasonKey[area]] : ONE_SCAN_ONLY})`,
            );
    }
    return { ...diff, notCompared: [...notCompared] };
}

const ENDED = ["completed", "stopped_by_budget", "failed"];
const REPORT_AREAS = ["supply", "infrastructure", "cloud"] as const;

/** At most this many repositories have their reports read at once. */
export const MAX_REPOSITORIES = 10;

type ReportSource = {
    scan: SecurityScan;
    areas: Analysis[];
    /** Whether the repository's checks are read from this scan's report. */
    checks: boolean;
};

/**
 * The scans whose reports the list needs: for each repository, the newest
 * one that read each area, so a later scan of the code alone does not empty
 * the dependencies. Cloud accounts are the team's, not a repository's: the
 * newest read of them, whichever repository was scanned.
 */
export function reportSources(scans: SecurityScan[]) {
    const seen = new Set<string>();
    const repositories = new Set<string>();
    let more = 0;
    const sources: ReportSource[] = [];
    for (const scan of scans) {
        if (
            !ENDED.includes(scan.status) ||
            !scan.contextProfile ||
            !reportPresent(scan)
        )
            continue;
        const repository = repositoryKey(scan.repository);
        // The limit is of repositories: the cloud accounts are none.
        const past =
            !isCloudTarget(scan.repository) &&
            !repositories.has(repository) &&
            repositories.size >= MAX_REPOSITORIES;
        if (past) more += 1;
        else if (!isCloudTarget(scan.repository)) repositories.add(repository);
        const areas = REPORT_AREAS.filter((area) => {
            if (past && area !== "cloud") return false;
            const key = area === "cloud" ? area : repository + area;
            if (!includesArea(scan, area) || seen.has(key)) return false;
            seen.add(key);
            return true;
        });
        if (areas.length)
            sources.push({
                scan,
                areas,
                checks: areas.includes("infrastructure"),
            });
    }
    // A scan of the dependencies alone reads credentials and agent files
    // too: its checks stand until a scan reads the infrastructure.
    for (const source of sources) {
        const key = repositoryKey(source.scan.repository);
        if (
            source.areas.includes("supply") &&
            !seen.has(key + "infrastructure")
        )
            source.checks = true;
    }
    return { sources, capped: more > 0 };
}

/** A check split into the places still open and the ones the team accepted. */
function splitAccepted(checks: CheckIssue[], marks: AcceptedRisk[]) {
    const live = marks.filter((m) => !m.expired && !isBroadKey(m.key));
    if (!live.length) return { open: checks, accepted: [] };
    const byKey = new Map(live.map((m) => [normalizeMarkKey(m.key), m]));
    const { issues: open } = visiblePlaces(
        checks,
        new Set(live.map((m) => m.key)),
    );
    const shown = new Map(open.map((c) => [c.key, c]));
    const accepted = checks.flatMap((check) => {
        const kept = new Set(shown.get(check.key)?.resources);
        const resources = check.resources.filter((r) => !kept.has(r));
        if (!resources.length) return [];
        const decisions = [
            ...new Set(
                [check.key, ...resources.map((r) => r.key)].flatMap(
                    (key) => (key && byKey.get(normalizeMarkKey(key))) || [],
                ),
            ),
        ];
        return [{ check: { ...check, resources }, decisions }];
    });
    return { open, accepted };
}

/** How many earlier scans are opened to find an account's last good read. */
const EARLIER_READS = 5;

/** What an earlier scan read of some accounts, and nothing else of it. */
export function onlyAccounts(report: Report, ids: ReadonlySet<string>): Report {
    const accounts = (report.accounts ?? []).filter((a) =>
        ids.has(a.connectionId),
    );
    const names = new Set(accounts.map((a) => a.name));
    return {
        ...report,
        accounts,
        // One worded over several accounts goes: its findings are still listed.
        cloudPriorities: report.cloudPriorities?.filter((p) =>
            p.findings.every((f) => names.has(f.account)),
        ),
    };
}

/** A scan of one connected account alone: it says nothing of the others. */
const readsOneAccount = (scan: SecurityScan) =>
    !!scan.contextProfile?.startsWith("c_");

type EarlierRead = { scan: SecurityScan; report: Report };

/**
 * The last good read of each account the newest cloud scan could not open,
 * or was not asked to read. An account that stops answering, or that a re-run
 * of another one left out, keeps its issues: without them the list would read
 * as if they were gone.
 */
function useEarlierCloudReads(
    scans: SecurityScan[],
    newest?: SecurityScan,
    report?: Report,
) {
    const client = useQueryClient();
    const failed = (report?.accounts ?? [])
        .filter((a) => a.status === "failed")
        .map((a) => a.connectionId);
    const read = (report?.accounts ?? []).map((a) => a.connectionId);
    const partly = !!newest && readsOneAccount(newest);
    const earlier = newest
        ? scans
              .slice(scans.findIndex((s) => s.uuid === newest.uuid) + 1)
              .filter(
                  (s) =>
                      !!s.contextProfile &&
                      s.teamId === newest.teamId &&
                      reportPresent(s) &&
                      includesArea(s, "cloud"),
              )
              .slice(0, EARLIER_READS)
        : [];
    return useQuery({
        queryKey: [
            "security-scan",
            newest?.uuid,
            "earlier-cloud-reads",
            failed,
            read,
            earlier.map((s) => s.uuid),
        ],
        enabled:
            !!report && (failed.length > 0 || partly) && earlier.length > 0,
        queryFn: async () => {
            const missing = new Set(failed);
            const known = new Set(read);
            // Until a scan of every account says which ones there are.
            let more = partly;
            const reads: EarlierRead[] = [];
            for (const scan of earlier) {
                if (!missing.size && !more) break;
                const { applicationReport } = await client.fetchQuery(
                    securityScanReportQuery(scan.uuid),
                );
                const found = new Set<string>();
                for (const a of applicationReport?.accounts ?? []) {
                    const first = more && !known.has(a.connectionId);
                    if (!first && !missing.has(a.connectionId)) continue;
                    known.add(a.connectionId);
                    // Not read there either: listed once, as not read.
                    if (a.status !== "failed" || first)
                        found.add(a.connectionId);
                    if (a.status === "failed") missing.add(a.connectionId);
                    else missing.delete(a.connectionId);
                }
                if (!readsOneAccount(scan)) more = false;
                if (!applicationReport || !found.size) continue;
                reads.push({
                    scan,
                    report: onlyAccounts(applicationReport, found),
                });
            }
            return reads;
        },
    });
}

const asQueueFinding = (f: IssueListItem) => ({
    uuid: f.uuid,
    title: f.title,
    severity: f.severity,
    // The queue holds open items: a row carries its own status beside it.
    status: "open",
    filePath: f.filePath,
    ...(f.vulnerabilityClass
        ? { vulnerabilityClass: f.vulnerabilityClass }
        : {}),
    ...(f.startLine ? { startLine: f.startLine } : {}),
    ...(f.owner ? { owner: formatOwner(f.owner) } : {}),
    ...(f.evidence ? { evidence: f.evidence } : {}),
});

/** The last two reports of one repository, to tell what is new and gone. */
export function useQueueComparison(scans: SecurityScan[]) {
    const one = new Set(scans.map((s) => repositoryKey(s.repository))).size;
    const withReport =
        one === 1
            ? scans
                  .filter(
                      (s) =>
                          ENDED.includes(s.status) &&
                          reportPresent(s) &&
                          s.contextProfile,
                  )
                  .slice(0, 2)
            : [];
    const reports = useQueries({
        queries: withReport.map((s) => securityScanReportQuery(s.uuid)),
    });
    const [latest, earlier] = reports.map(
        (r): Report | undefined => r.data?.applicationReport,
    );
    return {
        latest,
        earlierScan: withReport[1],
        comparison:
            latest && earlier
                ? compareQueues(
                      { report: latest, analyses: withReport[0]?.analyses },
                      { report: earlier, analyses: withReport[1]?.analyses },
                      withReport[0].repository,
                  )
                : undefined,
    };
}

/**
 * Everything the scans found, in one order: code findings, repository
 * checks, dependencies and cloud, open or already decided.
 */
export function useSecurityRows({
    scans,
    findings,
}: {
    scans: SecurityScan[];
    findings: IssueListItem[];
}) {
    const { sources, capped } = reportSources(scans);
    // The cache every report view reads: one request per scan, whoever asks.
    const reports = useQueries({
        queries: sources.map(({ scan }) => securityScanReportQuery(scan.uuid)),
    });
    const marks = useQueries({
        queries: sources.map(({ scan, checks }) => ({
            ...acceptedRisksQuery(scan.teamId, scan.repository.id),
            enabled: checks && !!scan.teamId,
        })),
    });
    const cloudAt = sources.findIndex((s) => s.areas.includes("cloud"));
    const earlierCloud = useEarlierCloudReads(
        scans,
        sources[cloudAt]?.scan,
        reports[cloudAt]?.data?.applicationReport,
    );
    const { comparison, earlierScan } = useQueueComparison(scans);
    const newKeys = new Set(comparison?.new.map((i) => i.key));
    const openKeys = new Set(comparison?.open.map((i) => i.key));

    const byId = new Map(findings.map((f) => [f.uuid, f]));
    const rows: SecurityRow[] = fixQueue({
        findings: [...findings]
            .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
            .map(asQueueFinding),
    }).map((item) => {
        const finding = byId.get(item.issueId!)!;
        return {
            id: item.key,
            item: {
                ...item,
                ...(finding.filePath && finding.startLine
                    ? { where: `${finding.filePath}:${finding.startLine}` }
                    : {}),
            },
            status: finding.status,
            found: finding.createdAt,
            repository: finding.repository,
        };
    });

    const several =
        new Set(sources.map(({ scan }) => repositoryKey(scan.repository)))
            .size > 1;
    const unreadable: SecurityScan[] = [];
    const cut: ReturnType<typeof cloudCut> = [];
    sources.forEach(({ scan, areas, checks: readChecks }, n) => {
        const report = reports[n]?.data?.applicationReport;
        if (!report) {
            if (reports[n] && !reports[n].isPending) unreadable.push(scan);
            return;
        }
        if (areas.includes("cloud")) cut.push(...cloudCut(report));
        // Until the marks are read, an accepted check would show as open.
        const checks =
            readChecks && !marks[n]?.isLoading
                ? repositoryChecks(report.sources as never)
                : [];
        const { open, accepted } = splitAccepted(checks, marks[n]?.data ?? []);
        const add = (
            items: QueueItem[],
            all: CheckIssue[],
            extra: (item: QueueItem) => Partial<SecurityRow>,
        ) => {
            const checkOf = new Map(all.map((c) => [c.key, c]));
            for (const item of items) {
                const team = item.area === "cloud";
                rows.push({
                    // Two repositories can break one rule: the key alone
                    // would name both rows.
                    id:
                        several && !team
                            ? repositoryKey(scan.repository) + "|" + item.key
                            : item.key,
                    item,
                    status: "open",
                    found:
                        openKeys.has(item.key) && earlierScan
                            ? earlierScan.createdAt
                            : scan.createdAt,
                    ...(team ? {} : { repository: scan.repository }),
                    teamId: scan.teamId,
                    ...(checkOf.has(item.key)
                        ? { check: checkOf.get(item.key) }
                        : {}),
                    ...(newKeys.has(item.key) ? { isNew: true } : {}),
                    ...extra(item),
                });
            }
        };
        add(
            fixQueue({
                checks: open,
                ...(areas.includes("supply")
                    ? {
                          packages: report.monitoring?.packages,
                          runtimes: report.monitoring?.runtimes,
                      }
                    : {}),
                ...(areas.includes("cloud")
                    ? {
                          cloud: cloudOf(report),
                          unreadAccounts: unreadOf(report),
                      }
                    : {}),
            }),
            open,
            () => ({}),
        );
        add(
            fixQueue({ checks: accepted.map((a) => a.check) }),
            accepted.map((a) => a.check),
            (item) => ({
                id: `${several ? repositoryKey(scan.repository) + "|" : ""}accepted|${item.key}`,
                status: "dismissed",
                isNew: false,
                accepted: accepted.find((a) => a.check.key === item.key)
                    ?.decisions,
            }),
        );
    });

    const notRead: { name: string; at: string; skipped?: true }[] = [];
    const tried = new Set(
        (reports[cloudAt]?.data?.applicationReport?.accounts ?? []).map(
            (a) => a.connectionId,
        ),
    );
    for (const { scan, report } of earlierCloud.data ?? []) {
        cut.push(...cloudCut(report));
        for (const { name, connectionId, status } of report.accounts ?? [])
            if (status !== "failed")
                notRead.push({
                    name,
                    at: scan.createdAt,
                    ...(tried.has(connectionId) ? {} : { skipped: true }),
                });
        for (const item of fixQueue({
            cloud: cloudOf(report),
            unreadAccounts: unreadOf(report),
        }))
            rows.push({
                // Another account can have the same check today.
                id: `earlier|${scan.uuid}|${item.key}`,
                item,
                status: "open",
                found: scan.createdAt,
                teamId: scan.teamId,
                lastRead: scan.createdAt,
            });
    }
    if (earlierCloud.isError && sources[cloudAt])
        unreadable.push(sources[cloudAt].scan);

    return {
        rows: rows.sort((a, b) => compareQueueItems(a.item, b.item)),
        /** Reports still being read: the list is not all there is yet. */
        loading:
            reports.some((r) => r.isPending) ||
            marks.some((m) => m.isLoading) ||
            earlierCloud.isLoading,
        /** Scans whose report could not be read: their rows are missing. */
        unreadable,
        /** Cloud accounts with more findings than the report lists. */
        cut,
        /** Accounts the last scan could not read or left out (`skipped`), and the read shown instead. */
        notRead,
        capped,
    };
}
