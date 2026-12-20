import { readGaps } from './read-gaps';

/**
 * The release gate: may this repository ship, as far as the deep scan knows?
 *
 * The deep scan reads the default branch, not a pull request, so this is a
 * gate for a deploy or a release, not a PR check: run on a PR it would block
 * for findings already on the default branch.
 *
 * It fails only on open issues the independent check verified. A finding the
 * check could not judge (verified false, or unset on older issues) is
 * counted and never blocks. Dismissing an issue takes it out (it is no
 * longer open). With nothing verified to block on, it passes only when the
 * latest scan read the whole plan: no scan yet, or a partial one, is
 * `unknown`, which a pipeline must not read as a pass.
 *
 * Every answer has scope `code`. Concerns from the latest report (a live AWS
 * key, a high agent risk, a cloud account not read, dependencies not
 * checked) turn a pass into `unknown` with reason `report-not-clean`; they
 * never turn anything into `fail`, and ride along on every answer. A pipeline
 * compares `scan.commitSha` with the commit it releases, and
 * `scan.finishedAt` or `scan.ageSeconds` with its own freshness limit.
 * Pass covers verified code issues only. An unread credential search, unread
 * agent files and a partly read cloud account raise no concern (documented in
 * docs/en/how_to_use/security/release_gate.mdx).
 */
export const GATE_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type GateSeverity = (typeof GATE_SEVERITIES)[number];
export const DEFAULT_FAIL_ON: GateSeverity = 'high';
/** Blocking issues named in the answer; the counts carry the rest. */
export const MAX_BLOCKING = 50;

export type GateIssue = {
    uuid: string;
    title: string;
    severity: string;
    filePath?: string;
    startLine?: number;
    verified?: boolean;
    /** Its reproduction test ran and reproduced the issue. */
    reproduced?: boolean;
};

export type GateScan = {
    id: string;
    status: string;
    finishedAt?: string;
    /** Seconds since finishedAt, computed when the answer is made. */
    ageSeconds?: number;
    commitSha?: string;
    /** It did not read every unit of its plan (budget, failures, gaps). */
    partial: boolean;
};

export type GateResult = 'fail' | 'pass' | 'unknown';
export type GateReason =
    | 'verified-findings'
    | 'clean'
    | 'never-scanned'
    | 'partial-scan'
    | 'report-not-clean';

export type GateConcernCode =
    | 'live-aws-key'
    | 'agent-risk'
    | 'cloud-account-failed'
    | 'dependencies-unchecked';

/** Something the latest report knows of that the code verdict does not judge. */
export type GateConcern = {
    code: GateConcernCode;
    count?: number;
    note: string;
};

/** What the gate reads of the latest report that has one; counts only. */
export type GateEvidence = {
    liveKeys: number;
    agentHigh: number;
    failedAccounts: number;
    readGaps: string[];
};

/** The report the concerns come from; it may differ from the code scan. */
export type GateReport = {
    scanId: string;
    finishedAt?: string;
    commitSha?: string;
    ageSeconds?: number;
};

const CONCERN_NOTES: Record<GateConcernCode, string> = {
    'live-aws-key':
        'A leaked AWS key is active in a connected account. Deactivate it.',
    'agent-risk':
        'The agent files have high risks. Open Fix first in Deep Scan.',
    'cloud-account-failed':
        'A connected cloud account was not read. Open the Cloud tab for the cause.',
    'dependencies-unchecked':
        'Dependencies were not checked for vulnerabilities. Turn on Dependency alerts or run the scan again.',
};

/**
 * Concerns of a report, for the gate. Not gated on purpose: the generic
 * `files` gap (real scans are partial on it, the gate would never pass),
 * the `secrets` and `agents` gaps, and partly read cloud accounts. Accepted
 * risk marks are ignored: a live key is never muted by a mark.
 */
export function gateConcerns(evidence?: GateEvidence): GateConcern[] {
    if (!evidence) return [];
    const out: GateConcern[] = [];
    if (evidence.liveKeys > 0)
        out.push({
            code: 'live-aws-key',
            count: evidence.liveKeys,
            note: CONCERN_NOTES['live-aws-key'],
        });
    if (evidence.agentHigh > 0)
        out.push({
            code: 'agent-risk',
            count: evidence.agentHigh,
            note: CONCERN_NOTES['agent-risk'],
        });
    if (evidence.failedAccounts > 0)
        out.push({
            code: 'cloud-account-failed',
            count: evidence.failedAccounts,
            note: CONCERN_NOTES['cloud-account-failed'],
        });
    if (
        evidence.readGaps.includes('advisories') ||
        evidence.readGaps.includes('alerts-off')
    )
        out.push({
            code: 'dependencies-unchecked',
            note: CONCERN_NOTES['dependencies-unchecked'],
        });
    return out;
}

/**
 * The gaps the gate reads, for a stored scan: its stored list joined with
 * what the report proves. An older scan may have stored a shorter list, so a
 * dependency check that never ran still shows. `packages` need only carry
 * its length.
 */
