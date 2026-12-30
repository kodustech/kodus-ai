"use client";

import { useMemo, useState } from "react";
import { Button } from "@components/ui/button";
import { checkTitle } from "@libs/security-scan/domain/fix-queue";
import { repositoryChecks } from "@libs/security-scan/domain/repository-checks";
import { useAcceptedRisks } from "@services/security-scans/accepted-risks";
import { acceptedView } from "@services/security-scans/accepted-view";
import {
    AGENT_KIND_LABEL,
    agentDetails,
} from "@services/security-scans/agent-inventory";
import type { Issue } from "@services/security-scans/cloud-issues";
import {
    cloudRequestedOf,
    liveCheckOf,
} from "@services/security-scans/container-issues";
import { isBuildContextIssue } from "@services/security-scans/image-issues";
import type { SecurityScan } from "@services/security-scans/types";
import { ChevronRight } from "lucide-react";
import {
    IssuesList,
    NeedsReview,
} from "src/app/(app)/settings/plugins/_components/cloud-account-check";

import { AgentChanges } from "./agent-changes";
import { CheckedRows } from "./checked-rows";
import { DecisionHistory, RevokeAccepted } from "./decision-history";
import { infrastructureLines, unreadFiles } from "./infrastructure-lines";
import { ITEM_MISSING_TEXT, itemMissing, reportItemKeys } from "./item-link";
import { sourceKey } from "./sbom";

type Report = NonNullable<SecurityScan["applicationReport"]>;

