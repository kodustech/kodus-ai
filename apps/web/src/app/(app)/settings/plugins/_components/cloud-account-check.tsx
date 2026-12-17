"use client";

import { useState, type CSSProperties } from "react";
import Link from "next/link";
import { Button } from "@components/ui/button";
import { Input } from "@components/ui/input";
import { agentPrompt } from "@services/security-scans/agent-prompt";
import {
    cloudRequest,
    type AccountCheck,
    type AccountReport,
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
import { useQuery } from "@tanstack/react-query";
import {
    ArrowRight,
    ChevronRight,
    CircleAlert,
    Copy,
    ExternalLink,
    RefreshCw,
} from "lucide-react";
import { severityColorVar } from "src/core/components/system/issue-severity-level-badge";
import { apiErrorMessage } from "src/core/utils/api-error";
import { ClipboardHelpers } from "src/core/utils/clipboard";

const moduleOf: Record<Kind, "posture" | "threats" | "cost"> = {
    threat: "threats",
    exposure: "posture",
    account: "threats",
    vulnerability: "threats",
    hygiene: "posture",
    cost: "cost",
};
const moduleNames = { posture: "Posture", threats: "Threats", cost: "Cost" };
const empty: Record<Kind, string> = {
    threat: "No signs of an attack.",
    exposure: "Nothing exposed to anyone.",
    account: "No failed security controls.",
    vulnerability: "No critical, high or medium CVEs.",
    hygiene: "Versioning, encryption and access logs are on.",
    cost: "No cost anomalies in the last 30 days.",
};
function ago(iso: string, now: number) {
    const minutes = Math.round((now - Date.parse(iso)) / 60_000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return minutes + " min ago";
    const hours = Math.round(minutes / 60);
    return hours < 24 ? hours + " h ago" : Math.round(hours / 24) + " d ago";
}
const money = (amount: number, unit: string) =>
    new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: unit || "USD",
    }).format(amount);
const plural = (n: number, one: string, many = one + "s") =>
    n + " " + (n === 1 ? one : many);
/** Provider links are kept only on AWS or NVD by the API; checked again here. */
const safe = (url?: string) => (url?.startsWith("https://") ? url : undefined);
export const anchor = (key: string) =>
    "issue-" + key.replace(/[^a-zA-Z0-9]+/g, "-").slice(0, 80);

/**
 * Reads the account with the modules the cloud has proven and says what to
 * act on first and how. `summary` (the connection sheet) counts and points to
 * the Deep scan tab, where the full list lives.
 */
