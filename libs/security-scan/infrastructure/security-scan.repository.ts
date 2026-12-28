import type { AgentEntry } from '../domain/agent-inventory';
import { ScanNotifications } from '../application/scan-notifications';
import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import {
    CloudAccountProgress,
    ScanReportedFinding,
    ScanUnitProgress,
    SecurityScanRecord,
    SecurityScanSpend,
    SecurityScanStatus,
} from '../domain/security-scan.types';

import { SecurityScanModel } from './security-scan.model';
import { SecurityScanCoverageModel } from './security-scan-coverage.model';
import { CLOUD_TARGET_PLATFORM } from '../domain/cloud-target';
import type { CoverageEntry } from '../domain/coverage-ledger';
import type { CountedReport } from '../domain/report-changes';
import { readGaps } from '../domain/read-gaps';
import { storedGateGaps } from '../domain/release-gate';
import type { VulnClass } from '../domain/surface/surface.types';

export const SECURITY_SCAN_REPOSITORY_TOKEN = Symbol.for(
    'SecurityScanRepository',
);

export type NewSecurityScan = Omit<
    SecurityScanRecord,
    'uuid' | 'createdAt' | 'updatedAt'
>;

export type ContextEvidence = {
    uuid: string;
    finishedAt?: string;
    commitSha?: string;
    analyses?: string[];
    readGaps: string[];
    liveKeys: number;
    agentHigh: number;
    failedAccounts: number;
    /** False when no finished scan listed the packages. */
    packagesRead: boolean;
};

/** One earlier scan's agents, for the since-last-scan comparison. */
export type AgentHistoryEntry = {
    scanId: string;
    at: string;
    /** Absent when the scan recorded no agents for the repository. */
    agents?: AgentEntry[];
    /** The scan did not include Infrastructure, which reads them. */
    notSelected?: true;
    /** Agent files were not all read, or the list was cut. */
    incomplete: boolean;
    /** The scanner that read them; 1 when the scan stored no version. */
    scanner: number;
    /** Classes it found more files of than it read. */
    capped: string[];
    /** Agent files found and read per class; absent on scans before it. */
    coverage?: Record<string, { found: number; read: number }>;
    /** The list was cut or a file did not parse, whatever the coverage says. */
    cut?: boolean;
};

const REPORT_COUNT_FIELDS = {
    'createdAt': 1,
    'analyses': 1,
    'applicationReport.catalog': 1,
    'applicationReport.sources.repository': 1,
    'applicationReport.sources.partial': 1,
    'applicationReport.sources.partialCauses': 1,
    'applicationReport.sources.secretRisks.severity': 1,
    'applicationReport.sources.secretRisks.alsoIn': 1,
    'applicationReport.sources.secretsMore': 1,
    'applicationReport.sources.secretsUnread': 1,
    'applicationReport.sources.advisoriesChecked': 1,
    'applicationReport.sources.packages.advisories': 1,
    'applicationReport.sources.containerRisks.rule': 1,
    'applicationReport.sources.agentRisks.severity': 1,
    'applicationReport.sources.agentsMore': 1,
    'applicationReport.sources.agentsIncomplete': 1,
    'applicationReport.sources.agentsScanner': 1,
    'applicationReport.sources.sensitiveFiles.kind': 1,
    'applicationReport.sources.sensitiveFilesMore': 1,
    'applicationReport.accounts.connectionId': 1,
    'applicationReport.accounts.name': 1,
    'applicationReport.accounts.status': 1,
    'applicationReport.accounts.total': 1,
    'applicationReport.accounts.severeLeftOut': 1,
    'applicationReport.accounts.modules': 1,
    'applicationReport.accounts.coverage.buckets.notRead': 1,
    'applicationReport.accounts.coverage.threats.incomplete': 1,
    'applicationReport.accounts.coverage.instances.notRead': 1,
    'applicationReport.accounts.coverage.network.notRead': 1,
    'applicationReport.accounts.coverage.access.notRead': 1,
    'applicationReport.accounts.findings.module': 1,
    'applicationReport.accounts.findings.severity': 1,
    'applicationReport.accounts.findings.kind': 1,
    'applicationReport.accounts.findings.title': 1,
    'applicationReport.accounts.findings.resource': 1,
};

/** A fixed projection: no caller input ever reaches it. */
export const REPORT_ONLY_EXCLUDED = Object.freeze({
    units: 0,
    progress: 0,
    dataManifest: 0,
} as const);