export function storedGateGaps(
    stored: unknown,
    report?: {
        catalog?: boolean;
        sources?: {
            packages?: unknown[];
            advisoriesChecked?: boolean;
            advisoriesFailed?: boolean;
        }[];
    },
): string[] {
    const gaps = new Set<string>(Array.isArray(stored) ? stored : []);
    if (report)
        for (const g of readGaps({
            partial: false,
            catalog: !!report.catalog,
            sources: (report.sources ?? []).map((s) => ({
                packages: s.packages ?? [],
                partial: false,
                advisoriesChecked: s.advisoriesChecked,
                advisoriesFailed: s.advisoriesFailed,
            })),
        }))
            gaps.add(g);
    return [...gaps];
}

export type GateVerdict = {
    result: GateResult;
    reason: GateReason;
    failOn: GateSeverity;
    blocking: {
        uuid: string;
        title: string;
        severity: GateSeverity;
        filePath?: string;
        startLine?: number;
        reproduced: boolean;
    }[];
    counts: {
        /** Open verified issues, by severity. */
        verified: Record<GateSeverity, number>;
        /** Of those at or above failOn, how many a test reproduced. */
        reproduced: number;
        /** Open issues the check could not judge: never blocking. */
        notVerified: number;
    };
    /** Always `code`: the gate judges verified code issues only. */
    scope: 'code';
    /** What the latest report knows of beyond code; empty when nothing. */
    concerns: GateConcern[];
    report?: GateReport;
    scan?: GateScan;
};

const rank: Record<GateSeverity, number> = {
    critical: 0,
    high: 1,
    medium: 2,
    low: 3,
};

export function gateSeverity(value: unknown): GateSeverity | undefined {
    return typeof value === 'string' &&
        (GATE_SEVERITIES as readonly string[]).includes(value)
        ? (value as GateSeverity)
        : undefined;
}

/** A scan that stopped before the end of its plan, or left areas unread. */
export function scanIsPartial(scan: {
    status: string;
    coverage?: {
        unitsFailed?: number;
        unitsSkippedByBudget?: number;
        notExaminedTotal?: number;
        mapFailedLanguages?: string[];
        filesBeyondPlan?: number;
    };
}): boolean {
    const c = scan.coverage;
    return (
        scan.status !== 'completed' ||
        !c ||
        (c.unitsFailed ?? 0) > 0 ||
        (c.unitsSkippedByBudget ?? 0) > 0 ||
        (c.notExaminedTotal ?? 0) > 0 ||
        (c.mapFailedLanguages?.length ?? 0) > 0 ||
        (c.filesBeyondPlan ?? 0) > 0
    );
}

export function releaseGate(input: {
    issues: GateIssue[];
    scan?: GateScan;
    failOn?: GateSeverity;
    concerns?: GateConcern[];
    report?: GateReport;
}): GateVerdict {
    const failOn = input.failOn ?? DEFAULT_FAIL_ON;
    const verified: Record<GateSeverity, number> = {
        critical: 0,
        high: 0,
        medium: 0,
        low: 0,
    };
    let notVerified = 0;
    let reproduced = 0;
    const blocking: GateVerdict['blocking'] = [];
    for (const issue of input.issues) {
        // Only true is verified: false and unset are both "not judged".
        if (issue.verified !== true) {
            notVerified++;
            continue;
        }
        const severity = gateSeverity(issue.severity) ?? 'low';
        verified[severity]++;
        if (rank[severity] > rank[failOn]) continue;
        if (issue.reproduced === true) reproduced++;
        blocking.push({
            uuid: issue.uuid,
            title: issue.title,
            severity,
            ...(issue.filePath ? { filePath: issue.filePath } : {}),
            ...(issue.startLine ? { startLine: issue.startLine } : {}),
            reproduced: issue.reproduced === true,
        });
    }
    blocking.sort(
        (a, b) =>
            rank[a.severity] - rank[b.severity] ||
            Number(b.reproduced) - Number(a.reproduced),
    );
    const counts = { verified, reproduced, notVerified };
    const concerns = input.concerns ?? [];
    const base = {
        failOn,
        counts,
        scope: 'code' as const,
        concerns,
        ...(input.report ? { report: input.report } : {}),
        ...(input.scan ? { scan: input.scan } : {}),
    };
    if (blocking.length)
        return {
            ...base,
            result: 'fail',
            reason: 'verified-findings',
            blocking: blocking.slice(0, MAX_BLOCKING),
        };
    if (!input.scan)
        return {
            ...base,
            result: 'unknown',
            reason: 'never-scanned',
            blocking: [],
        };
    if (input.scan.partial)
        return {
            ...base,
            result: 'unknown',
            reason: 'partial-scan',
            blocking: [],
        };
    // A pass never hides what the report knows of: a pipeline reads
    // `unknown` as not passing, and `concerns` says what to act on.
    if (concerns.length)
        return {
            ...base,
            result: 'unknown',
            reason: 'report-not-clean',
            blocking: [],
        };
    return { ...base, result: 'pass', reason: 'clean', blocking: [] };
}
