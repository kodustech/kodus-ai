import { observedAdvice } from './advice-guard';
import {
    FOOTHOLD_MAX,
    findingNeeds,
    findingReadiness,
    findingTouches,
} from './fix-queue';
import type { CodeStamp } from './proof-age';
import { type CodeCoverage, codeReadGap, readGaps } from './read-gaps';
import { clean } from './repository-checks';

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
 * A verified issue whose proof was made on code that has changed since
 * (readiness tier `recheck`) is not counted as verified or reproduced: it
 * never fails the gate, and at or above failOn it raises the concern
 * `findings-to-recheck`, so the gate cannot pass until it is checked again.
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
    foothold?: string;
    assumption?: string;
    attackPath?: { file: string; line: number; note: string }[];
    owner?: string;
    /** The code it was checked against, and as a later scan saw it. */
    provenAt?: CodeStamp;
    seenAt?: CodeStamp;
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
    /** Why it is partial; set only when `partial` is true. */
    partialCause?: PartialCause;
    /** How much of the plan it read; absent when the scan stored none. */
    coverage?: GateCoverage;
    /** Set only when the caller asked for `commit` or `maxAge`. */
    staleness?: GateStaleness;
};

/** Why a code scan is partial: the first match, in this order. */
export const PARTIAL_CAUSES = [
    'stopped-by-budget',
    'failed',
    'unit-failures',
    'files-beyond-plan',
    'not-examined',
    'map-failed',
    'unfinished-plan',
    'no-coverage',
] as const;
export type PartialCause = (typeof PARTIAL_CAUSES)[number];

/** Files read of files planned: `read` of `total`. */
export type GateCoverage = {
    read: number;
    total: number;
    filesBeyondPlan?: number;
};

/** How the latest code scan compares with what the caller asked for. */
export type GateStaleness = {
    olderThanMaxAge?: boolean;
    commitMatches?: boolean;
    ageSeconds?: number;
};

export type GateResult = 'fail' | 'pass' | 'unknown';
export type GateReason =
    | 'verified-findings'
    | 'clean'
    | 'never-scanned'
    | 'stale-scan'
    | 'partial-scan'
    | 'report-not-clean';

export type GateConcernCode =
    | 'live-aws-key'
    | 'agent-risk'
    | 'cloud-account-failed'
    | 'dependencies-unchecked'
    | 'schedule-failing'
    | 'findings-to-recheck';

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
    /** False when no finished scan listed the packages. */
    packagesRead?: boolean;
};

/** The report the concerns come from; it may differ from the code scan. */
export type GateReport = {
    scanId: string;
    finishedAt?: string;
    commitSha?: string;
    ageSeconds?: number;
};

const CONCERN_NOTES: Record<GateConcernCode, string> = {
    'live-aws-key': observedAdvice(
        'A leaked AWS key is active in a connected account. Deactivate it.',
    ),
    'agent-risk':
        'The AI agent settings in this repository carry high risks, such as letting an agent run commands, install code or reach secrets without a person approving. Open Fix first in Deep Scan to see each one.',
    'cloud-account-failed':
        'A connected cloud account was not read, so problems in it are not known: it is not clean. Open the Cloud tab for the cause and the fix.',
    'dependencies-unchecked':
        'Packages were not checked for known vulnerabilities, so an affected package would not show. Use Check now in Coverage, Dependencies, or run a scan with Dependencies.',
    'findings-to-recheck':
        'Some issues were proven on an older version of the code, and that code has changed since, so Kodus cannot say whether they are still there. Open them in Deep Scan and check each one again, or run a deep scan.',
    'schedule-failing':
        'The scheduled deep scan did not start its last run. Open Schedules in Deep Scan.',
};

const PACKAGES_NOT_READ: GateConcern = {
    code: 'dependencies-unchecked',
    note: 'No finished scan listed the packages of this repository, so an affected package would not show. Run a scan with Dependencies.',
};

/**
 * Concerns of a report, for the gate. No report, or none that listed the
 * packages, is a concern: what was not checked never passes. Not gated on purpose: the generic
 * `files` gap (real scans are partial on it, the gate would never pass),
 * the `secrets` and `agents` gaps, and partly read cloud accounts. Accepted
 * risk marks are ignored: a live key is never muted by a mark.
 */
