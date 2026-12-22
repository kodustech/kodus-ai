import {
    CLASS_IMPACT,
    classLabel,
    classTechnicalLabel,
} from "@libs/security-scan/domain/class-words";
import {
    findingReadiness,
    type FindingReadiness,
} from "@libs/security-scan/domain/fix-queue";
import type {
    IssueFixCheck,
    IssueItem,
    IssueListItem,
    IssueOwner,
    IssueReaderCheck,
    IssueSecurityDetails,
    SecurityVulnerabilityClass,
} from "@services/issues/types";
import type { SecurityScan } from "@services/security-scans/types";

const usd = (value: number) =>
    new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "USD",
        // $0.40, and $3 for a round amount.
        minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
        maximumFractionDigits: 2,
    }).format(value);

/** 1234567 → "1.2M", 2000000 → "2M", 850 → "850". */
export const formatTokenCount = (value: number) =>
    new Intl.NumberFormat("en-US", {
        notation: "compact",
        maximumFractionDigits: 1,
    }).format(value);

/** "$3.12 of $20", "1.2M of 2M tokens", or "1.2M tokens" for an unpriced model. */
export const formatScanSpend = ({
    budget,
    spend,
}: Pick<SecurityScan, "budget" | "spend">): string => {
    if (budget.maxUsd !== undefined) {
        return `${usd(spend.usd)} of ${usd(budget.maxUsd)}`;
    }

    const tokens = spend.inputTokens + spend.outputTokens;
    if (budget.maxTokens !== undefined) {
        return `${formatTokenCount(tokens)} of ${formatTokenCount(budget.maxTokens)} tokens`;
    }

    // A model with no known price costs $0 here however much it used: its
    // tokens are what was spent.
    if (spend.usd === 0 && tokens > 0) {
        return `${formatTokenCount(tokens)} tokens`;
    }

    return usd(spend.usd);
};

/**
 * "38 of 40 files read in full · 2 not read at the limit", and what the
 * plan could not hold: files past its limit, languages it could not map.
 */
export const formatScanCoverage = (
    coverage: SecurityScan["coverage"],
): string | undefined => {
    if (!coverage || coverage.unitsTotal === 0) return undefined;

    const parts = [
        `${coverage.unitsDone} of ${coverage.unitsTotal} ${coverage.unitsTotal === 1 ? "file" : "files"} read in full`,
    ];
    if (coverage.unitsSkippedByBudget > 0) {
        parts.push(
            `${coverage.unitsSkippedByBudget} not finished at the limit`,
        );
    }
    if (coverage.unitsFailed > 0) {
        parts.push(`${coverage.unitsFailed} not read to the end`);
    }
    if (coverage.unchangedFiles) {
        parts.push(
            `${coverage.unchangedFiles} ${coverage.unchangedFiles === 1 ? "file" : "files"} unchanged since an earlier scan`,
        );
    }
    if (coverage.filesBeyondPlan) {
        parts.push(
            `${coverage.filesBeyondPlan} ${coverage.filesBeyondPlan === 1 ? "file" : "files"} past the plan's limit not read`,
        );
    }
    if (coverage.mapFailedLanguages?.length) {
        parts.push(
            `could not map ${coverage.mapFailedLanguages.join(", ")} files`,
        );
    }

    return parts.join(" · ");
};

/** "5 new · 2 still open · 1 resolved", or "No findings". */
export const formatScanOutcome = (
    outcome: SecurityScan["outcome"],
): string | undefined => {
    if (!outcome) return undefined;

    const parts = [
        [outcome.created, "new"],
        [outcome.stillOpen, "still open"],
        [outcome.reopened, "reopened"],
        [outcome.resolved, "resolved"],
        [outcome.dismissed, "dismissed"],
        [outcome.refuted ?? 0, "ruled out by a second check"],
        [outcome.consolidated ?? 0, "merged as duplicates"],
    ] as const;

    const nonZero = parts.filter(([count]) => count > 0);
    if (nonZero.length === 0) return "No findings";

    return nonZero.map(([count, label]) => `${count} ${label}`).join(" · ");
};

export const SCAN_STATUS_LABEL = {
    queued: "Queued",
    running: "Running",
    completed: "Completed",
    stopped_by_budget: "Stopped at limit",
    failed: "Failed",
    cancelled: "Cancelled",
} as const satisfies Record<SecurityScan["status"], string>;

// Fails to compile when a class the issues carry has no plain words.
const classImpact: Record<SecurityVulnerabilityClass, string> = CLASS_IMPACT;
const vulnerabilityClasses = Object.keys(
    classImpact,
) as SecurityVulnerabilityClass[];

