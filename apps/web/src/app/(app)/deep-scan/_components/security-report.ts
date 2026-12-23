import { isCloudTarget } from "@libs/security-scan/domain/cloud-target";
import {
    DEFERRED_CATEGORY_TEXT,
    type DismissalCategory,
} from "@libs/security-scan/domain/outcome-summary";
import type { IssueListItem } from "@services/issues/types";
import { confidenceOf } from "@services/security-scans/confidence";
import {
    cloudAreaState,
    codeCoverageText,
} from "@services/security-scans/read-gaps";
import type { Analysis, SecurityScan } from "@services/security-scans/types";

import { AREA_LABEL } from "./issue-list";
import { ENDED, gapsFor, includesArea, statusFor } from "./security-overview";
import type { SecurityRow } from "./security-rows";

/**
 * The report a team hands to a customer or an auditor. It leaves the company,
 * so it holds counts and what was read, never a title, a file, a package, an
 * account or anything else that says where an open problem is.
 */
export type SecurityReport = {
    repository: string;
    /** YYYY-MM-DD. */
    date: string;
    summary: string;
    checked: { area: string; status: string; detail: string; date?: string }[];
    open: { severity: string; confirmed: number; unconfirmed: number }[];
    openByArea: { area: string; count: number }[];
    handled: { label: string; count: number }[];
    limits: string[];
};

const SEVERITIES = ["critical", "high", "medium", "low"] as const;
const AREAS: [Analysis, string][] = [
    ["code", "Code"],
    ["supply", "Dependencies"],
    ["infrastructure", "Infrastructure"],
    ["cloud", "Cloud"],
];

