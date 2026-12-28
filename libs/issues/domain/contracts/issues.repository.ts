import { IssueStatus } from '@libs/core/infrastructure/config/types/general/issues.type';
import { LabelType } from '@libs/common/utils/codeManagement/labels';
import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import { IssuesEntity } from '../entities/issues.entity';
import {
    IIssue,
    IIssueAgreement,
    IIssueDismissal,
    IIssueOccurrence,
    IIssueOwner,
} from '../interfaces/issues.interface';
import { IContributingSuggestion } from '../interfaces/kodyIssuesManagement.interface';

export const ISSUES_REPOSITORY_TOKEN = Symbol.for('IssuesRepository');

/**
 * What a security scan did to the issue behind one finding: opened it, found
 * it still open, reopened one a later change had resolved, or left alone one a
 * person dismissed.
 */
/**
 * `merged`: a second finding with the same identity in the same scan (two
 * injections in one function), added to the issue as another occurrence.
 */
export type ScanFindingOutcome =
    'created' | 'still_open' | 'reopened' | 'dismissed' | 'merged';

export type ScanFindingUpsert = Omit<
    IIssue,
    | 'uuid'
    | 'status'
    | 'contributingSuggestions'
    | 'createdAt'
    | 'updatedAt'
    | 'source'
    | 'lastSeenAt'
    | 'resolvedAt'
> & {
    fingerprint: string;
    lastSeenScanId: string;
};

/**
 * One repository, as a scan names it: an id is only unique on its platform
 * and instance (repositoryHost).
 */
export interface ScanRepositoryScope {
    organizationId: string;
    repositoryPlatform: PlatformType;
    repositoryHost: string;
    repositoryId: string;
}

/** An open scan finding with its owner, for the owner's notice. */
export interface NewScanFindingOwner {
    uuid: string;
    filePath: string;
    vulnerabilityClass?: string;
    startLine?: number;
    owner?: IIssueOwner;
    evidence?: {
        verified?: boolean;
        reproduction?: { executed?: boolean; reproduced?: boolean };
        assumption?: string;
    };
}

export interface MarkScanFindingsSeenParams extends ScanRepositoryScope {
    fingerprints: string[];
    scanId: string;
    /**
     * The scan found these again (a fresh finding the dedup folded into
     * them): one resolved since is reopened, as a stored sighting would.
     * Without it, only open findings are marked.
     */
    foundAgain?: boolean;
}

/** An open scan finding whose proof was made at another commit than this scan's. */
export interface ScanFindingProof {
    fingerprint: string;
    provenAt: import('@libs/security-scan/domain/proof-age').CodeStamp;
}

export interface RecordScanFindingsSeenAtParams extends ScanRepositoryScope {
    /** The commit this scan read. */
    commitSha: string;
    /** Per fingerprint, the same files as this scan saw them. */
    seenAt: Record<
        string,
        import('@libs/security-scan/domain/proof-age').CodeStamp
    >;
}

/** A file and a class an open scan finding sits at. */
export interface OpenScanFindingArea {
    filePath: string;
    vulnerabilityClass: string;
}

/**
 * An open scan finding as a later scan compares a fresh one with: the same
 * bug found again keeps this identity, whichever place the new scan's dedup
 * would have kept.
 */
export interface OpenScanFinding extends OpenScanFindingArea {
    fingerprint: string;
    title: string;
    description: string;
    severity: string;
    cwe?: string;
    startLine: number;
    endLine: number;
    attackPath?: { file: string; line: number; note: string }[];
    symbol?: string;
    /** Places folded into this issue: found again, they are this issue. */
    fingerprintAliases?: string[];
    /** The weakness found at each of those places. */
    places?: { fingerprint: string; cwe?: string }[];
    /** Last compared with the other open issues for a shared root cause. */
    consolidatedAt?: string;
    lastSeenAt?: string;
}

/** An open scan finding as the release gate reads it. */
export interface OpenScanFindingVerdict {
    uuid: string;
    title: string;
    severity: string;
    filePath?: string;
    startLine?: number;
    /** The independent check judged it; false or unset: not judged. */
    verified?: boolean;
    /** Its reproduction test ran and reproduced the issue. */
    reproduced?: boolean;
    /** What the finding needs, as the verifier and the auditor wrote it. */
    foothold?: string;
    assumption?: string;
    attackPath?: { file: string; line: number; note: string }[];
    /** The owner's name, from CODEOWNERS or the history. */
    owner?: string;
    /** The code it was checked against, and as a later scan saw it. */
    provenAt?: import('@libs/security-scan/domain/proof-age').CodeStamp;
    seenAt?: import('@libs/security-scan/domain/proof-age').CodeStamp;
}

/** One more place of an issue's root cause, found by a scan. */
export interface AddScanOccurrenceParams extends ScanRepositoryScope {
    /** The issue the place belongs to. */
    holderFingerprint: string;
    occurrence: IIssueOccurrence;
    scanId: string;
}

/** An open issue found to be another's root cause, folded into it. */
export interface FoldScanIssueParams extends ScanRepositoryScope {
    fingerprint: string;
    /** The issue that stays. */
    into: string;
}

export interface ResolveUnseenScanFindingsParams extends ScanRepositoryScope {
    scanId: string;
    /**
     * What this scan examined, class by class. A scan stopped by its budget
     * never looked at the other files, and a lens that failed never looked
     * for its class: an issue there was not "gone", just unseen.
     */
    examined: Array<{ vulnerabilityClass: string; filePaths: string[] }>;
    /**
     * Every file the scanned branch tracks, when the scan read the whole list:
     * an open finding in a file outside it is resolved, the file is gone.
     */
    trackedFiles?: string[];
    /**
     * When this scan started. A finding another scan sighted after it is not
     * resolved by this one, even if their runs overlapped.
     */
    scanStartedAt: string;
}

