import {
    cloudGroupCopy,
    cloudGroupKey,
    cloudOrder,
    compareCloudGroups,
    countIsFloor,
    vulnerabilityPackage,
    type CloudCoverage,
} from "@libs/security-scan/domain/cloud-groups";
import {
    bucketVersioningCommands,
    placeKey,
    type UnpinnedActionTable,
} from "@libs/security-scan/domain/repository-checks";

import type { AccountFinding } from "./cloud";

/** What acting on an issue means, in the order a team should act. */
export const kinds = [
    "threat",
    "exposure",
    "account",
    "vulnerability",
    "hygiene",
] as const;
export type Kind = (typeof kinds)[number];

export const kindCopy: Record<Kind, { title: string; why: string }> = {
    threat: {
        title: "Possible attacks",
        why: "Activity that looks like an attack. Check these today.",
    },
    exposure: {
        title: "Exposed to anyone",
        why: "Kodus confirmed anyone on the internet can read these. Fix them first.",
    },
    account: {
        title: "Account security controls",
        why: "AWS security controls this account fails.",
    },
    vulnerability: {
        title: "Vulnerable packages",
        why: "Known CVEs in images, functions and hosts. Upgrade the package, rebuild and redeploy.",
    },
    hygiene: {
        title: "Recovery and audit",
        why: "Settings that matter after an incident: versioning, encryption, access logs.",
    },
};

const rank = { critical: 0, high: 1, medium: 2, low: 3 } as const;
export type Severity = keyof typeof rank;

export type Issue = {
    /** Stable across checks: what the team ignores by. */
    key: string;
    kind: Kind;
    title: string;
    severity: Severity;
    source: string;
    /** Who wrote the finding: our own text (IAM, S3) or a provider's. */
    origin?: AccountFinding["source"];
    detail?: string;
    fix?: AccountFinding["fix"];
    /** What the copy button says when the command is a step, not the fix. */
    commandLabel?: string;
    /** Public weakness IDs (CWE, OWASP LLM Top 10) of a repository check. */
    standards?: string[];
    package?: string;
    fixedIn?: string;
    /** 'dev': development and test files, listed apart and never in Fix first. */
    group?: "dev" | "context";
    /** One line that stands for the places, which the screen folds. */
    summary?: string;
    /** Unpinned actions: one row per action (repository-checks.ts). */
    actionTable?: UnpinnedActionTable;
    /** Table lines and a closing sentence for the copied prompt. */
    promptLines?: string[];
    promptHint?: string;
    /** Cloud: why the group sits where it does in the order, in plain words. */
    reason?: string;
    /** Cloud: the order tier (see cloudOrder in cloud-groups.ts). */
    tier?: number;
    /** Cloud: what the check means, in one plain sentence. */
    meaning?: string;
    /** Cloud: the first thing to do, through the advice guard. */
    step?: string;
    /** Cloud: the read was cut, so the resource count is a floor. */
    floor?: boolean;
    /**
     * Cloud vulnerability of one package: each advisory (CVE-…, GHSA-…) the
     * row covers, worst first, with Security Hub's own text for it.
     */
    advisories?: Advisory[];
    /** Each affected resource, with its own fix command when there is one. */
    resources: {
        id: string;
        command?: string;
        /** A second command to run after `command`. */
        then?: string;
        title: string;
        /** What was found there, in our words (agent checks). */
        note?: string;
        code?: AccountFinding["code"];
        /** This place's own mark key; the issue key is the group. */
        key?: string;
        /** First CODEOWNERS owner of a repository place. */
        owner?: string;
    }[];
};

/** One advisory of a package row, as Security Hub reported it. */
export type Advisory = {
    id: string;
    /** The worst severity Security Hub gave it on any resource. */
    severity: Severity;
    /** The fixed version, only when every finding of it names the same one. */
    fixedIn?: string;
    /** Every fixed version its findings name (they differ per image or distro). */
    fixedVersions: string[];
    /** Some finding of it names no fixed version. */
    unfixed?: boolean;
    /** Security Hub's remediation text and link for this advisory. */
    fix?: { text?: string; url?: string };
    /** How many of the row's resources carry it. */
    resources: number;
};