const plural = (n: number, one: string, many = one + "s") =>
    `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

const GROUPS = [
    ["credentials", "Credentials"],
    ["agents", "AI agents and CI"],
    ["containers", "Containers"],
    ["terraform", "Terraform"],
    ["protections", "Sign-in, database and chats"],
] as const;
type Group = (typeof GROUPS)[number][0];
const GROUP_OF: Record<string, Group> = {
    secret: "credentials",
    sensitive: "credentials",
    agent: "agents",
    container: "containers",
    image: "containers",
    terraform: "terraform",
    safeguard: "protections",
};
const groupOf = (issue: Issue) => GROUP_OF[issue.key.split(":")[0]];

/**
 * The infrastructure of one report, each thing said once: what was checked,
 * one list of what to fix, and what the repository declares.
 */
export function InfrastructureDetails({
    scan,
    report,
    focus,
}: {
    scan: SecurityScan;
    report: Report;
    /** The key of the check a link opened. */
    focus?: string;
}) {
    const { marks, decide, decideMany, revoke, history, historyKey } =
        useAcceptedRisks(scan.teamId, scan.repository?.id);
    const { sources } = report;
    const found = useMemo(
        () =>
            repositoryChecks(
                sources as never,
                liveCheckOf(report.accounts, cloudRequestedOf(scan.analyses)),
            ).map((i) => ({ ...i, title: checkTitle(i) }) as Issue),
        [sources, report.accounts, scan.analyses],
    );
    // A place is hidden only by a mark of its own. Past its review date it is
    // back in the list until decided again.
    const view = acceptedView(found, marks);
    const { issues, accepted, due } = view;
    const lines = infrastructureLines(scan, report);
    // Development and test files, and names the build passes in, are listed
    // apart and never among what to fix first.
    const dev = issues.filter((i) => i.group === "dev");
    const context = issues.filter(
        (i) => i.group !== "dev" && isBuildContextIssue(i),
    );
    const main = issues.filter(
        (i) => i.group !== "dev" && !isBuildContextIssue(i),
    );
    return (
        <div className="space-y-5">
            {focus && itemMissing(focus, reportItemKeys(report)) && (
                <p role="status" className="text-text-secondary text-xs">
                    {ITEM_MISSING_TEXT}
                </p>
            )}
            <CheckedRows lines={lines} />
            {!issues.length && !accepted.length && (
                <p className="text-text-secondary text-xs">
                    {lines.every(([, l]) => l.status === "Checked")
                        ? "No issues found."
                        : "No issues found in what was read."}
                </p>
            )}
            <IssuesList
                issues={main}
                groups={GROUPS}
                groupOf={groupOf}
                folds={[
                    {
                        label: "Development and test files",
                        issues: dev,
                    },
                    {
                        label: "Names passed in by the build, nothing to pin",
                        issues: context,
                    },
                ]}
                focus={focus}
                onIgnore={decide}
                onIgnoreMany={decideMany}
            />
            {due.length > 0 && (
                <p className="text-text-secondary text-xs">
                    {due.length === 1
                        ? "1 accepted place passed its review date and is"
                        : `${due.length} accepted places passed their review date and are`}{" "}
                    back in the list: decide again.
                </p>
            )}
            {decideMany && revoke && (
                <NeedsReview
                    items={view.needsReview}
                    onAccept={decideMany}
                    onUndo={revoke}
                />
            )}
            {accepted.length > 0 && (
                <details className="group/accepted border-card-lv3/60 rounded-xl border">
                    <summary className="text-text-secondary flex cursor-pointer items-center gap-2 px-3 py-2 text-xs">
                        <ChevronRight className="size-3.5 transition-transform group-open/accepted:rotate-90" />
                        {accepted.length === 1
                            ? "1 place accepted until its review date"
                            : `${accepted.length} places accepted until their review date`}
                    </summary>
                    <ul className="divide-card-lv3/60 border-card-lv3/60 divide-y border-t text-xs">
                        {accepted.map(({ mark: m, label }) => (
                            <li
                                key={m.key}
                                className="flex items-start justify-between gap-3 px-3 py-2">
                                <span className="space-y-1">
                                    <span className="font-medium">{label}</span>
                                    <span className="text-text-secondary block">
                                        {m.by
                                            ? "accepted by " + m.by
                                            : "accepted"}
                                        {m.until
                                            ? " until " + m.until.slice(0, 10)
                                            : ""}
                                        {": " + m.reason}
                                    </span>
                                    {history && historyKey && (
                                        <DecisionHistory
                                            queryKey={[...historyKey, m.key]}
                                            load={() => history(m.key)}
                                        />
                                    )}
                                </span>
                                {revoke && (
                                    <RevokeAccepted
                                        onRevoke={(reason) =>
                                            revoke(m.key, reason)
                                        }
                                    />
                                )}
                            </li>
                        ))}
                    </ul>
                </details>
            )}
            <Inventory report={report} />
        </div>
    );
}

/** What the repository declares, whether or not something is wrong with it. */
function Inventory({ report }: { report: Report }) {
    const { sources } = report;
    const several = sources.length > 1;
    const from = (s: Report["sources"][number], path: string) =>
        several ? `${s.repository.fullName} · ${path}` : path;
    const resources = sources.flatMap((s) =>
        s.resources.map((r) => ({ ...r, path: from(s, r.path) })),
    );
    const versioned = resources.some((r) => r.versioning);
    const agents = sources.flatMap((s) =>
        (s.agents ?? []).map((a) => ({ ...a, path: from(s, a.path) })),
    );
    const more = sources.some((s) => s.agentsMore);
    return (
        <>
            {sources.map((s) => (
                <AgentChanges
                    key={sourceKey(s.repository)}
                    source={s}
                    baseline={report.since}
                />
            ))}
            {resources.length > 0 && (
                <InventoryTable
                    title={plural(resources.length, "infrastructure resource")}
                    headers={[
                        "Name",
                        "Type",
                        "File",
                        ...(versioned ? ["Versioning"] : []),
                    ]}
                    rows={resources.map((r) => [
                        r.name,
                        r.kind,
                        r.path,
                        ...(versioned ? [r.versioning || "—"] : []),
                    ])}
                />
            )}
            {(agents.length > 0 || more) && (
                <InventoryTable
                    title={
                        agents.length +
                        (more ? "+" : "") +
                        " AI agents, skills and MCP servers"
                    }
                    headers={["Name", "Type", "File", "Declares"]}
                    rows={agents.map((a) => [
                        a.name ?? "—",
                        AGENT_KIND_LABEL[a.kind],
                        a.path,
                        agentDetails(a),
                    ])}
                />
            )}
            {sources.flatMap((s) =>
                unreadFiles(s).map(([summary, paths]) => (
                    <details
                        key={sourceKey(s.repository) + summary}
                        className="text-text-secondary text-xs">
                        <summary className="cursor-pointer">
                            {several ? `${s.repository.fullName}: ` : ""}
                            {summary}
                        </summary>
                        <p className="mt-1 break-all">{paths}</p>
                    </details>
                )),
            )}
        </>
    );
}

/** Rows shown before more are asked for. */
const STEP = 10;

function InventoryTable({
    title,
    headers,
    rows,
}: {
    title: string;
    headers: string[];
    rows: string[][];
}) {
    const [limit, setLimit] = useState(STEP);
    return (
        <section aria-label={title} className="space-y-2">
            <h4 className="font-semibold">{title}</h4>
            {rows.length > 0 && (
                <div className="border-card-lv3/60 overflow-x-auto rounded-xl border">
                    <table className="w-full min-w-[34rem] text-left text-xs">
                        <thead className="bg-card-lv2 text-text-secondary">
                            <tr>
                                {headers.map((h) => (
                                    <th
                                        key={h}
                                        scope="col"
                                        className="px-3 py-2 font-medium">
                                        {h}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody className="divide-card-lv3/60 text-text-secondary divide-y">
                            {rows.slice(0, limit).map((row, index) => (
                                <tr key={index}>
                                    {row.map((value, i) => (
                                        <td
                                            key={i}
                                            className="first:text-text-primary px-3 py-2.5 wrap-anywhere first:font-medium nth-2:whitespace-nowrap">
                                            {value}
                                        </td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
            {rows.length > limit && (
                <Button
                    size="xs"
                    variant="cancel"
                    onClick={() => setLimit((n) => n + STEP * 5)}>
                    Show more ({(rows.length - limit).toLocaleString("en-US")}{" "}
                    left)
                </Button>
            )}
        </section>
    );
}