export interface IIssuesRepository {
    getNativeCollection(): any;

    create(issue: Omit<IIssue, 'uuid'>): Promise<IssuesEntity>;

    findById(uuid: string): Promise<IssuesEntity | null>;
    findOne(filter?: Partial<IIssue>): Promise<IssuesEntity | null>;
    resolveOpenReviewIssues(
        organizationId: string,
        repositoryId: string,
        ids: string[],
    ): Promise<void>;

    findByFileAndStatus(
        organizationId: string,
        repositoryId: string,
        filePath: string | string[],
        status?: IssueStatus,
    ): Promise<IssuesEntity[] | null>;
    find(organizationId: string): Promise<IssuesEntity[]>;
    /**
     * Whether any of the organization's issues changed after `since`: a
     * process holding a list in memory reads it before trusting it, since
     * another process (a worker) may have written in between.
     */
    changedSince(organizationId: string, since: Date): Promise<boolean>;
    findByFilters(filter?: Partial<IIssue>): Promise<IssuesEntity[]>;

    count(filter?: Partial<IIssue>): Promise<number>;

    update(
        issue: IssuesEntity,
        updateData: Partial<IIssue>,
    ): Promise<IssuesEntity | null>;

    updateLabel(uuid: string, label: LabelType): Promise<IssuesEntity | null>;

    updateSeverity(
        uuid: string,
        severity: SeverityLevel,
    ): Promise<IssuesEntity | null>;

    updateStatus(
        uuid: string,
        status: IssueStatus,
    ): Promise<IssuesEntity | null>;

    updateStatusByIds(
        uuids: string[],
        status: IssueStatus,
    ): Promise<IssuesEntity[] | null>;

    addContributingSuggestions(
        uuid: string,
        suggestions: IContributingSuggestion[],
        organizationId: string,
    ): Promise<IssuesEntity | null>;

    upsertScanFinding(finding: ScanFindingUpsert): Promise<{
        issue: IssuesEntity;
        outcome: ScanFindingOutcome;
        /** The review date of a dismissal that passed: the issue was reopened. */
        dismissalLapsed?: { until: string };
    }>;

    /** Null when the issue is no longer dismissed: someone reopened it first. */
    reopenScanIssue(uuid: string): Promise<IssuesEntity | null>;

    agreeScanIssue(uuid: string, agreement: IIssueAgreement): Promise<void>;

    withdrawScanIssueAgreement(uuid: string, userId: string): Promise<void>;

    dismissScanIssue(
        uuid: string,
        dismissal: IIssueDismissal,
    ): Promise<IssuesEntity | null>;

    /**
     * Where the repository's open scan findings sit. A scan reads these again
     * even when nothing there draws the pattern scan any more: a fix that
     * removed the dangerous operation is how a finding gets resolved.
     */
    findOpenScanFindingAreas(
        params: ScanRepositoryScope,
    ): Promise<OpenScanFindingArea[]>;

    /** The repository's open scan findings, with what identifies each. */
    findOpenScanFindings(
        params: ScanRepositoryScope,
    ): Promise<OpenScanFinding[]>;

    /**
     * The repository's open scan findings first reported since `since`, with
     * their owner and what their readiness tier reads: who to tell, and how.
     */
    findNewScanFindingOwners(
        params: ScanRepositoryScope & { since: string },
    ): Promise<NewScanFindingOwner[]>;

    /** The repository's open scan findings, with whether each was verified. */
    findOpenScanFindingVerdicts(
        params: ScanRepositoryScope,
    ): Promise<OpenScanFindingVerdict[]>;

    /**
     * Marks the repository's open scan findings with these fingerprints as
     * seen by this scan. A scan that carries on an earlier one's plan holds
     * its findings without reading their areas again: they are this scan's
     * sightings too, and not resolved as unseen.
     */
    markScanFindingsSeen(params: MarkScanFindingsSeenParams): Promise<{
        sighted: number;
        reopened: number;
    }>;

    resolveUnseenScanFindings(
        params: ResolveUnseenScanFindingsParams,
    ): Promise<number>;

    /**
     * The repository's open scan findings whose proof recorded the code it
     * was made on, at a commit other than `commitSha`.
     */
    findScanFindingProofsBefore(
        params: ScanRepositoryScope & { commitSha: string },
    ): Promise<ScanFindingProof[]>;

    /**
     * Records the files of these findings as this scan saw them, on issues
     * whose proof is from another commit: a changed blob shows the proof as
     * from an older version of the code.
     */
    recordScanFindingsSeenAt(
        params: RecordScanFindingsSeenAtParams,
    ): Promise<void>;

    /**
     * Records a place of the same root cause on the issue that holds it, and
     * that the scan saw the issue there. Null when no such issue exists.
     */
    addScanFindingOccurrence(
        params: AddScanOccurrenceParams,
    ): Promise<{ issue: IssuesEntity; outcome: ScanFindingOutcome } | null>;

    /**
     * Folds an open issue into the one it shares a root cause with: its place
     * becomes an occurrence there, and it is dismissed as a duplicate.
     */
    foldScanIssueInto(params: FoldScanIssueParams): Promise<boolean>;

    /** Records that these issues were compared with the others just now. */
    markScanIssuesConsolidated(
        params: ScanRepositoryScope & { fingerprints: string[]; at: string },
    ): Promise<void>;
}
