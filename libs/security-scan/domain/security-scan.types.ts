import type { VulnClass } from './surface/surface.types';
import type { SecurityScanMode } from './coverage-ledger';

export enum SecurityScanStatus {
    QUEUED = 'queued',
    RUNNING = 'running',
    /** Every unit was examined. */
    COMPLETED = 'completed',
    /** Stopped before the end because the spend cap was reached. */
    STOPPED_BY_BUDGET = 'stopped_by_budget',
    FAILED = 'failed',
    /** Stopped by the user before it finished. */
    CANCELLED = 'cancelled',
}

/**
 * What the customer agreed to spend on one scan. USD when the model has a
 * known price; tokens otherwise (an `openai_compatible` model nobody priced).
 */
export interface SecurityScanBudget {
    maxUsd?: number;
    maxTokens?: number;
}

export interface SecurityScanSpend {
    usd: number;
    inputTokens: number;
    outputTokens: number;
    requests: number;
}

/**
 * One piece of the repository the lenses examine together: a file the map
 * marked as reachable from outside or holding a dangerous operation, plus the
 * files the map tied to it.
 */
export interface ScanUnit {
    id: string;
    /** The file the unit is about; findings may land in `relatedFiles` too. */
    file: string;
    relatedFiles: string[];
    language: string;
    classes: VulnClass[];
    /** Higher runs first; the budget may never reach the tail. */
    priority: number;
    /** Why the map picked it: the heuristic hits, or the model's note. */
    reasons: string[];
}

export type ScanUnitState = 'pending' | 'done' | 'failed' | 'skipped_budget';

export interface ScanUnitProgress {
    unitId: string;
    state: ScanUnitState;
    findings: number;
    /** Findings the independent check refuted in this unit: not reported. */
    refuted?: number;
    error?: string;
    /**
     * On a unit a slice left pending: the classes whose lens already ended,
     * and of those, the ones read to the end. The next slice runs only the
     * rest, so a unit longer than a slice still gets through.
     */
    lensesRun?: VulnClass[];
    lensesExamined?: VulnClass[];
    /**
     * On a unit carried from an earlier scan of the same commit that its
     * limit stopped halfway: the classes that scan read to the end. They do
     * not run again and they complete the unit, but this scan did not read
     * them: they resolve nothing.
     */
    lensesInherited?: VulnClass[];
    /** Files fully read by each class, recorded with this unit. */
    examinedByClass?: ScanExaminedClass[];
}

export interface SecurityScanOutcomeCounts {
    created: number;
    stillOpen: number;
    reopened: number;
    dismissed: number;
    resolved: number;
    /** Findings the independent check refuted: never reported. */
    refuted?: number;
    /** Open issues folded into another one with the same root cause. */
    consolidated?: number;
}

/** The files a lens of one class read to the end. */
export interface ScanExaminedClass {
    vulnerabilityClass: VulnClass;
    filePaths: string[];
}

export interface SecurityScanCoverage {
    /** Files at least one lens examined in this scan. */
    examinedFiles: string[];
    /**
     * Per class, what this scan examined: only these findings may be
     * resolved for not being seen again. Absent on scans before it existed.
     */
    examinedByClass?: ScanExaminedClass[];
    /**
     * A carried-on plan's finished areas, read by the scan that finished
     * them at this same commit: this scan does not read them again, yet
     * resolves what they no longer hold.
     */
    inheritedExaminedByClass?: ScanExaminedClass[];
    unitsTotal: number;
    unitsDone: number;
    unitsFailed: number;
    unitsSkippedByBudget: number;
    /**
     * Files not read in full with at least one finished check; see
     * unitsPartlyRead. Absent on scans before it existed.
     */
    unitsPartly?: number;
    /** Checks done and planned (one file for one type); see checksOf. */
    checksDone?: number;
    checksPlanned?: number;
    /** Languages the repository holds and how the map handled them. */
    languages: string[];
    /**
     * What the plan could not hold, so a completed scan is not read as full
     * coverage: languages whose pattern search failed, and candidate files
     * past the plan's limit.
     */
    mapFailedLanguages?: string[];
    filesBeyondPlan?: number;
    /**
     * Incremental scans: candidate files left out because what an earlier
     * scan concluded about them still holds (nothing they read changed).
     */
    unchangedFiles?: number;
    /**
     * Files left out because they mark themselves generated (a comment in
     * their first lines), at most 200 by path and the count in all.
     */
    notAppCode?: string[];
    notAppCodeTotal?: number;
    /**
     * Areas of the plan this scan did not read to the end, by name (at most
     * MAX_NOT_EXAMINED) and in all: what a clean result does not cover.
     */
    notExamined?: import('./coverage-gaps').ScanNotExamined[];
    notExaminedTotal?: number;
    /** How far the scan read each class it planned; see classCoverage. */
    byClass?: import('./coverage-gaps').ClassCoverage[];
    /**
     * What the plan's size and the spending limit buy, made when the plan
     * was: shown before and during the scan, and set against what it did.
     * Absent on scans before it existed.
     */
    forecast?: import('./plan-forecast').PlanForecast;
    /** At which step each lens ended and each finding appeared; see lens-trace. */
    lensTrace?: import('./lens-trace').ScanLensTrace;
}

