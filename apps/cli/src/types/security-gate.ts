/** The deep scan release gate's answer (GET /cli/security-gate). */
export type SecurityGateResult = 'pass' | 'fail' | 'unknown';

export type SecurityGateSeverity = 'critical' | 'high' | 'medium' | 'low';

export const SECURITY_GATE_SEVERITIES: readonly SecurityGateSeverity[] = [
    'critical',
    'high',
    'medium',
    'low',
];

export interface SecurityGateAnswer {
    result: SecurityGateResult;
    /** Open set: a newer API may add values. */
    reason: string;
    failOn?: string;
    repository?: { id?: string; name?: string; fullName?: string };
    blocking: Array<{
        uuid?: string;
        title: string;
        severity: string;
        filePath?: string;
        startLine?: number;
        /** What it needs, one line ("Needs: ..."); absent from older servers. */
        needs?: string;
        /** What must already hold for it to be reachable; absent from older servers. */
        precondition?: string;
        touches?: number;
        owner?: string;
    }>;
    concerns?: Array<{ code: string; count?: number; note: string }>;
    scan?: {
        id?: string;
        status?: string;
        finishedAt?: string;
        ageSeconds?: number;
        commitSha?: string;
        partial?: boolean;
        partialCause?: string;
        coverage?: { read: number; total: number; filesBeyondPlan?: number };
        staleness?: {
            olderThanMaxAge?: boolean;
            commitMatches?: boolean;
            ageSeconds?: number;
        };
    };
}

export interface SecurityGateQuery {
    repository: string;
    failOn?: string;
    commit?: string;
    maxAge?: string;
}