/**
 * A class named alone, in plain words: what can happen ("Input may run as
 * code or as part of a query"). The technical name is a detail: see
 * VULNERABILITY_CLASS_TECHNICAL.
 */
export const VULNERABILITY_CLASS_LABEL = Object.fromEntries(
    vulnerabilityClasses.map((c) => [c, classLabel(c)]),
) as Record<SecurityVulnerabilityClass, string>;

/** "Injection", "SSRF": shown only beside the plain label. */
export const VULNERABILITY_CLASS_TECHNICAL = Object.fromEntries(
    vulnerabilityClasses.map((c) => [c, classTechnicalLabel(c)!]),
) as Record<SecurityVulnerabilityClass, string>;

export const OWNER_ORIGIN_NOTE = {
    pr_author: "PR author",
    codeowners: "from CODEOWNERS",
    last_author: "last author",
} as const satisfies Record<NonNullable<IssueOwner["origin"]>, string>;

/**
 * How an owner reads: a handle with one "@", an email CODEOWNERS entry as the
 * email, and a last author by the name git records, which is not a handle.
 * An owner stored without an origin reads as stored: nothing says it is a handle.
 */
export const formatOwner = (owner: IssueOwner): string => {
    if (owner.origin === "codeowners" && owner.email) return owner.email;
    if (owner.origin === "codeowners" || owner.origin === "pr_author") {
        return `@${owner.username.replace(/^@/, "")}`;
    }
    return owner.username;
};

/** "CWE-89" → its MITRE page. Anything else has no link. */
export const cweUrl = (cwe: string): string | undefined => {
    const id = /^CWE-(\d+)$/i.exec(cwe.trim())?.[1];
    return id ? `https://cwe.mitre.org/data/definitions/${id}.html` : undefined;
};

/** "handler (lines 12-40)", "handler (line 12)" or just "handler". */
export const formatSymbolLines = ({
    symbol,
    startLine,
    endLine,
}: Pick<IssueSecurityDetails, "symbol" | "startLine" | "endLine">):
    string | undefined => {
    let lines: string | undefined;
    if (
        startLine !== undefined &&
        endLine !== undefined &&
        endLine !== startLine
    ) {
        lines = `lines ${startLine}-${endLine}`;
    } else if (startLine !== undefined) {
        lines = `line ${startLine}`;
    }

    if (symbol && lines) return `${symbol} (${lines})`;
    return (
        symbol ?? (lines ? lines[0].toUpperCase() + lines.slice(1) : undefined)
    );
};

type Reproduction = NonNullable<
    NonNullable<IssueSecurityDetails["evidence"]>["reproduction"]
>;

export const reproductionStatus = (
    reproduction: Pick<
        Reproduction,
        "executed" | "reproduced" | "exitCode" | "inconclusive"
    >,
): { label: string; tone: "danger" | "warning" | "neutral" } => {
    if (reproduction.executed === true && reproduction.reproduced === true) {
        return { label: "Reproduced in an isolated sandbox", tone: "danger" };
    }

    // It never reached the code: a dependency or the test runner was missing.
    if (reproduction.executed === true && reproduction.inconclusive === true) {
        return {
            label: "Could not run in the sandbox: a test to run",
            tone: "neutral",
        };
    }

    // A test that did not pass here most often needed what the sandbox does
    // not have (the app running, its database, a secret): it is no evidence
    // against the finding, so it reads as a test to run, not a verdict.
    if (
        reproduction.executed === false ||
        (reproduction.executed === true && reproduction.reproduced === false)
    ) {
        return { label: "Reproduction test to run", tone: "neutral" };
    }
    return { label: "Reproduction status not recorded", tone: "neutral" };
};

/**
 * How far the finding was proven, from what the scan recorded: reproduced in
 * the sandbox, confirmed by the independent check (with or without a fact it
 * depends on), or kept without that check. Nothing for findings recorded
 * before the check's outcome was stored: unknown is not "not verified".
 */