/** A scan as the report views read it: no working state, no data manifest. */
export type SecurityScanReportView = Omit<
    SecurityScanRecord,
    'units' | 'progress' | 'dataManifest'
>;

export interface SecurityScanRecord {
    uuid: string;
    organizationId: string;
    teamId: string;
    repository: {
        id: string;
        name: string;
        fullName: string;
        platform: string;
        /**
         * The Git instance (repositoryHost of its URL): an id is only unique
         * on its platform's instance. Empty when the URL is unknown.
         */
        host: string;
        defaultBranch: string;
    };
    status: SecurityScanStatus;
    budget: SecurityScanBudget;
    spend: SecurityScanSpend;
    /**
     * The most the scan may have been billed: raised before each request
     * leaves, and set when a slice hands the scan on (requests it gave up on
     * still in flight at their reservation). A slice starts from it when it
     * is more than the spend: the one before ended with requests in flight.
     */
    committedSpend?: SecurityScanSpend;
    /** The commit scanned; set once the sandbox has the repository. */
    commitSha?: string;
    /**
     * The commit an inherited plan was made at, on a scan that carries on
     * where an earlier one stopped: dropped if the branch has moved since.
     */
    planCommitSha?: string;
    units: ScanUnit[];
    progress: ScanUnitProgress[];
    /** What the scan reported so far, so a continuation does not report it again. */
    reported?: ScanReportedFinding[];
    coverage?: SecurityScanCoverage;
    outcome?: SecurityScanOutcomeCounts;
    /** What the independent check set aside, and why: shown, never read back. */
    refutedFindings?: import('./refuted-findings').RefutedRecord[];
    /** What its application report could not read; kept beside it for lists. */
    readGaps?: import('./read-gaps').ReadGap[];
    /**
     * Set on what a reader gets (never stored): the scan has an application
     * report, even when the list leaves its content out.
     */
    hasReport?: true;
    /** Model the scan ran on, as `provider:model`. */
    modelName?: string;
    /**
     * The model the person picked for this scan (a model of the org's BYOK
     * config); the deep scan routing's when unset.
     */
    modelId?: string;
    /**
     * `incremental` skips what earlier scans concluded and still holds;
     * `full` reads everything again. Scans before it existed are `full`.
     */
    mode?: SecurityScanMode;
    /** The schedule that started it, when a schedule did. */
    scheduleId?: string;
    includeLinkedRepositories?: boolean;
    /**
     * What reached the model provider: paths and byte counts, never file
     * text. Absent on scans before it existed.
     */
    dataManifest?: import('./data-manifest').DataManifest;
    instructionReview?:
        | {
              summary: string;
              limitations: string;
              policies?: {
                  index: number;
                  summary: string;
                  limitations: string;
                  evidence: { label: string; source: string }[];
              }[];
              sources?: string[];
              partial?: boolean;
          }
        | { skipped: 'budget' | 'unavailable' };
    businessPolicies?: string[];
    customInstructions?: string;
    contextProfile?: string;
    analyses?: import('../domain/scan-analyses').Analysis[];
    applicationReport?: import('../domain/application-report').ApplicationReport;
    /**
     * Each cloud account's outcome, written as the read records it so a
     * running scan can show a failure at once. Returned for active scans
     * only; the report holds the final answer. Account data.
     */
    cloudProgress?: CloudAccountProgress[];
    contractReport?: import('./service-contracts').ContractReport;
    requestedBy?: { userId?: string; email?: string };
    error?: string;
    startedAt?: string;
    finishedAt?: string;
    createdAt: string;
    updatedAt: string;
}