const plural = (n: number, one: string, many = `${one}s`) =>
    `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const day = (iso?: string) => (iso ? iso.slice(0, 10) : undefined);
const sentence = (text: string) =>
    text
        ? `${text[0].toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? "" : "."}`
        : "";

type Sources = NonNullable<SecurityScan["applicationReport"]>["sources"];

/** Packages and actions the lookup leaves out: private, or with no version. */
function notLookedUp(sources: Sources | undefined) {
    const sum = (pick: (s: Sources[number]) => number | undefined) =>
        (sources ?? []).reduce((n, s) => n + (pick(s) ?? 0), 0);
    const packages = sum((s) => s.uncheckedDeps);
    const actions = sum((s) => s.uncheckedActions);
    const left = [
        packages && plural(packages, "package"),
        actions && plural(actions, "GitHub Action"),
    ].filter(Boolean);
    return left.length
        ? `${left.join(" and ")} could not be checked for known vulnerabilities: private, or with no exact version`
        : undefined;
}

function checkedAreas(
    scans: SecurityScan[],
    accounts?: Parameters<typeof cloudAreaState>[0],
    supply?: Sources,
) {
    const ended = scans.filter((s) => ENDED.includes(s.status));
    // The team's accounts have no code or packages to miss.
    const accountsOnly =
        scans.length > 0 && scans.every((s) => isCloudTarget(s.repository));
    return AREAS.flatMap(([area, label]) => {
        const scan = ended.find((s) => includesArea(s, area));
        if (!scan) {
            // The accounts are the team's: a repository does not miss them.
            if (area === "cloud" || accountsOnly) return [];
            return [
                {
                    area: label,
                    status: "Not checked",
                    detail: "No finished scan read this area.",
                },
            ];
        }
        const state = area === "cloud" ? cloudAreaState(accounts) : undefined;
        // What the team should do next is not for this reader.
        const gaps =
            state === "Not checked"
                ? ["no cloud account could be read"]
                : gapsFor(scan, area).map((gap) =>
                      gap.startsWith("packages were not checked")
                          ? "packages were not checked for known vulnerabilities"
                          : gap,
                  );
        // A lookup that never ran already says none was checked.
        const left =
            area === "supply" && statusFor(scan, area) !== "Not checked"
                ? notLookedUp(supply)
                : undefined;
        if (left) gaps.push(left);
        // An account read in part is a gap, on a scan stored before it was one.
        if (state === "Partly checked" && !gaps.length)
            gaps.push("a cloud account was not fully read");
        const own = state?.split(":")[0] ?? statusFor(scan, area);
        const told = left && own === "Checked" ? "Partly checked" : own;
        // Why a scan ended early is the team's business, not the reader's.
        const status = told.startsWith("Stopped") ? "Partly checked" : told;
        const code =
            area === "code"
                ? codeCoverageText(scan.status, scan.coverage).replace(
                      "at the spending limit",
                      "before the end",
                  )
                : "";
        const detail =
            code ||
            sentence(gaps.join("; ")) ||
            (status === "Checked"
                ? "Everything this scan planned to read was read."
                : "The scan ended early, so Kodus cannot confirm all of it was read.");
        return [
            {
                area: label,
                status,
                detail,
                date: day(scan.startedAt ?? scan.createdAt),
            },
        ];
    });
}

/**
 * Whatever the Issues list is not highly sure of: it depends on the setup, or
 * was matched by a pattern. A published advisory is a fact about the package.
 */
const unconfirmed = ({ item }: SecurityRow) =>
    item.area !== "dependency" && confidenceOf(item).level !== "high";

export function securityReport(input: {
    repository: string;
    scans: SecurityScan[];
    rows: SecurityRow[];
    findings: IssueListItem[];
    accounts?: Parameters<typeof cloudAreaState>[0];
    /** What the last Dependencies scan listed. */
    supply?: Sources;
    /** Part of a report could not be loaded, or its list was cut. */
    incomplete?: boolean;
    /** The last scan could not read an account: since when its issues are. */
    earlierCloud?: string;
    now?: Date;
}): SecurityReport {
    // An account that was not read is a gap in coverage, not an issue.
    const open = input.rows.filter(
        (r) => r.status === "open" && !r.item.key.startsWith("cloud-unread:"),
    );
    const bySeverity = SEVERITIES.map((severity) => {
        const of = open.filter((r) => r.item.severity === severity);
        const left = of.filter(unconfirmed).length;
        return {
            severity: sentence(severity).slice(0, -1),
            confirmed: of.length - left,
            unconfirmed: left,
        };
    });
    const checked = checkedAreas(input.scans, input.accounts, input.supply);
    const partial = checked.some((c) => c.status !== "Checked");

    const own = input.findings.filter((f) => !f.duplicateOf);
    const resolved = own.filter((f) => f.status === "resolved");
    const fixed = resolved.filter((f) => f.verifiedFixes?.length).length;
    const decided = new Map<DismissalCategory, number>();
    const decide = (category: DismissalCategory) =>
        decided.set(category, (decided.get(category) ?? 0) + 1);
    for (const f of own)
        if (f.status === "dismissed" && f.dismissal)
            decide(f.dismissal.category);
    for (const r of input.rows) if (r.accepted?.length) decide("accepted-risk");

    const counts = bySeverity
        .map((s) => [s.severity, s.confirmed + s.unconfirmed] as const)
        .filter(([, n]) => n > 0)
        .map(([severity, n]) => `${n} ${severity.toLowerCase()}`);
    return {
        repository: input.repository,
        date: (input.now ?? new Date()).toISOString().slice(0, 10),
        summary: [
            open.length
                ? `${plural(open.length, "open issue")}: ${counts.join(", ")}.`
                : "No open issues in what was read.",
            partial && "Not everything was read: see What was checked.",
            input.incomplete &&
                "Part of the results could not be listed, so there may be more.",
        ]
            .filter(Boolean)
            .join(" "),
        checked,
        open: bySeverity,
        openByArea: Object.entries(AREA_LABEL)
            .map(([area, label]) => ({
                area: label,
                count: open.filter((r) => r.item.area === area).length,
            }))
            .filter((a) => a.count > 0),
        handled: [
            {
                label: "Fixed by a merged pull request, and Kodus checked the fix",
                count: fixed,
            },
            {
                label: "Marked as resolved, with no checked fix on record",
                count: resolved.length - fixed,
            },
            ...[...decided].map(([category, count]) => ({
                label: DEFERRED_CATEGORY_TEXT[category] ?? category,
                count,
            })),
        ].filter((h) => h.count > 0),
        limits: [
            "It covers only what the scans read, on the dates shown. No open issue does not mean there is no vulnerability.",
            ...(input.earlierCloud
                ? [
                      `The last scan could not read every cloud account. The cloud issues counted for those come from an earlier scan, of ${input.earlierCloud.slice(0, 10)}.`,
                  ]
                : []),
            "Kodus reads code and settings. It does not attack the running system, so this is not a penetration test or a certification.",
            "Where each open issue is was left out on purpose: this page can be shared.",
        ],
    };
}

const escape = (text: string) =>
    text.replace(
        /[&<>"']/g,
        (c) =>
            ({
                "&": "&amp;",
                "<": "&lt;",
                ">": "&gt;",
                '"': "&quot;",
                "'": "&#39;",
            })[c]!,
    );

const table = (head: string[], rows: (string | number)[][]) =>
    `<table><thead><tr>${head.map((h) => `<th scope="col">${escape(h)}</th>`).join("")}</tr></thead><tbody>${rows
        .map(
            (r) =>
                `<tr>${r.map((c) => `<td>${escape(String(c))}</td>`).join("")}</tr>`,
        )
        .join("")}</tbody></table>`;

/** The report as one file: no script, nothing loaded from anywhere. */
export function reportHtml(report: SecurityReport): string {
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Security report: ${escape(report.repository)}</title>
<style>
body{font:15px/1.6 system-ui,sans-serif;color:#1a1a1a;background:#fff;max-width:760px;margin:40px auto;padding:0 24px}
h1{font-size:24px;margin:0}h2{font-size:17px;margin:32px 0 8px;break-after:avoid}
p{margin:6px 0}table{width:100%;border-collapse:collapse}tr{break-inside:avoid}
th,td{text-align:left;vertical-align:top;padding:8px 12px 8px 0;border-bottom:1px solid #ddd;overflow-wrap:anywhere}
th{font-weight:600}.muted{color:#555}
</style></head><body>
<h1>Security report</h1>
<p class="muted">${escape(report.repository)} · ${escape(report.date)} · Made with Kodus</p>
<p>${escape(report.summary)}</p>
<h2>What was checked</h2>
${table(
    ["Area", "Status", "Detail", "Scan date"],
    report.checked.map((c) => [c.area, c.status, c.detail, c.date ?? "None"]),
)}
<h2>Open issues</h2>
${table(
    ["Severity", "Confirmed", "Not confirmed yet"],
    report.open.map((s) => [s.severity, s.confirmed, s.unconfirmed]),
)}
${report.openByArea.length ? `<p class="muted">By area: ${escape(report.openByArea.map((a) => `${a.area} ${a.count}`).join(", "))}.</p>` : ""}
${
    report.handled.length
        ? `<h2>Fixed and decided</h2>
${table(
    ["What happened", "Issues"],
    report.handled.map((h) => [h.label, h.count]),
)}`
        : ""
}
<h2>What this report does not say</h2>
<ul>${report.limits.map((l) => `<li>${escape(l)}</li>`).join("")}</ul>
</body></html>
`;
}