export const findingProof = (
    evidence: IssueSecurityDetails["evidence"],
): { label: string; tone: "danger" | "warning" | "neutral" } | undefined => {
    if (!evidence) return undefined;
    // Proven on code a later scan saw changed: no longer shown as proven.
    if (findingReadiness(evidence).tier === "recheck") {
        return {
            label: "Proven on an older version of this code, which has changed since. Check that the problem is still there before acting on it.",
            tone: "warning",
        };
    }
    const { reproduction } = evidence;
    if (reproduction?.executed === true && reproduction.reproduced === true) {
        return {
            label: "Proven: reproduced in an isolated sandbox",
            tone: "danger",
        };
    }
    if (evidence.verified === false) {
        return {
            label: "Not verified: the independent check could not finish. Read the code before acting on it.",
            tone: "warning",
        };
    }
    if (evidence.verified === true) {
        return evidence.assumption?.trim()
            ? {
                  label: "Confirmed in the code by an independent check, if the fact below holds",
                  tone: "neutral",
              }
            : {
                  label: "Confirmed in the code by an independent check",
                  tone: "neutral",
              };
    }
    return undefined;
};

/** The API's "no known price" refusal: the scan can only be capped in tokens. */
export const isNoKnownPriceMessage = (message: string | undefined) =>
    !!message && /no known price/i.test(message);

/**
 * A scan's spend limit as typed: empty is no limit; anything else must be a
 * plain number of dollars (at least 1) or a whole number of tokens. Read
 * strictly, so "20usd" or "1e" is an error, never a scan without a limit.
 */
export const parseScanLimit = (
    raw: string,
    limitBy: "usd" | "tokens",
): { value?: number; error?: string } => {
    const text = raw.trim();
    if (!text) return {};

    const value = Number(text);

    if (limitBy === "usd") {
        return /^\d+(\.\d+)?$/.test(text) &&
            Number.isFinite(value) &&
            value >= 1
            ? { value }
            : {
                  error: "Enter at least $1, like 20 or 12.50, or leave it empty.",
              };
    }

    return /^\d+$/.test(text) && Number.isSafeInteger(value) && value >= 1
        ? { value }
        : { error: "Enter a whole number of tokens, or leave it empty." };
};

export const READER_CHECK_LABEL =
    "Checked by reading the source only. Nothing was run or tested.";

const READER_KIND_LABEL = {
    production: "production",
    test: "test",
    docs: "docs",
} as const;

export const readerKindLabel = (kind: keyof typeof READER_KIND_LABEL) =>
    READER_KIND_LABEL[kind];

/**
 * A link to a reader's file at the commit the finding's own file links to:
 * the finding's link with its path swapped, plus a line anchor on the hosts
 * that take one. Nothing when the link does not end with the finding's path.
 */
export const readerLink = (
    fileLink: { label: string; url: string } | undefined,
    reader: { file: string; line: number },
): string | undefined => {
    const url = fileLink?.url;
    const path = fileLink?.label;
    if (!url || !path || !url.endsWith(path)) return undefined;
    const base = `${url.slice(0, -path.length)}${reader.file}`;
    return /bitbucket\.org/.test(url) ? base : `${base}#L${reader.line}`;
};

/**
 * What a reader check says, short. A stale check shows nothing of what it
 * found; an empty one says "none found by literal search", never "safe".
 * Readers no rule judged (`unchecked`, or a `clear` that does not name the
 * rule that judged it) are listed as places to open, never as checked.
 */
export const readerCheckSummary = (
    check: IssueReaderCheck,
    findingPath: string,
) => {
    if (check.status === "stale") {
        return {
            stale: true as const,
            heading: "Readers checked earlier",
        };
    }
    const unchecked =
        check.status === "unchecked" ||
        (check.status === "clear" && !check.judged);
    const touches = check.readers.filter((r) => r.clientRead).slice(0, 3);
    return {
        stale: false as const,
        unchecked: !unchecked
            ? undefined
            : check.totalReaders > 0
              ? ("found" as const)
              : check.searchedLiterals.length > 0
                ? ("none-found" as const)
                : ("nothing-to-search" as const),
        /** The httpOnly rule judged it and broke none of the places found. */
        judgedClear: !unchecked && check.status === "clear",
        heading: unchecked
            ? `Other code that uses this, not checked (${check.totalReaders})`
            : `Readers and callers checked (${check.totalReaders})`,
        empty: check.totalReaders === 0,
        more:
            check.totalReaders > check.readers.length
                ? `Showing the first ${check.readers.length} of ${check.totalReaders}`
                : undefined,
        breaks:
            check.status === "breaks-reader" && touches.length > 0
                ? {
                      touches,
                      files: [
                          ...new Set([
                              findingPath,
                              ...touches.map((t) => t.file),
                          ]),
                      ],
                  }
                : undefined,
    };
};

export const FIX_CHECK_RULE =
    "A fix is confirmed per place: every place of the issue must be changed in the PR, and the changed line must be quoted from the PR.";

