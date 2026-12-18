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
    commitSha?: string;
    /** It did not read every unit of its plan (budget, failures, gaps). */
    partial: boolean;
};

export type GateResult = 'fail' | 'pass' | 'unknown';
export type GateReason =
    'verified-findings' | 'clean' | 'never-scanned' | 'partial-scan';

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
    const base = {
        failOn,
        counts,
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
    return { ...base, result: 'pass', reason: 'clean', blocking: [] };
}