/** Cost findings of reports stored before the cost module was removed. */
function retired(f: AccountFinding) {
    return (
        (f.module as string) === "cost" ||
        (f.kind as string | undefined) === "cost"
    );
}

/** A finding from a check before kinds were recorded. */
function kindOf(f: AccountFinding): Kind {
    // Older checks set exposure from a Security Hub title match: that is a
    // control the account fails, not proof anyone can reach it.
    if (f.kind === "exposure" && f.source === "Security Hub") return "account";
    if (f.kind) return f.kind;
    if (f.source === "GuardDuty") return "threat";
    if (f.title === "Bucket is public") return "exposure";
    if (f.module === "posture") return "hygiene";
    return /^CVE-/.test(f.title) ? "vulnerability" : "account";
}

const versioning = (title: string) =>
    title === "Versioning is off" || title === "Versioning is suspended";

/**
 * One issue per check, not per finding: the same control on 70 secrets, or
 * every CVE of one package on 77 images, is one row with its resources
 * inside: one package upgrade usually fixes all of its advisories. The
 * order is what to act on first (cloud-groups.ts). `coverage` says which
 * counts are a floor: a capped Security Hub read, or buckets left out.
 */
export function groupIssues(
    findings: AccountFinding[],
    coverage: CloudCoverage = {},
): Issue[] {
    const byKey = new Map<string, Issue>();
    for (const f of findings) {
        if (retired(f)) continue;
        const kind = kindOf(f);
        // Older checks kept no package: the title reads "CVE-… - zlib".
        const pkg =
            kind === "vulnerability" ? vulnerabilityPackage(f) : undefined;
        // The marks a team made per place are keyed by package, or by title.
        const markGroup = kind + ":" + (pkg ?? f.title);
        const group = cloudGroupKey(kind, f);
        const key = group.key;
        let issue = byKey.get(key);
        if (!issue) {
            issue = {
                key,
                kind,
                title: group.advisory ? group.package! : f.title,
                severity: f.severity,
                source: f.detail || f.source,
                origin: f.source,
                detail: kind === "vulnerability" ? undefined : f.detail,
                fix: f.fix,
                package: group.package ?? pkg,
                fixedIn: f.fixedIn,
                ...(group.advisory ? { advisories: [] } : {}),
                resources: [],
            };
            byKey.set(key, issue);
        }
        // Never lower: the group shows the worst severity it holds.
        if (rank[f.severity] < rank[issue.severity])
            issue.severity = f.severity;
        if (countIsFloor(f.module, coverage)) issue.floor = true;
        issue.fixedIn ||= f.fixedIn;
        if (!issue.fix?.text && f.fix?.text) issue.fix = f.fix;
        let advisory: Advisory | undefined;
        if (group.advisory) {
            // A package row that began with a finding of no advisory id.
            if (!issue.advisories) {
                issue.advisories = [];
                issue.title = group.package!;
            }
            advisory = issue.advisories.find((a) => a.id === group.advisory);
            if (!advisory) {
                advisory = {
                    id: group.advisory,
                    severity: f.severity,
                    fixedVersions: [],
                    resources: 0,
                };
                issue.advisories.push(advisory);
            }
            if (rank[f.severity] < rank[advisory.severity])
                advisory.severity = f.severity;
            if (!f.fixedIn) advisory.unfixed = true;
            else if (!advisory.fixedVersions.includes(f.fixedIn))
                advisory.fixedVersions.push(f.fixedIn);
            if (!advisory.fix?.text && (f.fix?.text || f.fix?.url))
                advisory.fix = { text: f.fix.text, url: f.fix.url };
        }
        // A line the scan made for many buckets is read as one place per
        // bucket: the same ids and marks as before it was grouped.
        const names = f.resources?.length ? f.resources : [f.resource];
        for (const name of names) {
            // A package row lists a resource once, with the advisories on it.
            const seen = issue.resources.find(
                (r) => r.id === name && (!!advisory || r.title === f.title),
            );
            if (seen) {
                if (advisory && !seen.note?.split(", ").includes(advisory.id)) {
                    seen.note = seen.note
                        ? seen.note + ", " + advisory.id
                        : advisory.id;
                    advisory.resources += 1;
                }
                continue;
            }
            if (advisory) advisory.resources += 1;
            // The scan drops the command of a grouped line (it names one
            // bucket): each place gets its own.
            const own =
                f.resources?.length && !f.fix?.command && versioning(f.title)
                    ? bucketVersioningCommands(name)
                    : undefined;
            issue.resources.push({
                id: name,
                title: f.title,
                // One mark per place, inside the connection's own list (one
                // list per account).
                key: placeKey("cloud", markGroup, name),
                ...(f.fix?.command ? { command: f.fix.command } : {}),
                ...(f.fix?.then ? { then: f.fix.then } : {}),
                ...(own ?? {}),
                ...(f.code ? { code: f.code } : {}),
                ...(advisory ? { note: advisory.id } : {}),
            });
        }
    }
    const issues = [...byKey.values()];
    for (const issue of issues) {
        const count = issue.resources.length;
        if (issue.advisories) {
            for (const a of issue.advisories)
                a.fixedIn =
                    a.fixedVersions.length === 1 && !a.unfixed
                        ? a.fixedVersions[0]
                        : undefined;
            issue.advisories.sort(
                (a, b) =>
                    rank[a.severity] - rank[b.severity] ||
                    b.resources - a.resources ||
                    a.id.localeCompare(b.id),
            );
            // Each advisory has its own fixed version: the row names one
            // only when it holds one advisory and every finding agrees.
            issue.fixedIn =
                issue.advisories.length === 1
                    ? issue.advisories[0].fixedIn
                    : undefined;
        }
        const order = cloudOrder({ ...issue, count });
        const copy = cloudGroupCopy({
            kind: issue.kind,
            title: issue.title,
            origin: issue.origin,
            detail: issue.detail,
            fixText: issue.fix?.text,
            advisories: issue.advisories?.map((a) => ({
                id: a.id,
                fixedIn: a.fixedIn,
                noFix: !a.fixedVersions.length,
            })),
            package: issue.package,
            fixedIn: issue.fixedIn,
            count,
            floor: issue.floor,
        });
        issue.tier = order.tier;
        issue.reason = order.reason;
        issue.meaning = copy.meaning;
        issue.step = copy.step;
    }
    return issues.sort((a, b) =>
        compareCloudGroups(
            { ...a, count: a.resources.length },
            { ...b, count: b.resources.length },
        ),
    );
}

/**
 * What to do first: the head of the order. Attacks, exposure, the root user
 * and what Security Hub flags as public come first, then critical and high;
 * only when none of those exists, the head of the rest.
 */
export function fixFirst(issues: Issue[], limit = 5): Issue[] {
    const urgent = issues.filter(
        (i) =>
            (i.tier !== undefined && i.tier < 4) ||
            i.kind === "threat" ||
            i.kind === "exposure" ||
            i.severity === "critical" ||
            i.severity === "high",
    );
    return (urgent.length ? urgent : issues).slice(0, limit);
}

/**
 * Distinct advisories in a vulnerability issue: a package row's own list,
 * else the CVE ids of the finding titles.
 */
export function cvesOf(issue: Issue) {
    if (issue.advisories) return issue.advisories.map((a) => a.id);
    return [
        ...new Set(
            issue.resources
                .map((r) => /^(CVE-\d+-\d+)/.exec(r.title)?.[1])
                .filter((c): c is string => !!c),
        ),
    ];
}
