"use client";

import { useState, type CSSProperties } from "react";
import { Button } from "@components/ui/button";
import { Checkbox } from "@components/ui/checkbox";
import { Input } from "@components/ui/input";
import { countText } from "@libs/security-scan/domain/cloud-groups";
import {
    acceptedView,
    MAX_GROUP,
    type Mark,
} from "@services/security-scans/accepted-view";
import { agentPrompt, fixPrompt } from "@services/security-scans/agent-prompt";
import {
    cloudRequest,
    type AccountCheck,
    type AccountReport,
    type CloudModule,
    type Connection,
} from "@services/security-scans/cloud";
import {
    cvesOf,
    fixFirst,
    groupIssues,
    kindCopy,
    kinds,
    type Issue,
    type Kind,
} from "@services/security-scans/cloud-issues";
import {
    signInLead,
    signInReport,
    type AccountCause,
} from "@services/security-scans/cloud-sign-in";
import type { DecisionEntry } from "@services/security-scans/decisions";
import { standardUrl } from "@services/security-scans/image-issues";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, CircleAlert, Copy, ExternalLink } from "lucide-react";
import {
    DecisionHistory,
    RevokeAccepted,
} from "src/app/(app)/deep-scan/_components/decision-history";
import {
    UnpinnedActionsOld,
    UnpinnedActionsTable,
} from "src/app/(app)/deep-scan/_components/unpinned-actions-table";
import { severityColorVar } from "src/core/components/system/issue-severity-level-badge";
import { apiErrorMessage } from "src/core/utils/api-error";
import { ClipboardHelpers } from "src/core/utils/clipboard";

/** The modules whose read can fill each section. */
const moduleOf: Record<Kind, CloudModule[]> = {
    threat: ["threats", "activity"],
    exposure: ["posture", "governance"],
    account: ["threats", "governance", "instances", "activity"],
    vulnerability: ["threats"],
    hygiene: ["posture"],
};
/** 'Kodus tried to sign in as {issuer} to {roleArn}. ' on a refusal, 'signed in' once AWS accepted it. */
export function signedInLine(
    signed?: { issuer?: string; roleArn: string },
    cause?: AccountCause,
) {
    const line = signInLead(cause, signed?.issuer, signed?.roleArn);
    return line ? line + " " : "";
}

export const moduleNames: Record<CloudModule, string> = {
    posture: "Storage settings",
    threats: "Security alerts",
    keys: "Leaked keys",
    governance: "Account access settings",
    instances: "Server credentials",
    activity: "Attack agent traces",
};
const CHECK_NAMES = {
    policy: "public access status",
    encryption: "default encryption",
    versioning: "versioning",
    logging: "access logging",
} as const;
/** Security Hub reads at most this many findings of each kind: see MAX_HUB_PAGES. */
const HUB_CAP = 500;

/**
 * What a section says when it holds nothing: always what was read, and the
 * filter, never a bare claim. Older reports lack some facts: the sentence
 * then names less, never more.
 */
export function emptyText(
    kind: Kind,
    report: Pick<
        AccountReport,
        "region" | "posture" | "threats" | "modules" | "activity"
    >,
    connection: { region?: string } = {},
): string {
    const region = report.region ?? connection.region;
    const at = region ? ", region " + region : "";
    const posture = report.posture;
    const buckets = posture
        ? posture.checked + " of " + plural(posture.buckets, "bucket")
        : "";
    const threats = report.threats;
    switch (kind) {
        case "threat": {
            const traces = report.activity
                ? "No names or log changes that known AI attack agents leave were found in what was read: IAM users and roles, and " +
                  report.activity.days +
                  " days of events in " +
                  report.activity.regions.join(" and ") +
                  ". They can use other names, so this does not show the account is clean."
                : "";
            if (!threats && traces) return traces;
            const alerts =
                threats?.source === "GuardDuty"
                    ? "No active GuardDuty findings of medium severity and above found in what was read" +
                      at +
                      "."
                    : "No signs of an attack found in what was read: Security Hub findings of medium severity and above, active and not yet reviewed" +
                      at +
                      (threats?.pages
                          ? " (" + plural(threats.pages, "page") + " read)"
                          : "") +
                      ".";
            return traces ? alerts + " " + traces : alerts;
        }
        case "exposure":
            return (
                (posture
                    ? "No public buckets by policy found in what was read: " +
                      buckets +
                      at +
                      ". ACLs were not read."
                    : "No exposed resources found in what was read: account governance checks" +
                      at +
                      ".") +
                (posture?.deniedChecks?.includes("policy")
                    ? " The public access status was not readable on some buckets."
                    : "")
            );
        case "account": {
            const read = [
                threats?.source === "Security Hub" &&
                    "Security Hub" + (region ? " (region " + region + ")" : ""),
                report.modules.governance === "read" &&
                    "account access checks (IAM)",
                report.modules.instances === "read" &&
                    "server credentials (EC2)",
                report.modules.activity === "read" && "event history",
            ].filter(Boolean);
            return (
                "No failed security controls of medium severity and above found in what was read: " +
                (read.length ? read.join(" and ") : "the account checks") +
                "."
            );
        }
        case "vulnerability":
            return (
                "No known vulnerabilities (CVEs) of critical, high or medium severity found in what was read: Security Hub findings" +
                at +
                "."
            );
        case "hygiene":
            return (
                "Versioning, encryption and access logs are on in the " +
                (posture ? buckets : "buckets") +
                " read."
            );
    }
}