export const OLD_CLOSURE_NOTE = "Closed before the evidence was stored.";

const MAX_READ_KB = 400;
const place = (p: { file: string; line: number }) => `${p.file}:${p.line}`;

/**
 * The words of one fix check: a heading, the lines under it, and the date.
 * Confirmed, Not confirmed and Not checked are the only verdicts.
 */
export const fixCheckSummary = (
    check: IssueFixCheck,
): { heading: string; lines: string[]; footer?: string } => {
    const pr = `#${check.number}`;
    const footer = check.model
        ? `Checked by ${check.model} on ${check.at.slice(0, 10)}.`
        : `Checked on ${check.at.slice(0, 10)}.`;
    const notes = check.readers
        ? [
              `${check.readers.untouched} places read what this fix changes and were not in the PR: ${check.readers.sample.map(place).join(", ")}. Found by literal search, not by a test.`,
          ]
        : [];
    const failing = check.places.filter(
        (p) => p.verdict !== "confirmed" && p.role !== "path",
    );
    const primary =
        check.places.find((p) => p.role === "primary") ?? check.places[0];

    if (check.verdict === "confirmed") {
        const done = check.places.filter((p) => p.verdict === "confirmed");
        return {
            heading: `Confirmed: PR ${pr} changes ${done[0] ? place(done[0]) : "the file"}.`,
            lines: [
                ...done
                    .filter((p) => p.quote)
                    .map((p) => `Quoted line: ${p.quote}`),
                ...notes,
            ],
            footer,
        };
    }

    const bad = failing.find((p) => p.code === check.code) ?? failing[0];
    switch (check.code) {
        case "also-at": {
            const others = failing.filter((p) => p !== primary);
            return {
                heading: `Not confirmed: ${check.reason ?? "also at other places"}`,
                lines: [
                    `${others.length} other places of this issue were not changed by PR ${pr}: ${others
                        .slice(0, 3)
                        .map(place)
                        .join(", ")}.`,
                    ...notes,
                ],
                footer,
            };
        }
        case "sink-untouched":
            return {
                heading:
                    "Not confirmed: the PR does not change the line where the problem happens",
                lines: [
                    `PR ${pr} does not change the code at ${primary ? place(primary) : "the finding"}, where the finding ends.`,
                    ...notes,
                ],
                footer,
            };
        case "too-large":
            return {
                heading: `Not confirmed: file too large to read around line ${bad?.line ?? primary?.line}`,
                lines: [
                    `${bad?.file ?? primary?.file} is larger than ${MAX_READ_KB} KB. Check this place by hand, then reopen or close the issue.`,
                ],
                footer,
            };
        case "quote-not-in-change":
            return {
                heading: "Not confirmed: the quoted line is not in the change",
                lines: notes,
                footer,
            };
        case "credential-file":
            return {
                heading: "Not checked",
                lines: [
                    `Not checked: ${(bad ?? primary)?.file} is a credential file. It is not sent to the model.`,
                ],
                footer,
            };
        case "read-failed":
            return {
                heading: "Not confirmed",
                lines: [
                    `Could not read ${bad?.file ?? primary?.file} at ${check.sha.slice(0, 7)}.`,
                ],
                footer,
            };
        default:
            return {
                heading: `${check.verdict === "not_checked" ? "Not checked" : "Not confirmed"}${check.reason ? `: ${check.reason}` : ""}`,
                lines: notes,
                footer,
            };
    }
};

/** The readiness tier of a deep scan finding as the list carries it. */
export const listItemReadiness = (
    item: Pick<
        IssueListItem,
        "evidence" | "vulnerabilityClass" | "filePath" | "startLine"
    >,
): FindingReadiness =>
    findingReadiness(item.evidence, {
        vulnerabilityClass: item.vulnerabilityClass,
        filePath: item.filePath,
        startLine: item.startLine,
    });

/** The place of a deep scan issue in the sheet: its class, file and line. */
export const issuePlace = (
    issue: Pick<IssueItem, "security"> & Partial<Pick<IssueItem, "fileLink">>,
) => ({
    vulnerabilityClass: issue.security?.vulnerabilityClass,
    filePath: issue.fileLink?.label,
    startLine: issue.security?.startLine,
});

/** The readiness tier of a deep scan issue in the sheet. */
export const issueReadiness = (
    issue: Pick<IssueItem, "security"> & Partial<Pick<IssueItem, "fileLink">>,
): FindingReadiness =>
    findingReadiness(issue.security?.evidence, issuePlace(issue));