export function AccountCheckPanel({
    teamId,
    connection,
    variant = "full",
}: {
    teamId: string;
    connection: Pick<Connection, "id" | "modules">;
    variant?: "full" | "summary";
}) {
    const [error, setError] = useState("");
    const [starting, setStarting] = useState(false);
    const [now] = useState(Date.now);
    const [open, setOpen] = useState<string[]>([]);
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
    const running = starting || check?.status === "running";
    const report = check && "report" in check ? check.report : undefined;
    const ignored = (check && "ignored" in check && check.ignored) || [];
    const modules = connection.modules ?? [];
    const all = report ? groupIssues(report.findings) : [];
    const skipped = new Set(ignored.map((i) => i.key));
    const issues = all.filter((i) => !skipped.has(i.key));
    const denied = report
        ? (Object.keys(report.modules) as (keyof typeof moduleNames)[]).filter(
              (m) => report.modules[m] === "denied",
          )
        : [];
    const hub = report?.threats?.source !== "none";
    async function start() {
        setStarting(true);
        setError("");
        try {
            await cloudRequest(teamId, {
                operation: "check",
                id: connection.id,
            });
            await query.refetch();
        } catch (err) {
            setError(
                apiErrorMessage(err) ?? "Could not start the account check.",
            );
        } finally {
            setStarting(false);
        }
    }
    async function ignore(key: string, reason?: string) {
        setError("");
        try {
            await cloudRequest(teamId, {
                operation: "ignore",
                id: connection.id,
                config: reason ? { key, reason } : { key, undo: true },
            });
            await query.refetch();
            return true;
        } catch (err) {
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
                        {report
                            ? [
                                  "Checked " + ago(report.checkedAt, now),
                                  report.posture &&
                                      report.posture.checked +
                                          " of " +
                                          plural(
                                              report.posture.buckets,
                                              "bucket",
                                          ),
                                  report.threats &&
                                      report.threats.source !== "none" &&
                                      "findings from " + report.threats.source,
                                  report.code &&
                                      plural(report.code.mapped, "finding") +
                                          " traced to Terraform",
                              ]
                                  .filter(Boolean)
                                  .join(" · ")
                            : "Reads the account with what this connection may read. Read-only, no AI model, no tokens."}
                    </p>
                </div>
                <Button
                    size="sm"
                    variant="helper"
                    loading={running}
                    disabled={running}
                    leftIcon={<RefreshCw />}
                    onClick={start}>
                    {running
                        ? "Checking…"
                        : report
                          ? "Check again"
                          : "Check now"}
                </Button>
            </div>
            {!report && modules.includes("cost") && (
                <p className="text-text-secondary text-xs leading-5">
                    Cost Explorer is read at most once a day per connection (AWS
                    charges US$0.01 per request, about US$0.02 a read).
                </p>
            )}
            {(error || check?.status === "failed") && (
                <p role="alert" className="text-danger text-xs">
                    {error || "The last check failed. Try again."}
                </p>
            )}
            {report?.signIn && (
                <Notice>
                    AWS refused Kodus’s sign-in ({report.signIn.error}), so
                    nothing was read. Use Test connection. If the Kodus address
                    changed after the stack was created, the stack no longer
                    trusts it: disconnect and connect again with a new stack.
                </Notice>
            )}
            {denied.length > 0 && (
                <Notice>
                    AWS refused the{" "}
                    {denied.map((m) => moduleNames[m]).join(", ")} read. Test
                    the connection; the stack may be missing that module’s
                    grant.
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
            {report?.posture?.truncated && (
                <p className="text-text-secondary text-xs">
                    The account has {report.posture.buckets} buckets; this check
                    covers the first {report.posture.checked}.
                </p>
            )}
            {report && !report.signIn && variant === "summary" && (
                <Summary issues={issues} />
            )}
            {report && !report.signIn && variant === "full" && (
                <>
                    <FixFirst issues={fixFirst(issues)} onShow={show} />
                    {kinds
                        .filter((k) => report.modules[moduleOf[k]] === "read")
                        .filter((k) => hub || moduleOf[k] !== "threats")
                        .map((k) => (
                            <KindSection
                                key={k}
                                kind={k}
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
                                onIgnore={ignore}>
                                {k === "cost" && report.cost && (
                                    <CostSummary cost={report.cost} />
                                )}
                            </KindSection>
                        ))}
                    {ignored.length > 0 && (
                        <details className="group/ignored rounded-lg border">
                            <summary className="text-text-secondary flex cursor-pointer items-center gap-2 px-3 py-2 text-xs">
                                <ChevronRight className="size-3.5 transition-transform group-open/ignored:rotate-90" />
                                Not acted on ({ignored.length})
                            </summary>
                            <ul className="divide-y border-t text-xs">
                                {ignored.map((i) => (
                                    <li
                                        key={i.key}
                                        className="flex items-start justify-between gap-3 px-3 py-2">
                                        <span>
                                            <span className="font-medium">
                                                {all.find(
                                                    (x) => x.key === i.key,
                                                )?.title ??
                                                    i.key.replace(/^\w+:/, "")}
                                            </span>
                                            <span className="text-text-secondary block">
                                                {i.reason}
                                                {i.by ? " · " + i.by : ""}
                                            </span>
                                        </span>
                                        <Button
                                            size="xs"
                                            variant="cancel"
                                            onClick={() => ignore(i.key)}>
                                            Undo
                                        </Button>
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

/** The connection sheet: counts, and the way to the list. */
function Summary({ issues }: { issues: Issue[] }) {
    const counts = kinds
        .map((k) => [k, issues.filter((i) => i.kind === k).length] as const)
        .filter(([, n]) => n > 0);
    return (
        <div className="space-y-3 rounded-lg border p-3">
            {counts.length ? (
                <ul className="space-y-1 text-xs">
                    {counts.map(([k, n]) => (
                        <li key={k} className="flex justify-between gap-3">
                            <span>{kindCopy[k].title}</span>
                            <span className="tabular-nums">
                                {plural(n, "issue")}
                            </span>
                        </li>
                    ))}
                </ul>
            ) : (
                <p className="text-text-secondary text-xs">
                    Nothing to act on.
                </p>
            )}
            <Link
                href="/deep-scan?view=cloud"
                className="text-primary-light inline-flex items-center gap-1 text-xs font-medium hover:underline">
                See what to fix first in Deep scan
                <ArrowRight className="size-3.5" />
            </Link>
        </div>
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
                                    {plural(issue.resources.length, "resource")}
                                </span>
                            </p>
                            {issue.fix?.text && (
                                <p className="text-text-secondary line-clamp-2 text-xs leading-5">
                                    {issue.fix.text}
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
    children,
}: {
    kind: Kind;
    issues: Issue[];
    open: string[];
    onToggle: (key: string, open: boolean) => void;
    onIgnore: (key: string, reason?: string) => Promise<boolean>;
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
                        />
                    ))}
                </ul>
            ) : (
                <p className="text-text-secondary rounded-lg border px-3 py-2 text-xs">
                    {empty[kind]}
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
}: {
    issue: Issue;
    open: boolean;
    onToggle: (open: boolean) => void;
    /** Absent where nothing is recorded to ignore by, as for base images. */
    onIgnore?: (key: string, reason?: string) => Promise<boolean>;
}) {
    const [reason, setReason] = useState<string | null>(null);
    const [copied, setCopied] = useState("");
    const [all, setAll] = useState(false);
    const cves = issue.kind === "vulnerability" ? cvesOf(issue) : [];
    const url = safe(issue.fix?.url);
    const shown = all ? issue.resources : issue.resources.slice(0, SHOWN);
    return (
        <li id={anchor(issue.key)} className="scroll-mt-4">
            <details
                open={open}
                onToggle={(e) => onToggle(e.currentTarget.open)}
                className="group/issue">
                <summary className="flex cursor-pointer items-center gap-2 px-3 py-2">
                    <ChevronRight className="text-text-secondary size-3.5 shrink-0 transition-transform group-open/issue:rotate-90" />
                    <Dot severity={issue.severity} />
                    <span className="min-w-0 flex-1 truncate font-medium">
                        {issue.title}
                    </span>
                    <span className="text-text-secondary shrink-0 text-xs">
                        {[
                            issue.impact !== undefined &&
                                "about " + money(issue.impact, "USD"),
                            cves.length > 0 && plural(cves.length, "CVE"),
                            plural(issue.resources.length, "resource"),
                        ]
                            .filter(Boolean)
                            .join(" · ")}
                    </span>
                </summary>
                <div className="space-y-3 px-3 pt-1 pb-3 pl-9 text-xs leading-5">
                    {issue.detail && issue.kind !== "account" && (
                        <p className="text-text-secondary">{issue.detail}</p>
                    )}
                    {cves.length > 0 && (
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
                        <p className="font-medium">How to fix</p>
                        <p>
                            {issue.fix?.text ??
                                "AWS sent no recommendation for this one. Open it in the AWS console."}
                        </p>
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
                                {url.includes("console.aws.amazon.com")
                                    ? "Open in the AWS console"
                                    : "Read the guidance"}
                                <ExternalLink className="size-3" />
                            </a>
                        )}
                    </div>
                    {issue.kind !== "cost" && issue.kind !== "account" && (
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
                                : "Copy prompt for your agent"}
                        </Button>
                    )}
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
                                        {r.code && (
                                            <span className="text-text-secondary block truncate">
                                                {r.code.repository} ·{" "}
                                                {r.code.file}:{r.code.line} ·{" "}
                                                {r.code.address}
                                            </span>
                                        )}
                                    </span>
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
                    {!onIgnore ? null : reason === null ? (
                        <Button
                            size="xs"
                            variant="cancel"
                            onClick={() => setReason("")}>
                            Don’t act on this
                        </Button>
                    ) : (
                        <form
                            className="flex items-center gap-2"
                            onSubmit={async (e) => {
                                e.preventDefault();
                                if (await onIgnore(issue.key, reason.trim()))
                                    setReason(null);
                            }}>
                            <Input
                                autoFocus
                                aria-label="Why not act on it"
                                placeholder="Why? E.g. public on purpose: serves the website"
                                maxLength={300}
                                value={reason}
                                onChange={(e) => setReason(e.target.value)}
                            />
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
                                onClick={() => setReason(null)}>
                                Cancel
                            </Button>
                        </form>
                    )}
                </div>
            </details>
        </li>
    );
}

function CostSummary({ cost }: { cost: NonNullable<AccountReport["cost"]> }) {
    return (
        <div className="space-y-2 rounded-lg border p-3 text-xs">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p>
                    <span className="text-base font-semibold tabular-nums">
                        {money(cost.total, cost.unit)}
                    </span>{" "}
                    <span className="text-text-secondary">
                        spent from {cost.start} to {cost.end}
                    </span>
                </p>
                {!!cost.credits && (
                    <p className="text-text-secondary">
                        Credits and refunds {money(cost.credits, cost.unit)} ·
                        billed{" "}
                        {money(
                            cost.billed ?? cost.total + cost.credits,
                            cost.unit,
                        )}
                    </p>
                )}
            </div>
            <ul className="text-text-secondary space-y-0.5">
                {cost.services.slice(0, 5).map((s) => (
                    <li key={s.name} className="flex justify-between gap-3">
                        <span className="truncate">{s.name}</span>
                        <span className="tabular-nums">
                            {money(s.amount, cost.unit)}
                        </span>
                    </li>
                ))}
            </ul>
        </div>
    );
}