/** How much of the account's storage and findings the read covered, one line each. */
export function coverageNotes(
    report: Pick<
        AccountReport,
        "region" | "posture" | "threats" | "instances" | "activity"
    >,
    connection: { region?: string } = {},
): string[] {
    const notes: string[] = [];
    const region = report.region ?? connection.region ?? "this region";
    const p = report.posture;
    if (p) {
        const notRead = p.notRead ?? 0;
        const leftOut = p.leftOut ?? 0;
        if (p.timedOut)
            notes.push(
                `${p.checked} of ${plural(p.buckets, "bucket")} read before the time limit. ${p.buckets - p.checked} were not read.`,
            );
        else if (notRead > 0 && p.deniedChecks?.length)
            notes.push(
                `${p.checked} of ${plural(p.buckets - leftOut, "bucket")} read, ${notRead} not readable. Not readable: the role was denied ${p.deniedChecks.map((c) => CHECK_NAMES[c]).join(", ")}.`,
            );
        if (leftOut > 0)
            notes.push(
                `${p.checked} of ${plural(p.buckets, "bucket")} read (limit ${p.buckets - leftOut}). ${leftOut} were not read.`,
            );
        else if (p.notRead === undefined && p.truncated)
            // Older reports: only the first buckets were read.
            notes.push(
                `The account has ${p.buckets} buckets; the scan read the first ${p.checked}.`,
            );
    }
    const t = report.threats;
    if (t?.capped && t.source === "Security Hub")
        notes.push(
            `Read the first ${HUB_CAP} findings of this kind in region ${region}. More exist: open Security Hub to see them. Counts of security alerts below are a floor: there are at least that many.`,
        );
    if (t?.incomplete)
        notes.push(
            `Security Hub stopped answering in region ${region} before every page was read. The findings read so far are shown, and their counts are a floor.`,
        );
    if (t?.hub === "not-available" && t.source === "GuardDuty")
        notes.push(
            `Security Hub did not answer in region ${region}; GuardDuty was read instead.`,
        );
    const i = report.instances;
    if (i?.notRead.length)
        notes.push(
            `Servers read in ${i.regions - i.notRead.length} of ${plural(i.regions, "region")}. Not read: ${i.notRead.join(", ")}.`,
        );
    if (i?.capped)
        notes.push(
            "Some regions have more servers than one scan reads, so server counts are a floor.",
        );
    if (report.activity?.capped)
        notes.push(
            "The account has more names or events than one scan reads, so counts from the event history are a floor.",
        );
    return notes;
}
function ago(iso: string, now: number) {
    const minutes = Math.round((now - Date.parse(iso)) / 60_000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return minutes + " min ago";
    const hours = Math.round(minutes / 60);
    return hours < 24 ? hours + " h ago" : Math.round(hours / 24) + " d ago";
}
/** The day, n days from today, when an accepted risk is decided again. */
const reviewDate = (days: number) =>
    new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const plural = (n: number, one: string, many = one + "s") =>
    n + " " + (n === 1 ? one : many);
/** The fix text came from the provider, not from Kodus: say whose it is. */
const providerOwn = (origin?: string) => origin === "Security Hub";
/** Provider links are kept only on AWS or NVD by the API; checked again here. */
const safe = (url?: string) => (url?.startsWith("https://") ? url : undefined);
const awsConsole = (url: string) => {
    const host = URL.canParse(url) ? new URL(url).hostname : "";
    return (
        host === "console.aws.amazon.com" ||
        host.endsWith(".console.aws.amazon.com")
    );
};
export const anchor = (key: string) =>
    "issue-" + key.replace(/[^a-zA-Z0-9]+/g, "-").slice(0, 80);

/**
 * The connection's account, as the last deep scan with Cloud read
 * it, and what to act on first and how. The scan reads it: there is no
 * separate check to run here.
 */
export function AccountCheckPanel({
    teamId,
    connection,
}: {
    teamId: string;
    connection: Pick<Connection, "id" | "modules"> &
        Partial<Pick<Connection, "provider" | "region">>;
}) {
    const cloud = connection.provider === "gcp" ? "Google Cloud" : "AWS";
    const [error, setError] = useState("");
    const [now] = useState(Date.now);
    const [open, setOpen] = useState<string[]>([]);
    const [picked, setPicked] = useState<string[]>([]);
    const [copied, setCopied] = useState(false);
    const query = useQuery({
        queryKey: ["cloud-report", teamId, connection.id],
        queryFn: () =>
            cloudRequest<AccountCheck>(teamId, {
                operation: "report",
                id: connection.id,
            }),
        refetchInterval: (q) =>
            q.state.data?.status === "running" ? 2000 : false,
    });
    const check = query.data;
    const running = check?.status === "running";
    const report = check && "report" in check ? check.report : undefined;
    // A failed read is one state, never "read": a report that only records
    // the refused sign-in is not shown, and the header says the read failed.
    const failedRead = check?.status === "failed";
    // Cost issues ignored before the cost module was removed are not shown.
    const marks = ((check && "ignored" in check && check.ignored) || []).filter(
        (i) => !i.key.startsWith("cost:"),
    );
    // Grouped and ordered here, from the findings the report already holds:
    // the request carries nothing more for it.
    const all = report ? groupIssues(report.findings, report) : [];
    // A place is hidden only by a mark of its own; past its review date it is
    // back in the list until decided again.
    const view = acceptedView(all, marks);
    const issues = view.issues;
    const ignored = view.accepted;
    const due = view.due;
    const chosen = issues.filter((i) => picked.includes(i.key));
    const pick = (key: string, on: boolean) => {
        setCopied(false);
        setPicked((keys) =>
            on ? [...keys, key] : keys.filter((k) => k !== key),
        );
    };
    const denied = report
        ? // Reports stored before the cost module was removed may still name it.
          (Object.keys(moduleNames) as CloudModule[]).filter(
              (m) => report.modules[m] === "denied",
          )
        : [];
    const unread = report
        ? (Object.keys(moduleNames) as CloudModule[]).filter(
              (m) => report.modules[m] === "failed",
          )
        : [];
    const hub = report?.threats?.source !== "none";
    // Only the modules the connection asks for; Google Cloud reads only
    // governance here, its storage is compared elsewhere.
    const sources = (k: Kind) =>
        moduleOf[k].filter(
            (m) =>
                (connection.provider !== "gcp" || m === "governance") &&
                (connection.modules?.includes(m) ??
                    report?.modules[m] !== undefined),
        );
    const read = (m: CloudModule) =>
        report?.modules[m] === "read" && (hub || m !== "threats");
    /** A section some of whose modules were not read never says it is clean. */
    const partly = (kind: Kind, modules: CloudModule[]) => {
        const missing = modules.filter((m) => !read(m));
        return missing.length
            ? "Nothing found in " +
                  modules
                      .filter(read)
                      .map((m) => moduleNames[m])
                      .join(", ") +
                  ". " +
                  missing.map((m) => moduleNames[m]).join(", ") +
                  " not read."
            : report
              ? emptyText(kind, report, connection)
              : "";
    };
    async function ignore(key: string, reason: string, until?: string) {
        setError("");
        try {
            await cloudRequest(teamId, {
                operation: "ignore",
                id: connection.id,
                config: { key, reason, ...(until ? { until } : {}) },
            });
            await query.refetch();
            return true;
        } catch (err) {
            setError(apiErrorMessage(err) ?? "Could not save that.");
            return false;
        }
    }
    /** Takes an accepted place back: a revoked entry with why, kept in the history. */
    async function revoke(key: string, reason: string) {
        setError("");
        try {
            await cloudRequest(teamId, {
                operation: "ignore",
                id: connection.id,
                config: { key, reason, undo: true },
            });
            await query.refetch();
            return true;
        } catch (err) {
            setError(apiErrorMessage(err) ?? "Could not save that.");
            return false;
        }
    }
    const history = (key: string) =>
        cloudRequest<DecisionEntry[]>(teamId, {
            operation: "history",
            id: connection.id,
            config: { key },
        });
    async function ignoreMany(keys: string[], reason: string, until?: string) {
        setError("");
        try {
            for (const key of keys)
                await cloudRequest(teamId, {
                    operation: "ignore",
                    id: connection.id,
                    config: { key, reason, ...(until ? { until } : {}) },
                });
            await query.refetch();
            return true;
        } catch (err) {
            await query.refetch();
            setError(apiErrorMessage(err) ?? "Could not save that.");
            return false;
        }
    }
    const show = (key: string) => {
        setOpen((keys) => (keys.includes(key) ? keys : [...keys, key]));
        requestAnimationFrame(() =>
            document
                .getElementById(anchor(key))
                ?.scrollIntoView?.({ behavior: "smooth", block: "start" }),
        );
    };
    return (
        <section aria-label="Account check" className="space-y-4">
            <div className="flex items-start justify-between gap-3">
                <div>
                    <h3 className="font-medium">Account check</h3>
                    <p className="text-text-secondary text-xs leading-5">
                        {running
                            ? "Reading the account during the deep scan…"
                            : failedRead
                              ? "Not read by the deep scan." +
                                (report && !report.signIn
                                    ? " Showing the last good read, " +
                                      ago(report.checkedAt, now) +
                                      "."
                                    : "")
                              : report
                                ? [
                                      "Read by the deep scan " +
                                          ago(report.checkedAt, now),
                                      report.posture &&
                                          report.posture.checked +
                                              " of " +
                                              plural(
                                                  report.posture.buckets,
                                                  "bucket",
                                              ) +
                                              " read",
                                      report.threats &&
                                          report.threats.source !== "none" &&
                                          "findings from " +
                                              report.threats.source,
                                      report.code &&
                                          plural(
                                              report.code.mapped,
                                              "finding",
                                          ) + " traced to Terraform",
                                  ]
                                      .filter(Boolean)
                                      .join(" · ")
                                : "Run a deep scan with Cloud to read this account. The read is read-only and spends no tokens."}
                    </p>
                </div>
            </div>
            {(error || check?.status === "failed") && (
                <p role="alert" className="text-danger text-xs">
                    {error ||
                        (check?.status === "failed" && check.failure
                            ? `Failed ${check.finishedAt ? ago(check.finishedAt, now) : "in the last deep scan"}: ` +
                              signInReport({
                                  cause: check.failure.cause,
                                  error: check.failure.error,
                                  stage: check.failure.stage,
                                  signedWith: check.failure.signedWith,
                              })
                            : "The last read of this account failed. Use Test connection to see why.")}
                </p>
            )}
            {report?.signIn && !failedRead && (
                <Notice>
                    Nothing was read:{" "}
                    {signInReport({
                        cause: report.signIn.cause ?? "unknown",
                        error: report.signIn.error,
                        stage: report.signIn.stage,
                        signedWith: report.signedWith,
                    })}
                </Notice>
            )}
            {denied.length > 0 && (
                <Notice>
                    {cloud} refused the{" "}
                    {denied.map((m) => moduleNames[m]).join(", ")} read. Test
                    the connection; the stack may be missing that module’s
                    grant.
                </Notice>
            )}
            {unread.length > 0 && (
                <Notice>
                    Failed: {unread.map((m) => moduleNames[m]).join(", ")} (run
                    the scan again).
                </Notice>
            )}
            {!hub && (
                <Notice>
                    Neither Security Hub nor GuardDuty is on in this region, so
                    account controls, CVEs and attacks are not checked. Turn on
                    Security Hub to see them.
                </Notice>
            )}
            {report?.code?.partial && (
                <p className="text-text-secondary text-xs">
                    Some of the connection’s Terraform could not be read (a
                    repository left the team, a file too large, or the Git
                    provider refused); issues declared there show without a
                    file.
                </p>
            )}
            {report &&
                coverageNotes(report, connection).map((note) => (
                    <p key={note} className="text-text-secondary text-xs">
                        {note}
                    </p>
                ))}
            {report && !report.signIn && (
                <>
                    <FixFirst issues={fixFirst(issues)} onShow={show} />
                    {issues.length > 1 && (
                        <div className="flex items-center justify-end gap-2">
                            <Button
                                size="xs"
                                variant="cancel"
                                onClick={() => {
                                    setCopied(false);
                                    setPicked(
                                        chosen.length === issues.length
                                            ? []
                                            : issues.map((i) => i.key),
                                    );
                                }}>
                                {chosen.length === issues.length
                                    ? "Clear selection"
                                    : "Select all"}
                            </Button>
                            <Button
                                size="xs"
                                variant="cancel"
                                leftIcon={<Copy />}
                                disabled={!chosen.length}
                                onClick={() => {
                                    ClipboardHelpers.copyTextToClipboard(
                                        fixPrompt(chosen),
                                    );
                                    setCopied(true);
                                }}>
                                {copied && chosen.length
                                    ? "Copied"
                                    : chosen.length
                                      ? `Copy prompt for ${chosen.length} selected`
                                      : "Select issues to copy one prompt"}
                            </Button>
                        </div>
                    )}
                    {kinds
                        .filter((k) => sources(k).some(read))
                        .map((k) => (
                            <KindSection
                                key={k}
                                kind={k}
                                emptyText={partly(k, sources(k))}
                                issues={issues.filter((i) => i.kind === k)}
                                open={open}
                                onToggle={(key, isOpen) =>
                                    setOpen((keys) =>
                                        isOpen
                                            ? keys.includes(key)
                                                ? keys
                                                : [...keys, key]
                                            : keys.filter((x) => x !== key),
                                    )
                                }
                                onIgnore={ignore}
                                onIgnoreMany={ignoreMany}
                                picked={picked}
                                onPick={pick}
                            />
                        ))}
                    {due.length > 0 && (
                        <p className="text-text-secondary text-xs">
                            {plural(due.length, "accepted place")} passed{" "}
                            {due.length === 1 ? "its" : "their"} review date and{" "}
                            {due.length === 1 ? "is" : "are"} back in the list:
                            decide again.
                        </p>
                    )}
                    <NeedsReview
                        items={view.needsReview}
                        onAccept={ignoreMany}
                        onUndo={revoke}
                    />
                    {ignored.length > 0 && (
                        <details className="group/ignored rounded-lg border">
                            <summary className="text-text-secondary flex cursor-pointer items-center gap-2 px-3 py-2 text-xs">
                                <ChevronRight className="size-3.5 transition-transform group-open/ignored:rotate-90" />
                                {plural(ignored.length, "place")} accepted until{" "}
                                {ignored.length === 1 ? "its" : "their"} review
                                date
                            </summary>
                            <ul className="divide-y border-t text-xs">
                                {ignored.map(({ mark: i, label }) => (
                                    <li
                                        key={i.key}
                                        className="flex items-start justify-between gap-3 px-3 py-2">
                                        <span className="space-y-1">
                                            <span className="font-medium">
                                                {label}
                                            </span>
                                            <span className="text-text-secondary block">
                                                {i.by
                                                    ? "accepted by " + i.by
                                                    : "accepted"}
                                                {i.until
                                                    ? " until " +
                                                      i.until.slice(0, 10)
                                                    : ""}
                                                {": " + i.reason}
                                            </span>
                                            <DecisionHistory
                                                queryKey={[
                                                    "cloud-history",
                                                    teamId,
                                                    connection.id,
                                                    i.key,
                                                ]}
                                                load={() => history(i.key)}
                                            />
                                        </span>
                                        <RevokeAccepted
                                            onRevoke={(reason) =>
                                                revoke(i.key, reason)
                                            }
                                        />
                                    </li>
                                ))}
                            </ul>
                        </details>
                    )}
                </>
            )}
        </section>
    );
}

function Notice({ children }: { children: React.ReactNode }) {
    return (
        <p role="alert" className="text-warning flex items-start gap-2 text-xs">
            <CircleAlert className="mt-0.5 size-4 shrink-0" />
            <span>{children}</span>
        </p>
    );
}

function Dot({ severity }: { severity: Issue["severity"] }) {
    return (
        <span
            className="size-2 shrink-0 rounded-full bg-(--tier)"
            style={{ "--tier": severityColorVar[severity] } as CSSProperties}
            aria-label={severity}
        />
    );
}

export function FixFirst({
    issues,
    onShow,
}: {
    issues: Issue[];
    onShow: (key: string) => void;
}) {
    if (!issues.length) return null;
    return (
        <section
            aria-label="Fix first"
            className="border-danger/40 space-y-2 rounded-lg border p-3">
            <h4 className="font-medium">Fix first</h4>
            <ol className="space-y-2">
                {issues.map((issue, n) => (
                    <li key={issue.key} className="flex items-start gap-3">
                        <span className="text-text-secondary w-4 shrink-0 text-right text-xs leading-5 tabular-nums">
                            {n + 1}.
                        </span>
                        <div className="min-w-0 flex-1">
                            <p className="flex items-center gap-2 leading-5">
                                <Dot severity={issue.severity} />
                                <span className="font-medium">
                                    {issue.title}
                                </span>
                                <span className="text-text-secondary text-xs">
                                    {countText(
                                        issue.resources.length,
                                        issue.floor,
                                    )}
                                </span>
                            </p>
                            {issue.reason && (
                                <p className="text-xs leading-5">
                                    <span className="font-medium">
                                        Why first:{" "}
                                    </span>
                                    {issue.reason}.
                                </p>
                            )}
                            {(issue.step ?? issue.fix?.text) && (
                                <p className="text-text-secondary line-clamp-2 text-xs leading-5">
                                    {issue.step ?? issue.fix?.text}
                                </p>
                            )}
                        </div>
                        <Button
                            size="xs"
                            variant="helper"
                            onClick={() => onShow(issue.key)}>
                            How to fix
                        </Button>
                    </li>
                ))}
            </ol>
        </section>
    );
}

function KindSection({
    kind,
    issues,
    open,
    onToggle,
    onIgnore,
    onIgnoreMany,
    picked,
    onPick,
    children,
    emptyText,
}: {
    kind: Kind;
    /** Says what was read when only part of the section's modules was. */
    emptyText: string;
    issues: Issue[];
    open: string[];
    onToggle: (key: string, open: boolean) => void;
    onIgnore: (key: string, reason: string, until?: string) => Promise<boolean>;
    onIgnoreMany?: (
        keys: string[],
        reason: string,
        until?: string,
    ) => Promise<boolean>;
    picked?: string[];
    onPick?: (key: string, selected: boolean) => void;
    children?: React.ReactNode;
}) {
    return (
        <section aria-label={kindCopy[kind].title} className="space-y-2">
            <header>
                <h4 className="flex items-center justify-between font-medium">
                    {kindCopy[kind].title}
                    {issues.length > 0 && (
                        <span className="text-text-secondary text-xs font-normal">
                            {plural(issues.length, "issue")}
                        </span>
                    )}
                </h4>
                <p className="text-text-secondary text-xs">
                    {kindCopy[kind].why}
                </p>
            </header>
            {children}
            {issues.length ? (
                <ul className="divide-y rounded-lg border">
                    {issues.map((issue) => (
                        <IssueRow
                            key={issue.key}
                            issue={issue}
                            open={open.includes(issue.key)}
                            onToggle={(o) => onToggle(issue.key, o)}
                            onIgnore={onIgnore}
                            onIgnoreMany={onIgnoreMany}
                            {...(onPick && {
                                selected: !!picked?.includes(issue.key),
                                onSelect: (on: boolean) =>
                                    onPick(issue.key, on),
                            })}
                        />
                    ))}
                </ul>
            ) : (
                <p className="text-text-secondary rounded-lg border px-3 py-2 text-xs">
                    {emptyText}
                </p>
            )}
        </section>
    );
}

const SHOWN = 20;

export function IssueRow({
    issue,
    open,
    onToggle,
    onIgnore,
    onIgnoreMany,
    selected,
    onSelect,
}: {
    issue: Issue;
    open: boolean;
    onToggle: (open: boolean) => void;
    /** Absent where nothing is recorded to ignore by, as for base images. */
    onIgnore?: (
        key: string,
        reason: string,
        until?: string,
    ) => Promise<boolean>;
    /** One reason and date for several places; else one call per place. */
    onIgnoreMany?: (
        keys: string[],
        reason: string,
        until?: string,
    ) => Promise<boolean>;
    /** With onSelect, a checkbox to pick the issue for one shared prompt. */
    selected?: boolean;
    onSelect?: (selected: boolean) => void;
}) {
    // The marks the open form will write: one place, or every place.
    const [target, setTarget] = useState<string[] | null>(null);
    const [reason, setReason] = useState("");
    const [days, setDays] = useState("90");
    const placeKeys = issue.resources
        .map((r) => r.key)
        .filter((k): k is string => !!k);
    const open_ = (keys: string[]) => {
        setReason("");
        setTarget(keys);
    };
    const save = async (keys: string[]) => {
        const until = reviewDate(Number(days));
        if (keys.length > 1 && onIgnoreMany)
            return onIgnoreMany(keys, reason.trim(), until);
        for (const key of keys)
            if (!(await onIgnore!(key, reason.trim(), until))) return false;
        return true;
    };
    const [copied, setCopied] = useState("");
    const [all, setAll] = useState(false);
    const cves = issue.kind === "vulnerability" ? cvesOf(issue) : [];
    // A package row: each advisory keeps its own Security Hub text and link,
    // shown per advisory, never as the text of the whole row.
    const advisories = issue.advisories ?? [];
    const rowFix = advisories.length ? undefined : issue.fix;
    const url = safe(rowFix?.url);
    const shown = all ? issue.resources : issue.resources.slice(0, SHOWN);
    return (
        <li id={anchor(issue.key)} className="scroll-mt-4">
            <details
                open={open}
                onToggle={(e) => onToggle(e.currentTarget.open)}
                className="group/issue">
                <summary className="flex cursor-pointer items-center gap-2 px-3 py-2">
                    {onSelect && (
                        <Checkbox
                            checked={!!selected}
                            aria-label={"Select " + issue.title}
                            onClick={(e) => e.stopPropagation()}
                            onCheckedChange={(v) => onSelect(v === true)}
                        />
                    )}
                    <ChevronRight className="text-text-secondary size-3.5 shrink-0 transition-transform group-open/issue:rotate-90" />
                    <Dot severity={issue.severity} />
                    <span className="min-w-0 flex-1 truncate font-medium">
                        {issue.title}
                    </span>
                    <span className="text-text-secondary shrink-0 text-xs">
                        {[
                            cves.length > 1 &&
                                plural(cves.length, "advisory", "advisories"),
                            countText(issue.resources.length, issue.floor),
                        ]
                            .filter(Boolean)
                            .join(" · ")}
                    </span>
                </summary>
                <div className="space-y-3 px-3 pt-1 pb-3 pl-9 text-xs leading-5">
                    {!!issue.standards?.length && (
                        <p className="text-text-secondary flex flex-wrap gap-x-2">
                            {issue.standards.map((id) => {
                                const href = standardUrl(id);
                                return href ? (
                                    <a
                                        key={id}
                                        href={href}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="text-primary-light underline">
                                        {id}
                                    </a>
                                ) : null;
                            })}
                        </p>
                    )}
                    {issue.meaning && (
                        <p>
                            {issue.meaning}
                            {issue.reason && (
                                <span className="text-text-secondary block">
                                    Order: {issue.reason}.
                                </span>
                            )}
                        </p>
                    )}
                    {issue.detail &&
                        issue.detail !== issue.meaning &&
                        (issue.kind !== "account" ||
                            issue.origin === "IAM" ||
                            issue.origin === "Google Cloud") && (
                            <p className="text-text-secondary">
                                {issue.detail}
                            </p>
                        )}
                    {advisories.length > 0 && (
                        <details className="group/advisories">
                            <summary className="text-text-secondary cursor-pointer">
                                {advisories.length === 1
                                    ? "The advisory, as Security Hub reports it"
                                    : `Each of the ${advisories.length} advisories, as Security Hub reports them`}
                            </summary>
                            <ul className="space-y-2 pt-1">
                                {advisories.map((a) => {
                                    const link = safe(a.fix?.url);
                                    return (
                                        <li
                                            key={a.id}
                                            className="text-text-secondary">
                                            <span className="text-text-primary font-medium">
                                                {a.id}
                                            </span>
                                            {" · "}
                                            {a.severity}
                                            {" · "}
                                            {a.fixedIn
                                                ? `fixed in ${a.fixedIn}`
                                                : a.fixedVersions.length
                                                  ? `fixed in ${a.fixedVersions.join(" or ")}, depending on the resource${a.unfixed ? " (some report none)" : ""}`
                                                  : "no fixed version reported"}
                                            {" · "}
                                            {countText(
                                                a.resources,
                                                issue.floor,
                                            )}
                                            {a.fix?.text && (
                                                <span className="block">
                                                    {a.fix.text}
                                                </span>
                                            )}
                                            {link && (
                                                <a
                                                    href={link}
                                                    target="_blank"
                                                    rel="noopener noreferrer"
                                                    className="text-primary-light inline-flex items-center gap-1 hover:underline">
                                                    {awsConsole(link)
                                                        ? "Open in the AWS console"
                                                        : "Read the guidance"}
                                                    <ExternalLink className="size-3" />
                                                </a>
                                            )}
                                        </li>
                                    );
                                })}
                            </ul>
                        </details>
                    )}
                    {cves.length > 0 && !advisories.length && (
                        <p className="text-text-secondary">
                            {cves.slice(0, 8).join(", ")}
                            {cves.length > 8
                                ? ` and ${cves.length - 8} more`
                                : ""}
                            {issue.fixedIn
                                ? ` · fixed in ${issue.fixedIn}`
                                : ""}
                        </p>
                    )}
                    <div className="space-y-1">
                        <p className="font-medium">
                            {issue.step ? "First step" : "How to fix"}
                        </p>
                        <p>
                            {issue.step ??
                                rowFix?.text ??
                                "AWS sent no recommendation for this one. Open it in the AWS console."}
                        </p>
                        {issue.step &&
                            rowFix?.text &&
                            rowFix.text !== issue.step && (
                                <details className="group/provider">
                                    <summary className="text-text-secondary cursor-pointer">
                                        {providerOwn(issue.origin)
                                            ? `${issue.origin}’s own recommendation`
                                            : "All the steps"}
                                    </summary>
                                    <p className="text-text-secondary pt-1">
                                        {rowFix.text}
                                    </p>
                                </details>
                            )}
                        {issue.resources.some((r) => r.code) && (
                            <p className="text-text-secondary">
                                Declared in Terraform: change it in the file
                                below and apply through your pipeline. A console
                                or CLI fix is undone by the next apply.
                            </p>
                        )}
                        {url && (
                            <a
                                href={url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-primary-light inline-flex items-center gap-1 font-medium hover:underline">
                                {awsConsole(url)
                                    ? "Open in the AWS console"
                                    : "Read the guidance"}
                                <ExternalLink className="size-3" />
                            </a>
                        )}
                    </div>
                    <Button
                        size="xs"
                        variant="cancel"
                        leftIcon={<Copy />}
                        onClick={() => {
                            ClipboardHelpers.copyTextToClipboard(
                                agentPrompt(issue),
                            );
                            setCopied("prompt");
                        }}>
                        {copied === "prompt"
                            ? "Copied"
                            : issue.actionTable
                              ? "Copy fix prompt"
                              : "Copy prompt for your agent"}
                    </Button>
                    {issue.actionTable ? (
                        <UnpinnedActionsTable table={issue.actionTable} />
                    ) : (
                        issue.key.startsWith(
                            "agent:workflow-unpinned-action",
                        ) && <UnpinnedActionsOld />
                    )}
                    {issue.summary && (
                        <p className="text-text-secondary">{issue.summary}</p>
                    )}
                    {issue.summary ? (
                        <details className="rounded-lg border px-3 py-2">
                            <summary className="cursor-pointer font-medium">
                                Show the {issue.resources.length}{" "}
                                {issue.resources.length === 1
                                    ? "place"
                                    : "places"}
                            </summary>
                            <div className="pt-2">
                                <div className="space-y-1">
                                    <p className="font-medium">
                                        Affected{" "}
                                        {issue.resources.length === 1
                                            ? "resource"
                                            : "resources"}
                                    </p>
                                    <ul className="space-y-1">
                                        {shown.map((r) => (
                                            <li
                                                key={r.id + r.title}
                                                className="flex items-center justify-between gap-2">
                                                <span className="min-w-0">
                                                    <code className="block truncate">
                                                        {r.id}
                                                    </code>
                                                    {r.note && (
                                                        <span className="text-text-secondary block truncate">
                                                            {r.note}
                                                        </span>
                                                    )}
                                                    {r.owner && (
                                                        <span className="text-text-secondary block truncate">
                                                            Owner: {r.owner}
                                                        </span>
                                                    )}
                                                    {r.code && (
                                                        <span className="text-text-secondary block truncate">
                                                            {r.code.repository}{" "}
                                                            · {r.code.file}:
                                                            {r.code.line} ·{" "}
                                                            {r.code.address}
                                                        </span>
                                                    )}
                                                </span>
                                                {onIgnore && r.key && (
                                                    <Button
                                                        size="xs"
                                                        variant="cancel"
                                                        onClick={() =>
                                                            open_([r.key!])
                                                        }>
                                                        Accept this place
                                                    </Button>
                                                )}
                                                {r.then && (
                                                    <Button
                                                        size="xs"
                                                        variant="cancel"
                                                        leftIcon={<Copy />}
                                                        onClick={() => {
                                                            ClipboardHelpers.copyTextToClipboard(
                                                                r.then!,
                                                            );
                                                            setCopied(
                                                                r.id + "#then",
                                                            );
                                                        }}>
                                                        {copied ===
                                                        r.id + "#then"
                                                            ? "Copied"
                                                            : "Copy lifecycle command"}
                                                    </Button>
                                                )}
                                                {r.command && (
                                                    <Button
                                                        size="xs"
                                                        variant="cancel"
                                                        leftIcon={<Copy />}
                                                        onClick={() => {
                                                            ClipboardHelpers.copyTextToClipboard(
                                                                r.command!,
                                                            );
                                                            setCopied(r.id);
                                                        }}>
                                                        {copied === r.id
                                                            ? "Copied"
                                                            : (issue.commandLabel ??
                                                              "Copy fix command")}
                                                    </Button>
                                                )}
                                            </li>
                                        ))}
                                    </ul>
                                    {issue.resources.length > SHOWN && !all && (
                                        <Button
                                            size="xs"
                                            variant="cancel"
                                            onClick={() => setAll(true)}>
                                            Show all {issue.resources.length}
                                        </Button>
                                    )}
                                </div>
                            </div>
                        </details>
                    ) : (
                        <div className="space-y-1">
                            <p className="font-medium">
                                Affected{" "}
                                {issue.resources.length === 1
                                    ? "resource"
                                    : "resources"}
                            </p>
                            <ul className="space-y-1">
                                {shown.map((r) => (
                                    <li
                                        key={r.id + r.title}
                                        className="flex items-center justify-between gap-2">
                                        <span className="min-w-0">
                                            <code className="block truncate">
                                                {r.id}
                                            </code>
                                            {r.note && (
                                                <span className="text-text-secondary block truncate">
                                                    {r.note}
                                                </span>
                                            )}
                                            {r.owner && (
                                                <span className="text-text-secondary block truncate">
                                                    Owner: {r.owner}
                                                </span>
                                            )}
                                            {r.code && (
                                                <span className="text-text-secondary block truncate">
                                                    {r.code.repository} ·{" "}
                                                    {r.code.file}:{r.code.line}{" "}
                                                    · {r.code.address}
                                                </span>
                                            )}
                                        </span>
                                        {onIgnore && r.key && (
                                            <Button
                                                size="xs"
                                                variant="cancel"
                                                onClick={() => open_([r.key!])}>
                                                Accept this place
                                            </Button>
                                        )}
                                        {r.then && (
                                            <Button
                                                size="xs"
                                                variant="cancel"
                                                leftIcon={<Copy />}
                                                onClick={() => {
                                                    ClipboardHelpers.copyTextToClipboard(
                                                        r.then!,
                                                    );
                                                    setCopied(r.id + "#then");
                                                }}>
                                                {copied === r.id + "#then"
                                                    ? "Copied"
                                                    : "Copy lifecycle command"}
                                            </Button>
                                        )}
                                        {r.command && (
                                            <Button
                                                size="xs"
                                                variant="cancel"
                                                leftIcon={<Copy />}
                                                onClick={() => {
                                                    ClipboardHelpers.copyTextToClipboard(
                                                        r.command!,
                                                    );
                                                    setCopied(r.id);
                                                }}>
                                                {copied === r.id
                                                    ? "Copied"
                                                    : (issue.commandLabel ??
                                                      "Copy fix command")}
                                            </Button>
                                        )}
                                    </li>
                                ))}
                            </ul>
                            {issue.resources.length > SHOWN && !all && (
                                <Button
                                    size="xs"
                                    variant="cancel"
                                    onClick={() => setAll(true)}>
                                    Show all {issue.resources.length}
                                </Button>
                            )}
                        </div>
                    )}
                    {!onIgnore ? null : target === null ? (
                        placeKeys.length === 0 ? (
                            <Button
                                size="xs"
                                variant="cancel"
                                onClick={() => open_([issue.key])}>
                                Don’t act on this
                            </Button>
                        ) : placeKeys.length < 2 ? null : placeKeys.length <=
                          MAX_GROUP ? (
                            <Button
                                size="xs"
                                variant="cancel"
                                onClick={() => open_(placeKeys)}>
                                Accept all {placeKeys.length} places
                            </Button>
                        ) : (
                            <p className="text-text-secondary">
                                {placeKeys.length} places: accept at most{" "}
                                {MAX_GROUP} at once. Accept them one by one, or
                                fix the rest.
                            </p>
                        )
                    ) : (
                        <form
                            className="space-y-2"
                            onSubmit={async (e) => {
                                e.preventDefault();
                                if (await save(target)) setTarget(null);
                            }}>
                            <div>
                                <p className="font-medium">
                                    {target.length > 1
                                        ? `Accept all ${target.length} places`
                                        : placeKeys.length
                                          ? "Accept this risk for this place only"
                                          : "Accept this risk"}
                                </p>
                                <p className="text-text-secondary">
                                    {placeKeys.length
                                        ? issue.advisories && issue.package
                                            ? `${target.length > 1 ? "These places are" : "This place is"} hidden for ${issue.package} until the review date, with every advisory of it, including any found there later. A new place still shows up.`
                                            : "Only this place is hidden until the review date. A new place with the same problem still shows up."
                                        : "Hidden until the review date."}
                                </p>
                            </div>
                            <div className="flex items-center gap-2">
                                <Input
                                    autoFocus
                                    aria-label="Why not act on it"
                                    placeholder="Why? E.g. public on purpose: serves the website"
                                    maxLength={300}
                                    value={reason}
                                    onChange={(e) => setReason(e.target.value)}
                                />
                                <select
                                    aria-label="Review again in"
                                    value={days}
                                    onChange={(e) => setDays(e.target.value)}
                                    className="border-card-lv3 bg-card-lv2 text-text-primary h-8 shrink-0 rounded-lg border px-2 text-xs">
                                    {["30", "90", "180", "365"].map((d) => (
                                        <option key={d} value={d}>
                                            Review in {d} days
                                        </option>
                                    ))}
                                </select>
                                <Button
                                    size="xs"
                                    variant="primary"
                                    type="submit"
                                    disabled={!reason.trim()}>
                                    Save
                                </Button>
                                <Button
                                    size="xs"
                                    variant="cancel"
                                    type="button"
                                    onClick={() => setTarget(null)}>
                                    Cancel
                                </Button>
                            </div>
                        </form>
                    )}
                </div>
            </details>
        </li>
    );
}

/**
 * Acceptances made before places were tracked. Each covered every place of
 * a rule, including ones nobody had seen, so it hides nothing now. One
 * action turns it into one acceptance per place of the latest scan, with
 * the same reason.
 */
export function NeedsReview({
    items,
    onAccept,
    onUndo,
}: {
    items: { mark: Mark; issue: Issue; keys: string[] }[];
    onAccept: (
        keys: string[],
        reason: string,
        until?: string,
    ) => Promise<boolean>;
    onUndo: (key: string, reason: string) => Promise<boolean>;
}) {
    if (!items.length) return null;
    return (
        <section
            aria-label="Needs review"
            className="space-y-2 rounded-lg border p-3 text-xs">
            <div>
                <h4 className="text-sm font-medium">
                    Needs review (accepted before places were tracked)
                </h4>
                <p className="text-text-secondary">
                    This acceptance covered every place of the rule, including
                    ones nobody had seen. It no longer hides anything.
                </p>
            </div>
            <ul className="divide-y">
                {items.map((item) => (
                    <NeedsReviewItem
                        key={item.mark.key}
                        {...item}
                        onAccept={onAccept}
                        onUndo={onUndo}
                    />
                ))}
            </ul>
        </section>
    );
}

function NeedsReviewItem({
    mark,
    issue,
    keys,
    onAccept,
    onUndo,
}: {
    mark: Mark;
    issue: Issue;
    keys: string[];
    onAccept: (
        keys: string[],
        reason: string,
        until?: string,
    ) => Promise<boolean>;
    onUndo: (key: string, reason: string) => Promise<boolean>;
}) {
    const [days, setDays] = useState("90");
    // Its own review date while it holds; past it, a new one is asked for.
    const stillValid = !!mark.until && !mark.expired;
    return (
        <li className="flex flex-wrap items-start justify-between gap-3 py-2">
            <span>
                <span className="font-medium">{issue.title}</span>
                <span className="text-text-secondary block">
                    {mark.reason}
                    {mark.by ? " · " + mark.by : ""} · {mark.at.slice(0, 10)}
                </span>
            </span>
            <span className="flex flex-wrap items-center gap-2">
                {keys.length > MAX_GROUP ? (
                    <span className="text-text-secondary">
                        {keys.length} places: accept them by group, at most{" "}
                        {MAX_GROUP} at once.
                    </span>
                ) : keys.length ? (
                    <>
                        {!stillValid && (
                            <select
                                aria-label="Review again in"
                                value={days}
                                onChange={(e) => setDays(e.target.value)}
                                className="border-card-lv3 bg-card-lv2 text-text-primary h-8 shrink-0 rounded-lg border px-2 text-xs">
                                {["30", "90", "180", "365"].map((d) => (
                                    <option key={d} value={d}>
                                        Review in {d} days
                                    </option>
                                ))}
                            </select>
                        )}
                        <Button
                            size="xs"
                            variant="primary"
                            onClick={async () => {
                                const until = stillValid
                                    ? mark.until!.slice(0, 10)
                                    : reviewDate(Number(days));
                                if (await onAccept(keys, mark.reason, until))
                                    await onUndo(
                                        mark.key,
                                        "Replaced by one acceptance per place.",
                                    );
                            }}>
                            Accept the {plural(keys.length, "place")} in the
                            latest scan with the same reason
                        </Button>
                    </>
                ) : null}
                <RevokeAccepted
                    label="Remove"
                    onRevoke={(reason) => onUndo(mark.key, reason)}
                />
            </span>
        </li>
    );
}