/**
 * A finding the engine confirmed, before it becomes a Kody Issue. Independent
 * of persistence so the eval scores exactly what production would store.
 */
export interface ScanFinding {
    unitId: string;
    /**
     * The fingerprint of an open issue of an earlier scan this finding is
     * found again as: stored under it, so the issue keeps its identity and
     * takes this scan's code, lines, evidence and owner.
     */
    storedAs?: string;
    /**
     * The identity of the issue this finding is one more place of: the same
     * root cause, reached or repeated elsewhere. Stored as an occurrence on
     * that issue, never as an issue of its own nor over its body.
     */
    occurrenceOf?: string;
    vulnerabilityClass: VulnClass;
    cwe?: string;
    title: string;
    description: string;
    severity: 'critical' | 'high' | 'medium' | 'low';
    filePath: string;
    startLine: number;
    endLine: number;
    language: string;
    symbol?: string;
    attackPath: {
        file: string;
        line: number;
        note: string;
        /** Where the note's code was found: see checkSteps. Unset on older findings. */
        located?: 'exact' | 'near' | 'unlocated';
    }[];
    suggestedFix?: string;
    /** One setting the whole application shares, not this place's own bug. */
    appWide?: boolean;
    /**
     * The deployment or configuration fact the verdict depends on, when the
     * verifier could not read it in the code.
     */
    assumption?: string;
    /**
     * What an attacker must already have or control for this to work, in one
     * sentence (cleaned, at most 200 characters). Unset on findings from
     * before it was asked, and when the verifier gave none.
     */
    foothold?: string;
    /** The short text the issue opens with. Unset when none was written. */
    summary?: FindingSummary;
    /**
     * Whether the independent check judged it: false when its run failed or
     * ended without a verdict and the finding was kept as the lens reported
     * it. Unset on findings from before it was recorded.
     */
    verified?: boolean;
    /**
     * Who else reads what the fix would change, found by a literal search of
     * the source at the scanned commit. Unset on findings from before it, on
     * low severity, and when the search could not run.
     */
    readerCheck?: import('@libs/issues/domain/reader-check').ReaderCheck;
    /**
     * The commit and the blobs of its file and attack-path files it was
     * checked against. Unset when git could not list the checkout.
     */
    provenAt?: import('./proof-age').CodeStamp;
    reproduction?: {
        path: string;
        content: string;
        command: string;
        executed: boolean;
        exitCode?: number;
        reproduced?: boolean;
        /**
         * It ran but could not exercise the code: a dependency it could not
         * install offline, a runner the sandbox lacks. No verdict either way.
         */
        inconclusive?: boolean;
        output?: string;
    };
}

/** One plain sentence each, written after the check: see finding-summary.ts. */
export interface FindingSummary {
    /** Who can do what, and to whose data or money. */
    impact?: string;
    /** When it is a problem, for a finding that depends on something: "Only if ...". */
    condition?: string;
    fix?: string;
}

/** The part of a reported finding the dedup compares a new one against. */
export type ScanReportedFinding = Pick<
    ScanFinding,
    | 'vulnerabilityClass'
    | 'cwe'
    | 'title'
    | 'description'
    | 'severity'
    | 'filePath'
    | 'startLine'
    | 'endLine'
> &
    Partial<
        Pick<
            ScanFinding,
            'attackPath' | 'symbol' | 'verified' | 'assumption' | 'foothold'
        >
    > & {
        /** The issue it was stored as: a scan carrying it on sights it too. */
        fingerprint?: string;
        /**
         * This place's own rating, when the issue's severity (the worst of
         * its places) is higher. Absent on rows stored before it.
         */
        ownSeverity?: ScanFinding['severity'];
        /**
         * The identities of the places folded into this issue as occurrences:
         * a finding found again at one of them is that occurrence again.
         */
        fingerprintAliases?: string[];
        /** The weakness found at each of those places. */
        places?: { fingerprint: string; cwe?: string }[];
    };

/** One cloud account's outcome while its scan runs. */
export interface CloudAccountProgress {
    connectionId: string;
    name: string;
    status: 'read' | 'partial' | 'failed';
    cause?: import('./cloud-sign-in').AccountCause;
    stage?: 'kodus' | 'aws';
    error?: string;
    at: string;
}