export interface ISecurityScanRepository {
    create(scan: NewSecurityScan): Promise<SecurityScanRecord>;
    /**
     * `reportOnly` leaves out the run's working state (units, progress) and
     * the data manifest: the bulk of the document, read by no report view.
     */
    findById(
        uuid: string,
        options?: { reportOnly?: boolean },
    ): Promise<SecurityScanRecord | null>;
    /**
     * `appendReported` is pushed onto `reported` in the same write. With a
     * `guard`, the write lands only while it holds (null otherwise): a status
     * change never overwrites one another process made in between, and a job
     * that lost the scan (timed out, its claim taken) writes nothing.
     */
    update(
        uuid: string,
        changes: Partial<NewSecurityScan>,
        appendReported?: ScanReportedFinding[],
        guard?: ScanWriteGuard,
    ): Promise<SecurityScanRecord | null>;
    /**
     * Makes `jobId` the one job running the scan while it is active and no
     * other job holds a live claim. Null when it cannot.
     */
    claim(
        uuid: string,
        jobId: string,
        leaseMs: number,
    ): Promise<SecurityScanRecord | null>;
    /**
     * Raises the scan's committed spend to at least `committed`, field by
     * field, while `ownedBy` runs it; throws when it no longer does. With
     * `spent`, what the scan has really spent so far moves up too, so a
     * screen that follows it does not stay at zero until an area ends.
     */
    raiseCommittedSpend(
        uuid: string,
        committed: SecurityScanSpend,
        ownedBy: string,
        spent?: SecurityScanSpend,
    ): Promise<void>;
    /**
     * Records one area's progress in place of its earlier entry (a pending
     * one is removed), without reading or rewriting the rest of the scan.
     * False when nothing matched: the scan is no longer running, or no
     * longer run by `ownedBy`.
     */
    recordUnit(
        uuid: string,
        progress: ScanUnitProgress,
        changes: Partial<NewSecurityScan>,
        appendReported?: ScanReportedFinding[],
        /** Lands only while this job holds the scan. */
        ownedBy?: string,
    ): Promise<boolean>;
    findRecent(
        organizationId: string,
        repositories: ScanRepositoryKey[] | undefined,
        limit: number,
        /** Only this repository's, within `repositories`. */
        only?: RepositorySelection,
        /** With the scans of the team's cloud accounts, made without a repository. */
        cloudAccounts?: boolean,
    ): Promise<SecurityScanRecord[]>;
    /** Every repository a scan ran on, by its latest scan's name. */
    findScannedRepositories(
        organizationId: string,
        repositories: ScanRepositoryKey[] | undefined,
        cloudAccounts?: boolean,
    ): Promise<ScannedRepository[]>;
    /**
     * The repository's latest scan that finished reading code (completed or
     * stopped at the budget, with the code analysis or none named), newest
     * finish first, with findRecent's projection. Null when none.
     */
    findLatestCodeScan(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<SecurityScanRecord | null>;
    /**
     * The latest completed scan of the repository with an application
     * report, reduced to what the release gate counts (projection: the
     * report itself is not loaded). Null when none.
     */
    findLatestContextEvidence(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<ContextEvidence | null>;
    /** A scan of this repository that has not finished yet, if any. */
    findActive(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<SecurityScanRecord | null>;
    /** The repository's last scan, with its plan, progress and findings. */
    findLatest(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<SecurityScanRecord | null>;
    /**
     * The agents the last earlier scan of this repository recorded for it,
     * among its 20 scans before `before`; null when none recorded any.
     */
    findPreviousAgents(
        organizationId: string,
        repository: ScanRepositoryKey,
        before: string,
        excludeId: string,
    ): Promise<{
        scanId: string;
        at: string;
        agents: AgentEntry[];
        incomplete: boolean;
    } | null>;
    /**
     * The last completed scan of the repository before `before` that kept an
     * application report: only the parts report-changes.ts counts.
     */
    findPreviousReport(
        organizationId: string,
        repository: ScanRepositoryKey,
        before: string,
        excludeId: string,
    ): Promise<{
        scanId: string;
        at: string;
        analyses?: string[];
        report: CountedReport;
    } | null>;
    /**
     * Up to `limit` completed scans of the repository created before
     * `before`, newest first, with the same parts as findPreviousReport:
     * the look-back for an area the baseline did not read in full.
     */
    findEarlierReports(
        organizationId: string,
        repository: ScanRepositoryKey,
        before: string,
        limit: number,
    ): Promise<
        {
            scanId: string;
            at: string;
            analyses?: string[];
            report: CountedReport;
        }[]
    >;
    /**
     * The agents of the completed scans of the repository from `from`
     * (inclusive) backwards, newest first, at most `limit`, `excludeId`
     * left out. A scan that recorded none has no `agents`.
     */
    findAgentHistory(
        organizationId: string,
        repository: ScanRepositoryKey,
        from: string,
        excludeId: string,
        limit: number,
    ): Promise<AgentHistoryEntry[]>;
    /** How many scans of the organization are queued or running. */
    countActive(organizationId: string): Promise<number>;
    /** The organization's oldest queued or running scans, at most `limit`. */
    findOldestActiveIds(
        organizationId: string,
        limit: number,
    ): Promise<string[]>;
    /**
     * Marks as failed the organization's scans nothing has touched for their
     * state's window: the worker running them stopped, or the job waiting for
     * one was lost. Returns how many.
     */
    failStale(organizationId: string, after: StaleScanWindows): Promise<number>;
    /**
     * Queued scans of every organization no job holds, untouched for
     * `quietForMs`, oldest first, at most `limit`: the ones whose next job
     * may never come.
     */
    findUnclaimedQueued(
        quietForMs: number,
        limit: number,
    ): Promise<UnclaimedQueuedScan[]>;
    /**
     * Fails a scan found by findUnclaimedQueued, in one write that checks it
     * is still queued, held by no live job and untouched for `quietForMs`:
     * a job that claimed it, or a hand-off that queued it again, since it
     * was read leaves it as it is. Its spend and what it reported stay.
     * Returns whether it was failed.
     */
    failUnclaimedQueued(
        uuid: string,
        quietForMs: number,
        error: string,
    ): Promise<boolean>;
    /**
     * Records that the scan's next job was seen unstarted with nothing
     * waiting in the queue, under the same check as failUnclaimedQueued,
     * without moving the scan's `updatedAt`. Returns whether it was written.
     */
    markUnstartedJobSeen(
        uuid: string,
        jobId: string,
        quietForMs: number,
    ): Promise<boolean>;
    /** Forgets that sighting: the job was seen waiting or started since. */
    clearUnstartedJobSeen(uuid: string): Promise<void>;
    /**
     * Writes one cloud account's outcome to the active scan as the read
     * records it, replacing the entry of the same connection. A scan that
     * ended keeps what its report says: nothing is written to it.
     */
    recordCloudAccount(
        uuid: string,
        /** The job that must hold the scan: one that lost it writes nothing. */
        ownedBy: string,
        entry: CloudAccountProgress,
    ): Promise<void>;
    /** What earlier scans concluded about the repository, per file and class. */
    findCoverage(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<CoverageEntry[]>;
    /** Records the conclusions a scan reached, each replacing the one before. */
    recordCoverage(
        organizationId: string,
        repository: ScanRepositoryKey,
        entries: CoverageEntry[],
    ): Promise<void>;
}

export type ScanWriteGuard = {
    /** The states the scan must be in. */
    statuses?: SecurityScanStatus[];
    /** The job that must hold the scan. */
    ownedBy?: string;
    /** With `ownedBy`: a scan no job holds counts too. */
    orUnowned?: boolean;
};

function guardFilter(guard?: ScanWriteGuard): Record<string, unknown> {
    if (!guard) return {};
    return {
        ...(guard.statuses ? { status: { $in: guard.statuses } } : {}),
        ...(guard.ownedBy
            ? guard.orUnowned
                ? {
                      $or: [
                          { runningJobId: guard.ownedBy },
                          { runningJobId: { $exists: false } },
                          { runningJobId: null },
                      ],
                  }
                : { runningJobId: guard.ownedBy }
            : {}),
    };
}

export type StaleScanWindows = {
    /** A running scan writes after every unit. */
    runningMs: number;
    /** A queued scan waits for a worker, as long as the queue's backlog. */
    queuedMs: number;
};

const ACTIVE = [SecurityScanStatus.QUEUED, SecurityScanStatus.RUNNING];

export type UnclaimedQueuedScan = {
    uuid: string;
    organizationId: string;
    /** When the scan last changed: queued, or handed to its next job. */
    updatedAt: Date;
    unstartedJobSeen?: { jobId: string; at: Date };
};

/**
 * Queued, held by no live job, untouched for `quietForMs`. A queued scan
 * normally has no holder (the hand-off unsets it); an expired lease counts
 * as none, a live one never does.
 */
function unclaimedQueuedFilter(quietForMs: number, now: Date) {
    return {
        status: SecurityScanStatus.QUEUED,
        // Every queued scan has one: the partial index on it holds only
        // the active scans, so the cross-organization read stays small.
        activeKey: { $exists: true },
        updatedAt: { $lt: new Date(now.getTime() - quietForMs) },
        $or: [
            { runningJobId: { $exists: false } },
            { runningJobId: null },
            { runningJobId: '' },
            { leaseExpiresAt: { $lt: now } },
        ],
    };
}

/**
 * A repository within an organization: its platform, the instance of it
 * (repositoryHost) and its id there. An id is only unique on its platform's
 * instance: one organization can hold a GitHub repository and a GitLab
 * project with the same one, or two self-hosted GitLab servers each with a
 * project 1.
 */
export type ScanRepositoryKey = { platform: string; host: string; id: string };

/** A repository as a screen names it: platform and host when it knows them. */
export type RepositorySelection = Pick<ScanRepositoryKey, 'id'> &
    Partial<ScanRepositoryKey>;

export type ScannedRepository = ScanRepositoryKey & {
    name: string;
    fullName: string;
};

const activeKeyOf = (organizationId: string, repository: ScanRepositoryKey) =>
    `${organizationId}:${repository.platform}:${repository.host}:${repository.id}`;

const sameRepository = (repository: ScanRepositoryKey) => ({
    'repository.platform': repository.platform,
    'repository.host': repository.host,
    'repository.id': repository.id,
});

/**
 * The scans a reader may list: those of `repositories` (all when undefined),
 * and those made on the cloud accounts without a repository only when asked,
 * so a reader who forgets to ask never sees one.
 */
const listed = (
    repositories: ScanRepositoryKey[] | undefined,
    cloudAccounts: boolean,
) => {
    const cloud = { 'repository.platform': CLOUD_TARGET_PLATFORM };
    if (!repositories)
        // As $nor: it never overwrites the platform a caller narrows to.
        return cloudAccounts ? {} : { $nor: [cloud] };
    const any = [
        ...repositories.map(sameRepository),
        ...(cloudAccounts ? [cloud] : []),
    ];
    return any.length ? { $or: any } : { _id: { $in: [] } };
};

export const STALE_SCAN_ERROR =
    'Interrupted: the worker running this scan stopped. Its findings so far are kept; run the scan again to cover the rest.';

@Injectable()
export class SecurityScanRepository implements ISecurityScanRepository {
    constructor(
        @InjectModel(SecurityScanModel.name)
        private readonly model: Model<SecurityScanModel>,
        @InjectModel(SecurityScanCoverageModel.name)
        private readonly coverageModel?: Model<SecurityScanCoverageModel>,
        private readonly notifications?: ScanNotifications,
    ) {}

    async recordCloudAccount(
        uuid: string,
        ownedBy: string,
        entry: CloudAccountProgress,
    ): Promise<void> {
        await this.model
            .updateOne(
                { _id: uuid, ...guardFilter({ statuses: ACTIVE, ownedBy }) },
                [
                    {
                        $set: {
                            cloudProgress: {
                                $concatArrays: [
                                    {
                                        $filter: {
                                            input: {
                                                $ifNull: ['$cloudProgress', []],
                                            },
                                            as: 'c',
                                            cond: {
                                                $ne: [
                                                    '$$c.connectionId',
                                                    {
                                                        $literal:
                                                            entry.connectionId,
                                                    },
                                                ],
                                            },
                                        },
                                    },
                                    [{ $literal: entry }],
                                ],
                            },
                        },
                    },
                ],
                { updatePipeline: true },
            )
            .exec();
    }

    async findCoverage(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<CoverageEntry[]> {
        if (!this.coverageModel) return [];
        const docs = await this.coverageModel
            .find(
                { organizationId, ...sameRepository(repository) },
                {
                    filePath: 1,
                    vulnerabilityClass: 1,
                    blob: 1,
                    evidence: 1,
                    incomplete: 1,
                    scanId: 1,
                    commitSha: 1,
                },
            )
            .lean()
            .exec();
        return docs.map((d) => ({
            filePath: d.filePath,
            vulnerabilityClass: d.vulnerabilityClass as VulnClass,
            blob: d.blob,
            evidence: d.evidence ?? [],
            ...(d.incomplete ? { incomplete: true } : {}),
            scanId: d.scanId,
            commitSha: d.commitSha,
        }));
    }

    async recordCoverage(
        organizationId: string,
        repository: ScanRepositoryKey,
        entries: CoverageEntry[],
    ): Promise<void> {
        if (!this.coverageModel || !entries.length) return;
        await this.coverageModel.bulkWrite(
            entries.map((entry) => ({
                updateOne: {
                    filter: {
                        organizationId,
                        ...sameRepository(repository),
                        filePath: entry.filePath,
                        vulnerabilityClass: entry.vulnerabilityClass,
                    },
                    update: {
                        $set: {
                            organizationId,
                            repository: {
                                platform: repository.platform,
                                host: repository.host,
                                id: repository.id,
                            },
                            filePath: entry.filePath,
                            vulnerabilityClass: entry.vulnerabilityClass,
                            blob: entry.blob,
                            evidence: entry.evidence,
                            incomplete: !!entry.incomplete,
                            scanId: entry.scanId,
                            commitSha: entry.commitSha,
                            modelName: entry.modelName,
                            examinedAt:
                                entry.examinedAt ?? new Date().toISOString(),
                        },
                    },
                    upsert: true,
                },
            })),
            { ordered: false },
        );
    }

    /** Throws a duplicate-key error (11000) while the repository has an active scan. */
    async create(scan: NewSecurityScan): Promise<SecurityScanRecord> {
        const doc = await this.model.create({
            ...scan,
            ...(ACTIVE.includes(scan.status)
                ? {
                      activeKey: activeKeyOf(
                          scan.organizationId,
                          scan.repository,
                      ),
                  }
                : {}),
        });
        return toRecord(doc);
    }

    async findById(
        uuid: string,
        { reportOnly = false }: { reportOnly?: boolean } = {},
    ): Promise<SecurityScanRecord | null> {
        const doc = await (
            reportOnly
                ? this.model.findById(uuid, { ...REPORT_ONLY_EXCLUDED })
                : this.model.findById(uuid)
        ).exec();
        return doc ? toRecord(doc) : null;
    }

    async update(
        uuid: string,
        changes: Partial<NewSecurityScan>,
        appendReported?: ScanReportedFinding[],
        guard?: ScanWriteGuard,
    ): Promise<SecurityScanRecord | null> {
        const ended = changes.status && !ACTIVE.includes(changes.status);
        // Ended, or queued for its next job: no job holds it any more.
        const released =
            !!changes.status && changes.status !== SecurityScanStatus.RUNNING;
        const doc = await this.model
            .findOneAndUpdate(
                {
                    _id: uuid,
                    ...(ended ? { status: { $in: ACTIVE } } : {}),
                    ...guardFilter(guard),
                },
                {
                    // The list leaves the report out: what it could not
                    // read is kept beside it, so no list shows it as clean.
                    $set: changes.applicationReport
                        ? {
                              ...changes,
                              readGaps: readGaps(changes.applicationReport),
                          }
                        : changes,
                    ...(ended || released
                        ? {
                              $unset: {
                                  ...(ended ? { activeKey: '' } : {}),
                                  ...(released
                                      ? {
                                            runningJobId: '',
                                            leaseExpiresAt: '',
                                            // Unless the write sets it: what
                                            // the next slice starts from.
                                            ...('committedSpend' in changes
                                                ? {}
                                                : { committedSpend: '' }),
                                        }
                                      : {}),
                              },
                          }
                        : {}),
                    ...(appendReported?.length
                        ? { $push: { reported: { $each: appendReported } } }
                        : {}),
                },
                { returnDocument: 'after' },
            )
            .exec();
        if (!doc) return null;
        const record = toRecord(doc);
        if (ended) await this.notifications?.ended(record);
        return record;
    }

    async claim(
        uuid: string,
        jobId: string,
        leaseMs: number,
    ): Promise<SecurityScanRecord | null> {
        const now = new Date();
        const doc = await this.model
            .findOneAndUpdate(
                {
                    _id: uuid,
                    status: { $in: ACTIVE },
                    $or: [
                        { runningJobId: { $exists: false } },
                        { runningJobId: null },
                        { runningJobId: jobId },
                        { leaseExpiresAt: { $lt: now } },
                    ],
                },
                {
                    $set: {
                        status: SecurityScanStatus.RUNNING,
                        runningJobId: jobId,
                        leaseExpiresAt: new Date(now.getTime() + leaseMs),
                    },
                },
                { returnDocument: 'after' },
            )
            .exec();
        return doc ? toRecord(doc) : null;
    }

    async raiseCommittedSpend(
        uuid: string,
        committed: SecurityScanSpend,
        ownedBy: string,
        spent?: SecurityScanSpend,
    ): Promise<void> {
        // $max: concurrent requests record out of order, and a later,
        // lower figure must not undo a higher one still in flight.
        const result = await this.model
            .updateOne(
                { _id: uuid, runningJobId: ownedBy, status: { $in: ACTIVE } },
                {
                    $max: {
                        'committedSpend.usd': committed.usd,
                        'committedSpend.inputTokens': committed.inputTokens,
                        'committedSpend.outputTokens': committed.outputTokens,
                        'committedSpend.requests': committed.requests,
                        ...(spent && {
                            'spend.usd': spent.usd,
                            'spend.inputTokens': spent.inputTokens,
                            'spend.outputTokens': spent.outputTokens,
                            'spend.requests': spent.requests,
                        }),
                    },
                },
            )
            .exec();
        if (!result.matchedCount) {
            throw new Error(
                `Security scan ${uuid} is no longer run by job ${ownedBy}`,
            );
        }
    }

    async recordUnit(
        uuid: string,
        progress: ScanUnitProgress,
        changes: Partial<NewSecurityScan>,
        appendReported?: ScanReportedFinding[],
        ownedBy?: string,
    ): Promise<boolean> {
        const owned = {
            status: SecurityScanStatus.RUNNING,
            ...(ownedBy ? { runningJobId: ownedBy } : {}),
        };
        const reported = appendReported?.length
            ? { reported: { $each: appendReported } }
            : undefined;
        if (progress.state === 'pending' && !progress.lensesRun?.length) {
            const pulled = await this.model
                .updateOne(
                    { _id: uuid, ...owned },
                    {
                        $set: changes,
                        $pull: { progress: { unitId: progress.unitId } },
                        ...(reported ? { $push: reported } : {}),
                    },
                )
                .exec();
            return pulled.matchedCount > 0;
        }
        // Appended only while the area has no entry, in the same write as the
        // check; an area recorded before is replaced in place.
        const appended = await this.model
            .updateOne(
                {
                    '_id': uuid,
                    'progress.unitId': { $ne: progress.unitId },
                    ...owned,
                },
                { $set: changes, $push: { progress, ...reported } },
            )
            .exec();
        if (appended.matchedCount) {
            return true;
        }
        const replaced = await this.model
            .updateOne(
                { '_id': uuid, 'progress.unitId': progress.unitId, ...owned },
                {
                    $set: { ...changes, 'progress.$': progress },
                    ...(reported ? { $push: reported } : {}),
                },
            )
            .exec();
        return replaced.matchedCount > 0;
    }

    async findRecent(
        organizationId: string,
        repositories: ScanRepositoryKey[] | undefined,
        limit: number,
        only?: RepositorySelection,
        cloudAccounts = false,
    ): Promise<SecurityScanRecord[]> {
        const docs = await this.model
            .find({
                organizationId,
                ...(only && {
                    'repository.id': only.id,
                    ...(only.platform && {
                        'repository.platform': only.platform,
                    }),
                    ...(only.host && { 'repository.host': only.host }),
                }),
                ...listed(repositories, cloudAccounts),
            })
            // The plan and the per-unit progress can be large; the list does
            // not show them.
            .select({
                units: 0,
                progress: 0,
                reported: 0,
                applicationReport: 0,
                dataManifest: 0,
                refutedFindings: 0,
            })
            .sort({ createdAt: -1 })
            .limit(limit)
            .exec();
        // The list leaves the report out: ask which of these scans have one,
        // by id only, so the screens can tell "no report" from "not loaded".
        const withReport = new Set(
            docs.length
                ? (
                      await this.model
                          .find({
                              _id: { $in: docs.map((d) => d._id) },
                              applicationReport: { $exists: true },
                          })
                          .select({ _id: 1 })
                          .lean()
                          .exec()
                  ).map((d) => String(d._id))
                : [],
        );
        return docs.map((doc) => ({
            ...toRecord(doc),
            ...(withReport.has(String(doc._id))
                ? { hasReport: true as const }
                : {}),
        }));
    }

    async findScannedRepositories(
        organizationId: string,
        repositories: ScanRepositoryKey[] | undefined,
        cloudAccounts = false,
    ): Promise<ScannedRepository[]> {
        if (repositories && !repositories.length && !cloudAccounts) return [];
        const rows = await this.model
            .aggregate<{
                _id: { platform?: string; host?: string; id: string };
                name?: string;
                fullName?: string;
            }>([
                {
                    $match: {
                        organizationId,
                        ...listed(repositories, cloudAccounts),
                    },
                },
                // Only the name: a stored report is large, and is not read.
                { $project: { createdAt: 1, repository: 1 } },
                { $sort: { createdAt: 1 } },
                {
                    $group: {
                        _id: {
                            platform: '$repository.platform',
                            host: '$repository.host',
                            id: '$repository.id',
                        },
                        name: { $last: '$repository.name' },
                        fullName: { $last: '$repository.fullName' },
                    },
                },
            ])
            .exec();
        return rows.map(({ _id, name, fullName }) => ({
            platform: _id.platform ?? '',
            host: _id.host ?? '',
            id: _id.id,
            name: name ?? _id.id,
            fullName: fullName ?? name ?? _id.id,
        }));
    }

    async findLatestCodeScan(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<SecurityScanRecord | null> {
        const doc = await this.model
            .findOne({
                organizationId,
                ...sameRepository(repository),
                status: {
                    $in: [
                        SecurityScanStatus.COMPLETED,
                        SecurityScanStatus.STOPPED_BY_BUDGET,
                    ],
                },
                $or: [
                    { analyses: { $exists: false } },
                    { analyses: null },
                    { analyses: 'code' },
                ],
            })
            .select({
                units: 0,
                progress: 0,
                reported: 0,
                applicationReport: 0,
                dataManifest: 0,
                refutedFindings: 0,
            })
            .sort({ finishedAt: -1, createdAt: -1 })
            .exec();
        return doc ? toRecord(doc) : null;
    }

    async findActive(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<SecurityScanRecord | null> {
        const doc = await this.model
            .findOne({
                organizationId,
                ...sameRepository(repository),
                status: { $in: ACTIVE },
            })
            .select({ units: 0, progress: 0, reported: 0, refutedFindings: 0 })
            .exec();
        return doc ? toRecord(doc) : null;
    }

    async findLatest(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<SecurityScanRecord | null> {
        const doc = await this.model
            .findOne({ organizationId, ...sameRepository(repository) })
            .sort({ createdAt: -1 })
            .exec();
        return doc ? toRecord(doc) : null;
    }

    async findPreviousAgents(
        organizationId: string,
        repository: ScanRepositoryKey,
        before: string,
        excludeId: string,
    ): Promise<{
        scanId: string;
        at: string;
        agents: AgentEntry[];
        incomplete: boolean;
    } | null> {
        const docs = await this.model
            .find({
                organizationId,
                ...sameRepository(repository),
                createdAt: { $lt: new Date(before) },
            })
            .select({
                'createdAt': 1,
                'analyses': 1,
                'applicationReport.sources.repository': 1,
                'applicationReport.sources.agents': 1,
                'applicationReport.sources.agentsMore': 1,
                'applicationReport.sources.agentsIncomplete': 1,
            })
            .sort({ createdAt: -1 })
            .limit(20)
            .lean()
            .exec();
        for (const doc of docs as any[]) {
            if (String(doc._id) === excludeId) continue;
            const source = doc.applicationReport?.sources?.find(
                (s: any) =>
                    s?.repository?.id === repository.id &&
                    s?.repository?.host === repository.host,
            );
            if (Array.isArray(source?.agents))
                return {
                    scanId: String(doc._id),
                    at: new Date(doc.createdAt).toISOString(),
                    agents: source.agents,
                    incomplete: !!(
                        source.agentsMore || source.agentsIncomplete
                    ),
                };
        }
        return null;
    }

    async findLatestContextEvidence(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<ContextEvidence | null> {
        const doc = (await this.model
            .findOne({
                organizationId,
                ...sameRepository(repository),
                status: SecurityScanStatus.COMPLETED,
                applicationReport: { $exists: true },
            })
            .select({
                'finishedAt': 1,
                'commitSha': 1,
                'analyses': 1,
                'readGaps': 1,
                'applicationReport.sources.repository': 1,
                'applicationReport.sources.secretRisks.key.state': 1,
                'applicationReport.sources.agentRisks.severity': 1,
                'applicationReport.catalog': 1,
                'applicationReport.sources.advisoriesChecked': 1,
                'applicationReport.sources.advisoriesFailed': 1,
                'applicationReport.sources.packages.advisories': 1,
                'applicationReport.accounts.status': 1,
            })
            .sort({ createdAt: -1 })
            .lean()
            .exec()) as any;
        if (!doc) return null;
        // A newer scan without an area says nothing about it: the last one
        // that read the area does.
        const lastWith = async (
            analysis: 'supply' | 'infrastructure' | 'cloud',
            fields: Record<string, 1>,
        ): Promise<any> =>
            !Array.isArray(doc.analyses) || doc.analyses.includes(analysis)
                ? doc
                : this.model
                      .findOne({
                          organizationId,
                          ...sameRepository(repository),
                          status: SecurityScanStatus.COMPLETED,
                          applicationReport: { $exists: true },
                          analyses: analysis,
                      })
                      .select(fields)
                      .sort({ createdAt: -1 })
                      .lean()
                      .exec();
        const [packages, infrastructure, cloud] = await Promise.all([
            lastWith('supply', {
                'readGaps': 1,
                'applicationReport.catalog': 1,
                'applicationReport.sources.advisoriesChecked': 1,
                'applicationReport.sources.advisoriesFailed': 1,
                'applicationReport.sources.packages.advisories': 1,
            }),
            lastWith('infrastructure', {
                'applicationReport.sources.repository': 1,
                'applicationReport.sources.secretRisks.key.state': 1,
                'applicationReport.sources.agentRisks.severity': 1,
            }),
            lastWith('cloud', { 'applicationReport.accounts.status': 1 }),
        ]);
        // A linked repository's keys and agents are that repository's.
        const sources: any[] = (
            infrastructure?.applicationReport?.sources ?? []
        ).filter(
            ({ repository: of }: any) =>
                !of || (of.id === repository.id && of.host === repository.host),
        );
        const packageGaps =
            packages && packages !== doc
                ? storedGateGaps(
                      packages.readGaps,
                      packages.applicationReport,
                  ).filter((g) =>
                      ['advisories', 'alerts-off', 'no-lockfile'].includes(g),
                  )
                : [];
        const count = (rows: any[], test: (r: any) => boolean) =>
            rows.filter(test).length;
        const finished =
            doc.finishedAt instanceof Date
                ? doc.finishedAt.toISOString()
                : doc.finishedAt;
        return {
            uuid: String(doc._id),
            ...(finished ? { finishedAt: String(finished) } : {}),
            ...(doc.commitSha ? { commitSha: String(doc.commitSha) } : {}),
            ...(Array.isArray(doc.analyses) ? { analyses: doc.analyses } : {}),
            packagesRead: !!packages,
            readGaps: [
                ...new Set([
                    ...storedGateGaps(doc.readGaps, doc.applicationReport),
                    ...packageGaps,
                ]),
            ],
            liveKeys: sources.reduce(
                (n, s) =>
                    n +
                    count(
                        s.secretRisks ?? [],
                        (r) => r?.key?.state === 'active',
                    ),
                0,
            ),
            agentHigh: sources.reduce(
                (n, s) =>
                    n +
                    count(
                        s.agentRisks ?? [],
                        (r) =>
                            r?.severity === 'critical' ||
                            r?.severity === 'high',
                    ),
                0,
            ),
            failedAccounts: count(
                cloud?.applicationReport?.accounts ?? [],
                (a) => a?.status === 'failed',
            ),
        };
    }

    async findEarlierReports(
        organizationId: string,
        repository: ScanRepositoryKey,
        before: string,
        limit: number,
    ) {
        const docs = (await this.model
            .find({
                organizationId,
                ...sameRepository(repository),
                status: SecurityScanStatus.COMPLETED,
                createdAt: { $lt: new Date(before) },
                applicationReport: { $exists: true },
            })
            .select(REPORT_COUNT_FIELDS)
            .sort({ createdAt: -1 })
            .limit(limit)
            .lean()
            .exec()) as any[];
        return docs
            .filter((doc) => doc?.applicationReport)
            .map((doc) => ({
                scanId: String(doc._id),
                at: new Date(doc.createdAt).toISOString(),
                ...(Array.isArray(doc.analyses) && { analyses: doc.analyses }),
                report: doc.applicationReport as CountedReport,
            }));
    }

    async findAgentHistory(
        organizationId: string,
        repository: ScanRepositoryKey,
        from: string,
        excludeId: string,
        limit: number,
    ): Promise<AgentHistoryEntry[]> {
        const docs = (await this.model
            .find({
                organizationId,
                ...sameRepository(repository),
                status: SecurityScanStatus.COMPLETED,
                createdAt: { $lte: new Date(from) },
                applicationReport: { $exists: true },
            })
            .select({
                'createdAt': 1,
                'analyses': 1,
                'applicationReport.sources.repository': 1,
                'applicationReport.sources.agents': 1,
                'applicationReport.sources.agentsMore': 1,
                'applicationReport.sources.agentsIncomplete': 1,
                'applicationReport.sources.agentsScanner': 1,
                'applicationReport.sources.agentCoverage': 1,
            })
            .sort({ createdAt: -1 })
            .limit(limit + 1)
            .lean()
            .exec()) as any[];
        return docs
            .filter((doc) => String(doc._id) !== excludeId)
            .slice(0, limit)
            .map((doc) => {
                const source = doc.applicationReport?.sources?.find(
                    (s: any) =>
                        s?.repository?.id === repository.id &&
                        s?.repository?.host === repository.host,
                );
                const capped = Object.entries(source?.agentCoverage ?? {})
                    .filter(([, c]: [string, any]) => c?.read < c?.found)
                    .map(([cls]) => cls);
                return {
                    scanId: String(doc._id),
                    at: new Date(doc.createdAt).toISOString(),
                    ...(Array.isArray(source?.agents) && {
                        agents: source.agents as AgentEntry[],
                    }),
                    ...(Array.isArray(doc.analyses) &&
                        !doc.analyses.includes('infrastructure') && {
                            notSelected: true as const,
                        }),
                    incomplete: !!(
                        source?.agentsMore ||
                        source?.agentsIncomplete ||
                        capped.length
                    ),
                    scanner:
                        typeof source?.agentsScanner === 'number'
                            ? source.agentsScanner
                            : 1,
                    capped,
                    ...(source?.agentCoverage &&
                        typeof source.agentCoverage === 'object' && {
                            coverage: source.agentCoverage as Record<
                                string,
                                { found: number; read: number }
                            >,
                        }),
                    cut: !!(source?.agentsMore || source?.agentsIncomplete),
                };
            });
    }

    async findPreviousReport(
        organizationId: string,
        repository: ScanRepositoryKey,
        before: string,
        excludeId: string,
    ) {
        const doc = (await this.model
            .findOne({
                organizationId,
                ...sameRepository(repository),
                status: SecurityScanStatus.COMPLETED,
                createdAt: { $lt: new Date(before) },
                applicationReport: { $exists: true },
            })
            .select(REPORT_COUNT_FIELDS)
            .sort({ createdAt: -1 })
            .lean()
            .exec()) as any;
        // Strictly earlier, so never the scan itself.
        if (!doc?.applicationReport || String(doc._id) === excludeId)
            return null;
        return {
            scanId: String(doc._id),
            at: new Date(doc.createdAt).toISOString(),
            ...(Array.isArray(doc.analyses) && { analyses: doc.analyses }),
            report: doc.applicationReport as CountedReport,
        };
    }

    async countActive(organizationId: string): Promise<number> {
        return this.model
            .countDocuments({ organizationId, status: { $in: ACTIVE } })
            .exec();
    }

    async findOldestActiveIds(
        organizationId: string,
        limit: number,
    ): Promise<string[]> {
        const docs = await this.model
            .find({ organizationId, status: { $in: ACTIVE } }, { _id: 1 })
            .sort({ createdAt: 1, _id: 1 })
            .limit(limit)
            .lean()
            .exec();
        return docs.map((d) => String(d._id));
    }

    async failStale(
        organizationId: string,
        after: StaleScanWindows,
    ): Promise<number> {
        const silentFor = (ms: number) => ({
            $lt: new Date(Date.now() - ms),
        });
        // Only the process that atomically ended a stale scan owns its notification.
        const filter = {
            organizationId,
            $or: [
                {
                    status: SecurityScanStatus.RUNNING,
                    updatedAt: silentFor(after.runningMs),
                },
                {
                    status: SecurityScanStatus.QUEUED,
                    updatedAt: silentFor(after.queuedMs),
                },
            ],
        };
        let count = 0;
        for (;;) {
            const doc = await this.model
                .findOneAndUpdate(
                    filter,
                    {
                        $set: {
                            status: SecurityScanStatus.FAILED,
                            error: STALE_SCAN_ERROR,
                            finishedAt: new Date().toISOString(),
                        },
                        $unset: {
                            activeKey: '',
                            runningJobId: '',
                            leaseExpiresAt: '',
                        },
                    },
                    {
                        returnDocument: 'after',
                        projection: {
                            organizationId: 1,
                            repository: 1,
                            requestedBy: 1,
                            scheduleId: 1,
                            status: 1,
                        },
                    },
                )
                .exec();
            if (!doc) return count;
            count++;
            await this.notifications?.ended(toRecord(doc));
        }
    }

    async findUnclaimedQueued(
        quietForMs: number,
        limit: number,
    ): Promise<UnclaimedQueuedScan[]> {
        const docs = await this.model
            .find(unclaimedQueuedFilter(quietForMs, new Date()), {
                _id: 1,
                organizationId: 1,
                updatedAt: 1,
                unstartedJobSeen: 1,
            })
            .sort({ updatedAt: 1, _id: 1 })
            .limit(limit)
            .lean()
            .exec();
        return (docs as any[]).map((d) => ({
            uuid: String(d._id),
            organizationId: d.organizationId,
            updatedAt: new Date(d.updatedAt),
            ...(d.unstartedJobSeen?.jobId
                ? {
                      unstartedJobSeen: {
                          jobId: String(d.unstartedJobSeen.jobId),
                          at: new Date(d.unstartedJobSeen.at),
                      },
                  }
                : {}),
        }));
    }

    async markUnstartedJobSeen(
        uuid: string,
        jobId: string,
        quietForMs: number,
    ): Promise<boolean> {
        const result = await this.model
            .updateOne(
                { _id: uuid, ...unclaimedQueuedFilter(quietForMs, new Date()) },
                { $set: { unstartedJobSeen: { jobId, at: new Date() } } },
                // The quiet window and the stale window read updatedAt.
                { timestamps: false },
            )
            .exec();
        return result.matchedCount > 0;
    }

    async clearUnstartedJobSeen(uuid: string): Promise<void> {
        await this.model
            .updateOne(
                { _id: uuid, unstartedJobSeen: { $exists: true } },
                { $unset: { unstartedJobSeen: '' } },
                { timestamps: false },
            )
            .exec();
    }

    async failUnclaimedQueued(
        uuid: string,
        quietForMs: number,
        error: string,
    ): Promise<boolean> {
        // Only the process whose write ended the scan owns its notification.
        const doc = await this.model
            .findOneAndUpdate(
                { _id: uuid, ...unclaimedQueuedFilter(quietForMs, new Date()) },
                {
                    $set: {
                        status: SecurityScanStatus.FAILED,
                        error,
                        finishedAt: new Date().toISOString(),
                    },
                    $unset: {
                        activeKey: '',
                        runningJobId: '',
                        leaseExpiresAt: '',
                        unstartedJobSeen: '',
                    },
                },
                {
                    returnDocument: 'after',
                    projection: {
                        organizationId: 1,
                        repository: 1,
                        requestedBy: 1,
                        scheduleId: 1,
                        status: 1,
                    },
                },
            )
            .exec();
        if (!doc) return false;
        await this.notifications?.ended(toRecord(doc));
        return true;
    }
}

function toRecord(doc: any): SecurityScanRecord {
    // Read the raw document like the shared mappers do: toObject() runs the
    // app's schema transforms, which drop `_id`.
    const o = doc?._doc ?? doc;
    return {
        uuid: String(o._id ?? doc._id ?? o.uuid),
        organizationId: o.organizationId,
        teamId: o.teamId,
        repository: o.repository,
        status: o.status,
        budget: o.budget ?? {},
        spend: o.spend,
        committedSpend: o.committedSpend,
        commitSha: o.commitSha,
        planCommitSha: o.planCommitSha,
        units: o.units ?? [],
        progress: o.progress ?? [],
        reported: o.reported ?? [],
        coverage: o.coverage,
        outcome: o.outcome,
        ...(o.refutedFindings?.length && {
            refutedFindings: o.refutedFindings,
        }),
        ...(o.readGaps?.length && { readGaps: o.readGaps }),
        modelName: o.modelName,
        ...(o.modelId ? { modelId: o.modelId } : {}),
        ...(o.mode ? { mode: o.mode } : {}),
        ...(o.scheduleId ? { scheduleId: o.scheduleId } : {}),
        ...(o.includeLinkedRepositories && { includeLinkedRepositories: true }),
        ...(o.analyses?.length && { analyses: o.analyses }),
        ...(o.businessPolicies?.length && {
            businessPolicies: o.businessPolicies,
        }),
        ...(o.customInstructions && {
            customInstructions: o.customInstructions,
        }),
        ...(o.instructionReview && { instructionReview: o.instructionReview }),
        ...(o.dataManifest && { dataManifest: o.dataManifest }),
        ...(o.contextProfile && { contextProfile: o.contextProfile }),
        ...(o.applicationReport && { applicationReport: o.applicationReport }),
        // Only while the scan runs: the report holds the final answer.
        ...(o.cloudProgress?.length &&
            ACTIVE.includes(o.status) && { cloudProgress: o.cloudProgress }),
        ...(o.contractReport && { contractReport: o.contractReport }),
        requestedBy: o.requestedBy,
        error: o.error,
        startedAt: o.startedAt,
        finishedAt: o.finishedAt,
        createdAt:
            o.createdAt instanceof Date
                ? o.createdAt.toISOString()
                : o.createdAt,
        updatedAt:
            o.updatedAt instanceof Date
                ? o.updatedAt.toISOString()
                : o.updatedAt,
    };
}