export function gateConcerns(
    evidence?: GateEvidence,
    options: { scheduleFailing?: boolean } = {},
): GateConcern[] {
    const out: GateConcern[] = [];
    if (options.scheduleFailing)
        out.push({
            code: 'schedule-failing',
            note: CONCERN_NOTES['schedule-failing'],
        });
    if (!evidence) return [...out, PACKAGES_NOT_READ];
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
    if (evidence.packagesRead === false) out.push(PACKAGES_NOT_READ);
    else if (
        evidence.readGaps.includes('advisories') ||
        evidence.readGaps.includes('alerts-off')
    )
        out.push({
            code: 'dependencies-unchecked',
            note: CONCERN_NOTES['dependencies-unchecked'],
        });
    else if (evidence.readGaps.includes('no-lockfile'))
        out.push({
            code: 'dependencies-unchecked',
            note: 'The repository declares packages but has no lockfile, so none was checked for known vulnerabilities. Commit the lockfile and scan again.',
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
        /** What it needs, one line (see findingNeeds); unset when unknown. */
        needs?: string;
        /**
         * What an attacker must already have, from the verifier's foothold,
         * else the deployment fact it depends on. Display only.
         */
        precondition?: string;
        /** Distinct files its attack path touches. */
        touches?: number;
        /** CODEOWNERS first, then the history; the name only. */
        owner?: string;
    }[];
    counts: {
        /** Open verified issues, by severity. */
        verified: Record<GateSeverity, number>;
        /** Of those at or above failOn, how many a test reproduced. */
        reproduced: number;
        /** Open issues the check could not judge: never blocking. */
        notVerified: number;
        /**
         * Verified issues proven on code that has changed since: not counted
         * as verified or reproduced, never blocking.
         */
        recheck: number;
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
    coverage?: CodeCoverage;
}): boolean {
    return (
        scan.status !== 'completed' ||
        !scan.coverage ||
        codeReadGap(scan.coverage)
    );
}

/** The scan's coverage as the gate states it; undefined when none is stored. */
export function gateCoverage(scan: {
    coverage?: CodeCoverage;
}): GateCoverage | undefined {
    const c = scan.coverage;
    // Not recorded is not zero files read.
    if (typeof c?.unitsTotal !== 'number' || typeof c.unitsDone !== 'number')
        return undefined;
    return {
        read: c.unitsDone,
        total: c.unitsTotal,
        ...(c.filesBeyondPlan ? { filesBeyondPlan: c.filesBeyondPlan } : {}),
    };
}

/** Why a partial scan is partial: the first match of PARTIAL_CAUSES. */
export function partialCause(scan: {
    status: string;
    coverage?: CodeCoverage;
}): PartialCause | undefined {
    if (!scanIsPartial(scan)) return undefined;
    const c = scan.coverage;
    if (scan.status === 'stopped_by_budget') return 'stopped-by-budget';
    if (scan.status === 'failed') return 'failed';
    if (c) {
        if ((c.unitsFailed ?? 0) > 0) return 'unit-failures';
        if ((c.filesBeyondPlan ?? 0) > 0) return 'files-beyond-plan';
        if ((c.notExaminedTotal ?? 0) > 0) return 'not-examined';
        if ((c.mapFailedLanguages?.length ?? 0) > 0) return 'map-failed';
        return 'unfinished-plan';
    }
    return 'no-coverage';
}

export const MIN_MAX_AGE_SECONDS = 60;
export const MAX_MAX_AGE_SECONDS = 90 * 24 * 60 * 60;
const AGE_UNITS: Record<string, number> = {
    s: 1,
    m: 60,
    h: 3600,
    d: 86400,
};

/**
 * `maxAge` as seconds: an integer, or a number with s, m, h or d. Null when
 * it is not that, or outside 60 seconds to 90 days.
 */
export function parseMaxAge(value: unknown): number | null {
    if (typeof value !== 'string') return null;
    const m = /^(\d{1,9})([smhd])?$/i.exec(value.trim());
    if (!m) return null;
    const seconds = Number(m[1]) * AGE_UNITS[(m[2] ?? 's').toLowerCase()];
    return seconds >= MIN_MAX_AGE_SECONDS && seconds <= MAX_MAX_AGE_SECONDS
        ? seconds
        : null;
}

/** A commit to compare: 7 to 40 hex characters, lower case. Null otherwise. */
export function parseCommit(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const v = value.trim();
    return /^[0-9a-f]{7,40}$/i.test(v) ? v.toLowerCase() : null;
}

/** Either sha starts with the other, case-insensitive. */
export function commitMatches(scanSha: string, asked: string): boolean {
    const a = scanSha.toLowerCase();
    const b = asked.toLowerCase();
    return a.startsWith(b) || b.startsWith(a);
}

/**
 * What the caller asked of the scan against what it is. Equality, not
 * ancestry: a scan of a later commit than the one asked also reads as not
 * matching, the gate has no git history.
 */
export function gateStaleness(
    scan: { commitSha?: string; ageSeconds?: number },
    asked: { commit?: string; maxAgeSeconds?: number },
): GateStaleness | undefined {
    if (asked.commit === undefined && asked.maxAgeSeconds === undefined)
        return undefined;
    return {
        ...(asked.maxAgeSeconds !== undefined
            ? {
                  // An unknown age cannot be shown recent.
                  olderThanMaxAge:
                      scan.ageSeconds === undefined ||
                      scan.ageSeconds > asked.maxAgeSeconds,
              }
            : {}),
        ...(asked.commit !== undefined
            ? {
                  commitMatches: scan.commitSha
                      ? commitMatches(scan.commitSha, asked.commit)
                      : false,
              }
            : {}),
        ...(scan.ageSeconds !== undefined
            ? { ageSeconds: scan.ageSeconds }
            : {}),
    };
}

/** Foothold, else assumption, cleaned and capped; nothing when neither is set. */
function preconditionOf(issue: GateIssue): string | undefined {
    return (
        clean(issue.foothold ?? '', FOOTHOLD_MAX) ||
        clean(issue.assumption ?? '', FOOTHOLD_MAX) ||
        undefined
    );
}

const isRecheck = (issue: GateIssue) =>
    findingReadiness(
        {
            verified: issue.verified,
            reproduction: {
                executed: issue.reproduced === true,
                reproduced: issue.reproduced === true,
            },
            ...(issue.assumption ? { assumption: issue.assumption } : {}),
            ...(issue.provenAt ? { provenAt: issue.provenAt } : {}),
            ...(issue.seenAt ? { seenAt: issue.seenAt } : {}),
        },
        issue,
    ).tier === 'recheck';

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
    let recheck = 0;
    let recheckAtFailOn = 0;
    const blocking: GateVerdict['blocking'] = [];
    for (const issue of input.issues) {
        // Only true is verified: false and unset are both "not judged".
        if (issue.verified !== true) {
            notVerified++;
            continue;
        }
        const severity = gateSeverity(issue.severity) ?? 'low';
        // Proven on code that has changed since: not proof any more.
        if (isRecheck(issue)) {
            recheck++;
            if (rank[severity] <= rank[failOn]) recheckAtFailOn++;
            continue;
        }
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
            ...(findingNeeds(issue) ? { needs: findingNeeds(issue) } : {}),
            ...(preconditionOf(issue)
                ? { precondition: preconditionOf(issue) }
                : {}),
            ...(findingTouches(issue)
                ? { touches: findingTouches(issue) }
                : {}),
            ...(issue.owner ? { owner: clean(issue.owner, 100) } : {}),
        });
    }
    blocking.sort(
        (a, b) =>
            rank[a.severity] - rank[b.severity] ||
            Number(b.reproduced) - Number(a.reproduced),
    );
    const counts = { verified, reproduced, notVerified, recheck };
    const concerns = [
        ...(input.concerns ?? []),
        ...(recheckAtFailOn
            ? [
                  {
                      code: 'findings-to-recheck' as const,
                      count: recheckAtFailOn,
                      note: CONCERN_NOTES['findings-to-recheck'],
                  },
              ]
            : []),
    ];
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
    const st = input.scan.staleness;
    if (st && (st.olderThanMaxAge === true || st.commitMatches === false))
        return {
            ...base,
            result: 'unknown',
            reason: 'stale-scan',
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
