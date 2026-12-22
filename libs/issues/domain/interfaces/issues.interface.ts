import { IssueStatus } from '@libs/core/infrastructure/config/types/general/issues.type';
import { LabelType } from '@libs/common/utils/codeManagement/labels';
import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';
import {
    IContributingSuggestion,
    IRepositoryToIssues,
} from '@libs/issues/domain/interfaces/kodyIssuesManagement.interface';

/**
 * Where an issue came from. Absent on every issue written before the security
 * scan existed, which all came from closed pull requests.
 */
export enum IssueSource {
    CODE_REVIEW = 'code_review',
    SECURITY_SCAN = 'security_scan',
}

export interface IIssueOwner {
    gitId: string;
    username: string;
    email?: string;
    /** How the owner was decided; absent = the PR author (the only way before the scan). */
    origin?: 'pr_author' | 'codeowners' | 'last_author';
}

export interface IIssueReproduction {
    /** Repository-relative path the test was written to. */
    path: string;
    content: string;
    command: string;
    /** False when the sandbox could not run code (self-hosted without E2B). */
    executed: boolean;
    exitCode?: number;
    /** True only when the test ran and its result shows the vulnerability. */
    reproduced?: boolean;
    /**
     * It ran but could not exercise the code (a dependency it could not
     * install offline, a missing runner): no verdict either way.
     */
    inconclusive?: boolean;
    output?: string;
}

export interface IIssueFixCheck {
    number: number;
    url: string;
    sha: string;
    at: string;
    model: string;
    verdict: 'confirmed' | 'not_confirmed' | 'not_checked';
    /** A closed code; see FixCheckCode in the security scan. */
    code?: string;
    reason?: string;
    places: {
        file: string;
        line: number;
        verdict: 'confirmed' | 'not_confirmed' | 'untouched' | 'not_checked';
        role?: 'primary' | 'occurrence' | 'path';
        code?: string;
        reason?: string;
        quote?: string;
    }[];
    readers?: {
        untouched: number;
        sample: { file: string; line: number }[];
    };
}

export interface IIssueEvidence {
    attackPath: {
        file: string;
        line: number;
        note: string;
        /** See checkSteps in the security scan's finding-path. */
        located?: 'exact' | 'near' | 'unlocated';
    }[];
    reproduction?: IIssueReproduction;
    /**
     * The deployment or configuration fact the finding depends on, when the
     * scan's verifier could not read it in the code.
     */
    assumption?: string;
    /**
     * What an attacker must already have or control for the finding to work,
     * in one sentence, when the scan's verifier said.
     */
    foothold?: string;
    /** The scan's short text: what can happen, what to check, how to fix. */
    summary?: import('@libs/security-scan/domain/security-scan.types').FindingSummary;
    /**
     * Whether the scan's independent check judged the finding: false when it
     * could not, and the finding was kept as first reported.
     */
    verified?: boolean;
    /** Who else reads what the fix would change; see `ReaderCheck`. */
    readerCheck?: import('../reader-check').ReaderCheck;
    /**
     * The commit and file blobs the finding was checked against when it was
     * stored. Unset on findings from before it was recorded.
     */
    provenAt?: import('@libs/security-scan/domain/proof-age').CodeStamp;
    /**
     * The same files as the last scan that saw the finding without storing
     * it again (no fresh check) found them: a changed blob means the proof
     * is from an older version of the code. See proofOutdated.
     */
    seenAt?: import('@libs/security-scan/domain/proof-age').CodeStamp;
}

export interface IIssue {
    uuid?: string;
    title: string;
    description: string;
    filePath: string;
    language: string;
    label: LabelType;
    severity: SeverityLevel;
    contributingSuggestions: IContributingSuggestion[];
    repository: IRepositoryToIssues;
    organizationId: string;
    age?: string;
    status?: IssueStatus;
    createdAt: string;
    updatedAt: string;
    prNumbers?: string[];
    owner?: IIssueOwner;
    reporter?: {
        gitId: string;
        username: string;
    };
    source?: IssueSource;
    /**
     * Stable identity of a security-scan finding across scans (see
     * computeScanFingerprint). Never set on code-review issues.
     */
    fingerprint?: string;
    cwe?: string;
    vulnerabilityClass?: string;
    /** The function or method that holds the vulnerable operation. */
    symbol?: string;
    startLine?: number;
    endLine?: number;
    evidence?: IIssueEvidence;
    lastSeenScanId?: string;
    /**
     * The commit the scan that last saw it read: the issue's lines and its
     * link point there, whatever branch was scanned.
     */
    lastSeenCommitSha?: string;
    candidateFixes?: { number: number; url: string }[];
    verifiedFixes?: {
        number: number;
        url: string;
        sha: string;
        at: string;
        /** What closed it: the quoted added lines. Older entries lack them. */
        evidence?: { file: string; line: number; quote: string }[];
        model?: string;
    }[];
    /** The last five fix checks of merged PRs, whatever their verdict. */
    fixChecks?: IIssueFixCheck[];
    lastSeenAt?: string;
    resolvedAt?: string;
    consecutiveScanMisses?: number;
    /** Why a person dismissed a security-scan finding, and when it comes back. */
    dismissal?: IIssueDismissal;
    /** Who said a security-scan finding makes sense. One entry per person. */
    agreements?: IIssueAgreement[];
    lastMissedScanId?: string;
    /**
     * Other places of the same root cause a scan folded into this issue: the
     * route, the handler and the query of one missing check, or the same
     * unsafe setting repeated. One fix, one issue.
     */
    occurrences?: IIssueOccurrence[];
    /**
     * The severity of the issue's own finding, without its occurrences:
     * `severity` is the worst of this and theirs, so a place that leaves
     * takes its severity with it.
     */
    ownSeverity?: SeverityLevel;
    /**
     * The identities of those places: a scan that finds one again sights
     * this issue instead of opening another.
     */
    fingerprintAliases?: string[];
    /**
     * Set on an issue a scan found to be another issue's root cause and
     * folded into it: the fingerprint of the issue that holds it now.
     */
    duplicateOf?: string;
    /** When this issue was last compared with the others for a shared root cause. */
    consolidatedAt?: string;
}

export interface IIssueOccurrence {
    fingerprint: string;
    title: string;
    cwe?: string;
    filePath: string;
    startLine: number;
    endLine: number;
    symbol?: string;
    severity?: string;
    vulnerabilityClass?: string;
    lastSeenScanId?: string;
    /** When a scan last saw this place: a scan that started later prunes it. */
    lastSeenAt?: string;
}

/**
 * A person's thumbs up on a security-scan finding: it stays open. Flat,
 * because Mongoose turns a dotted key inside `$pull` into an exact match.
 */
export interface IIssueAgreement {
    userId: string;
    email?: string;
    at: string;
}

/** The decision behind a dismissed security-scan finding (also in the decision log). */
export interface IIssueDismissal {
    category:
        | 'false-positive'
        | 'accepted-risk'
        | 'will-not-fix'
        | 'mitigated-elsewhere';
    /** Always there for an accepted risk; a comment otherwise. */
    reason?: string;
    /** The review date: after it a scan that sees the finding reopens it. */
    until?: string;
    by: { userId?: string; email?: string } | 'system';
    at: string;
}
