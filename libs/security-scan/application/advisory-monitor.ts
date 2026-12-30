import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { inventory } from '../domain/application-report';
import { isLockfile } from '../domain/lockfiles';
import { randomUUID } from 'node:crypto';
import { monitorKey } from '../domain/advisory-monitor-key';
import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { createLogger } from '@libs/core/log/logger';
import { NotificationService } from '@libs/notifications/application/notification.service';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import {
    SecurityScanStatus,
    type SecurityScanRecord,
    type SecurityScanReportView,
} from '../domain/security-scan.types';
import {
    advisoryDetails,
    newAdvisoryIds,
    publishedAdvisories,
} from '../domain/npm-advisories';
import {
    detailChanges,
    keptChanges,
    leftChange,
    leftTheList,
} from '../domain/advisory-changes';
import {
    DETAILS_KEPT,
    DETAILS_PER_CHECK,
    packageAlerts,
    packageKey,
    reachIndex,
    upgradePrompt,
    urgencyOf,
} from '../domain/advisory-details';
import {
    NODE_INDEX,
    NODE_SCHEDULE,
    nodeAlerts,
    nodeIndex,
    nodeSchedule,
    runtimePromptLines,
    type NodeReleases,
} from '../domain/node-releases';
import { AdvisoryMonitorModel } from '../infrastructure/advisory-monitor.model';
import { SecurityScanModel } from '../infrastructure/security-scan.model';
import { exploitedSince } from '../domain/exploited';
import { DeepScanGate } from './deep-scan.gate';
import { exploitedList } from './exploited-list';
import { LinkedRepositories, sameContractRepo } from './linked-repositories';
import { StartSecurityScanUseCase } from './start-security-scan.use-case';

// One copy of Node's public release files per API instance, an hour old at most.
let nodeReleases: { at: number; data: Promise<NodeReleases> } | undefined;
export function readNodeReleases(signal: AbortSignal, request = fetch) {
    if (!nodeReleases || Date.now() - nodeReleases.at > 3_600_000) {
        const get = async (url: string) => {
            const response = await request(url, { signal, redirect: 'error' });
            if (!response.ok) throw new Error('Node releases unavailable');
            return response.json();
        };
        const data = Promise.all([get(NODE_INDEX), get(NODE_SCHEDULE)]).then(
            ([index, schedule]) => ({
                index: nodeIndex.parse(index),
                schedule: nodeSchedule.parse(schedule),
            }),
        );
        nodeReleases = { at: Date.now(), data };
        data.catch(() => (nodeReleases = undefined));
    }
    return nodeReleases.data;
}

const keyOf = monitorKey;
/** Older than this, what the page says about real attacks is out of date. */
const EXPLOITED_STALE_MS = 3 * 86_400_000;

/** Not due until something asks: a scan that finished, or "Check now". */
const NEVER = new Date('9999-01-01T00:00:00Z');
/**
 * Scans whose package list stands. It is written before the code is read, so
 * one that stopped at its spending limit has it.
 */
const LISTED_PACKAGES: SecurityScanStatus[] = [
    SecurityScanStatus.COMPLETED,
    SecurityScanStatus.STOPPED_BY_BUDGET,
];

export interface PackageCheckSettings {
    /** Scans may look the packages up on OSV.dev. */
    check: boolean;
    /** They are also looked up between scans, and someone is told. */
    alerts: boolean;
}

@Injectable()
export class AdvisoryMonitor {
    private readonly logger = createLogger(AdvisoryMonitor.name);
    constructor(
        @InjectModel(AdvisoryMonitorModel.name)
        private readonly monitors: Model<AdvisoryMonitorModel>,
        @InjectModel(SecurityScanModel.name)
        private readonly scans: Model<SecurityScanModel>,
        private readonly gate: DeepScanGate,
        private readonly access: LinkedRepositories,
        private readonly start: StartSecurityScanUseCase,
        private readonly notifications: NotificationService,
        private readonly git?: CodeManagementService,
    ) {}

    async status(scan: SecurityScanReportView) {
        const monitor = await this.monitors.findById(keyOf(scan)).lean().exec();
        if (!monitor) return { enabled: false };
        // A historical report must not expose packages from a different checkout.
        // Where this scan found the code uses each one: see package-reach.ts.
        const reach = reachIndex(
            scan.applicationReport?.sources ?? [],
            scan.repository,
        );
        const packages =
            monitor.scanId === scan.uuid
                ? packageAlerts(
                      (monitor.packages ?? []).map((p) => ({
                          ...p,
                          reach: reach.get(
                              packageKey(p.name, p.ecosystem) + '@' + p.version,
                          ),
                          ids: p.ids.filter(
                              (id) => !monitor.withdrawn?.includes(id),
                          ),
                      })),
                      monitor.details ?? [],
                      new Map(monitor.exploited?.map((e) => [e.cve, e.since])),
                  )
                : [];
        const runtimes =
            monitor.scanId === scan.uuid ? (monitor.runtimes ?? []) : [];
        // Built here, from our own words: the page only copies it.
        const fixable = packages.filter((p) => p.urgency !== 'later');
        return {
            enabled: true,
            alerts: monitor.alerts !== false,
            failed: !!monitor.failed,
            ...(monitor.scanId === scan.uuid
                ? {
                      tracked: monitor.packages?.length,
                      fixes: monitor.fixes,
                      checkedAt: monitor.checkedAt,
                      partial: monitor.partial,
                      packages,
                      ...(monitor.changes?.length
                          ? { changes: monitor.changes }
                          : {}),
                      // Said only when there is a list it would have marked.
                      ...(packages.length &&
                      !(
                          Date.now() - (monitor.exploitedAt?.getTime() ?? 0) <
                          EXPLOITED_STALE_MS
                      )
                          ? { exploitedUnread: true }
                          : {}),
                      ...(runtimes.length ? { runtimes } : {}),
                      ...(fixable.length || runtimes.length
                          ? {
                                prompt: upgradePrompt(
                                    fixable,
                                    runtimePromptLines(runtimes),
                                ),
                            }
                          : {}),
                  }
                : { otherScan: !!monitor.scanId }),
        };
    }

    /** What the team chose for this repository, before any scan too. */
    async settings(
        target: Pick<
            SecurityScanRecord,
            'organizationId' | 'teamId' | 'repository'
        >,
    ): Promise<PackageCheckSettings> {
        const monitor = await this.monitors
            .findById(keyOf(target))
            .select({ alerts: 1 })
            .lean()
            .exec();
        return {
            check: !!monitor,
            alerts: !!monitor && monitor.alerts !== false,
        };
    }

    /**
     * `check` lets scans look the packages up on OSV.dev; `alerts` also looks
     * them up every 15 minutes and tells who turned it on. Alerts need the
     * check, and taking the check back stops both.
     */
    async configure(
        target: Pick<
            SecurityScanRecord,
            'organizationId' | 'teamId' | 'repository'
        >,
        userId: string,
        { check, alerts }: Partial<PackageCheckSettings>,
    ): Promise<PackageCheckSettings> {
        if (!userId || (check === false && alerts))
            throw new BadRequestException(
                'Alerts need the packages checked on OSV.dev.',
            );
        const _id = keyOf(target);
        if (check === false) {
            await this.monitors.deleteOne({ _id });
        } else {
            if (check || alerts) await this.allow(target, userId);
            // A check under way answers for the old choice: it lost its claim.
            if (alerts)
                await this.monitors.updateOne(
                    { _id, alerts: false },
                    {
                        $set: { alerts: true, userId, nextCheck: new Date(0) },
                        $unset: { claim: 1 },
                    },
                );
            else if (alerts === false)
                await this.monitors.updateOne(
                    { _id },
                    {
                        $set: { alerts: false, nextCheck: NEVER },
                        $unset: { claim: 1, merge: 1, lockPaths: 1 },
                    },
                );
        }
        return this.settings(target);
    }

    /** The record that lets the packages be sent, with the alerts off. */
    private async allow(
        {
            organizationId,
            teamId,
            repository,
        }: Pick<SecurityScanRecord, 'organizationId' | 'teamId' | 'repository'>,
        userId: string,
    ) {
        await this.monitors.updateOne(
            { _id: keyOf({ organizationId, teamId, repository }) },
            {
                $setOnInsert: {
                    organizationId,
                    teamId,
                    repository,
                    userId,
                    alerts: false,
                    nextCheck: NEVER,
                },
            },
            { upsert: true },
        );
    }

    /** "Check now": the packages of the latest scan, once. Alerts stay as they are. */
    async checkNow(scan: SecurityScanRecord, userId: string) {
        if (
            !userId ||
            !scan.applicationReport ||
            !scan.analyses?.includes('supply') ||
            !LISTED_PACKAGES.includes(scan.status)
        )
            throw new BadRequestException('A Dependencies report is required.');
        const _id = keyOf(scan);
        await this.allow(scan, userId);
        // Read as whoever asks, unless someone else is the one alerted.
        await this.monitors.updateOne(
            { _id, alerts: false },
            { $set: { userId } },
        );
        await this.monitors.updateOne(
            { _id },
            { $set: { nextCheck: new Date(0) }, $unset: { claim: 1 } },
        );
        await this.checkOne(new Date(), _id);
        return this.status(scan);
    }

    async runDue() {
        const now = new Date();
        // All API instances run this cron. A claim lasts longer than the
        // request timeout, and a stopped/replaced watch cannot commit a result.
        const deadline = Date.now() + 55_000;
        for (let n = 0; n < 50 && Date.now() < deadline; n++) {
            if (!(await this.checkOne(now))) break;
        }
    }

    private async checkOne(now: Date, id?: string) {
        const claim = randomUUID();
        const watch = await this.monitors
            .findOneAndUpdate(
                { ...(id && { _id: id }), nextCheck: { $lte: now } },
                { $set: { claim, nextCheck: new Date(Date.now() + 120_000) } },
                { sort: { nextCheck: 1 }, returnDocument: 'after' },
            )
            .lean()
            .exec();
        if (!watch) return false;
        const { _id, organizationId, teamId, repository, userId } = watch;
        const owned = { _id, claim };
        const alerts = watch.alerts !== false;
        const next = (minutes: number) =>
            alerts ? new Date(now.getTime() + minutes * 60_000) : NEVER;
        try {
            if (!(await this.gate.isEnabledFor(organizationId)))
                throw Error('Unavailable');
            const current = await this.start.repositoryKeyOf(
                { organizationId, teamId },
                repository.id,
            );
            if (!sameContractRepo(current, repository))
                throw Error('Unavailable');
            const scan = await this.scans
                .findOne({
                    organizationId,
                    teamId,
                    'repository.id': repository.id,
                    'repository.host': repository.host,
                    'repository.platform': repository.platform,
                    'status': { $in: LISTED_PACKAGES },
                    'analyses': 'supply',
                    // One that stopped before it listed packages has none.
                    'applicationReport.sources.0': { $exists: true },
                })
                .sort({ createdAt: -1 })
                .select({
                    '_id': 1,
                    'contextProfile': 1,
                    'createdAt': 1,
                    'repository.defaultBranch': 1,
                    'applicationReport.sources': 1,
                    'scheduleId': 1,
                })
                .lean()
                .exec();
            let source = scan?.applicationReport?.sources.find((s) =>
                sameContractRepo(s.repository, repository),
            );
            if (!scan) {
                // Nothing to send yet: the first scan to finish asks again.
                await this.monitors.updateOne(owned, {
                    $set: { failed: false, nextCheck: next(24 * 60) },
                    $unset: { claim: 1 },
                });
                return true;
            }
            if (!source) throw Error('No inventory');
            const scope = await this.access.scope({
                organizationId,
                repository,
                requestedBy: { userId },
                contextProfile: scan.contextProfile,
            });
            if (scope && !scope.some((r) => sameContractRepo(r, repository)))
                throw Error('Unavailable');
            const scanId = String(scan._id);
            const merge = watch.merge;
            const newer =
                merge &&
                new Date((scan as { createdAt?: Date }).createdAt ?? 0) <
                    merge.at;
            let refreshed = watch.refreshed;
            let applied = false;
            if (newer) {
                if (
                    scan.repository?.defaultBranch?.replace(
                        /^refs\/heads\//,
                        '',
                    ) !==
                    repository.defaultBranch?.replace(/^refs\/heads\//, '')
                )
                    throw Error('Branch changed');
                if (refreshed?.sha === merge.sha && refreshed.scanId === scanId)
                    source = refreshed.source;
                else {
                    const paths = new Set([
                        ...source.packages.map((p) => p.path),
                        ...(watch.lockPaths ?? []),
                    ]);
                    if (!this.git || source.partial || paths.size > 30)
                        throw Error('Incomplete inventory');
                    const files = new Map<string, string>();
                    const remote = {
                        organizationAndTeamData: { organizationId, teamId },
                        repository: {
                            ...repository,
                            owner: repository.fullName.split('/')[0],
                        },
                    };
                    for (const path of paths) {
                        if (
                            !isLockfile(path) ||
                            path.startsWith('/') ||
                            path.split('/').includes('..')
                        )
                            throw Error('Invalid path');
                        const body = await this.git.getFileContentAtRef({
                            ...remote,
                            path,
                            ref: merge.sha,
                            maxBytes: 2000000,
                        });
                        if (!body) throw Error('Missing lockfile');
                        files.set(path, body);
                    }
                    const updated = inventory(
                        { ...source.repository, revision: merge.sha },
                        files,
                        new Map(),
                    );
                    if (updated.partial) throw Error('Incomplete inventory');
                    // Runtime pins (.nvmrc and the like) are not lockfiles:
                    // keep the scan's unless the merge read a newer one.
                    const read = new Set(
                        (updated.runtimes ?? []).map((r) => r.name),
                    );
                    const runtimes = [
                        ...(updated.runtimes ?? []),
                        ...(source.runtimes ?? []).filter(
                            (r) => !read.has(r.name),
                        ),
                    ];
                    source = {
                        ...updated,
                        ...(runtimes.length ? { runtimes } : {}),
                        // Workflows are not read again here: the scan's stay.
                        ...(source.actions ? { actions: source.actions } : {}),
                    };
                    refreshed = { scanId, sha: merge.sha, source };
                    applied = true;
                }
            }
            const revisions = new Map<string, string>();
            const snapshot = await publishedAdvisories(
                source,
                AbortSignal.timeout(20_000),
                undefined,
                revisions,
            );
            // Details of each advisory: severity, CVE and the version that
            // fixes it. Withdrawn ones are dropped.
            const listed = new Set(snapshot.packages.flatMap((p) => p.ids));
            const kept = (watch.details ?? []).filter((d) => listed.has(d.id));
            const withdrawnBefore = (watch.withdrawn ?? []).filter((id) =>
                listed.has(id),
            );
            const missing = [...listed].filter(
                (id) =>
                    !kept.some((d) => d.id === id) &&
                    !withdrawnBefore.includes(id),
            );
            // One clock for the three reads: the claim must outlast the check.
            const detailsIn = AbortSignal.timeout(20_000);
            const read = async (wanted: string[]) =>
                wanted.length
                    ? advisoryDetails(
                          wanted,
                          new Set(
                              [...snapshot.packages, ...(watch.packages ?? [])]
                                  .filter((p) => p.ids.length)
                                  .map((p) => packageKey(p.name, p.ecosystem)),
                          ),
                          detailsIn,
                      )
                    : { details: [], withdrawn: [], more: false };
            const fetched = await read(missing);
            // Read again: what OSV changed since, and what was withdrawn but
            // is listed once more, which would stay hidden. After the new
            // ones, in the room they leave; what does not fit or fails keeps
            // its last answer and is asked for at the next check.
            const reread = await read(
                [
                    ...withdrawnBefore,
                    ...kept
                        .filter(
                            (d) =>
                                revisions.has(d.id) &&
                                revisions.get(d.id) !== d.modified,
                        )
                        .map((d) => d.id),
                ].slice(0, Math.max(0, DETAILS_PER_CHECK - missing.length)),
            );
            const fresh = new Map(
                [...fetched.details, ...reread.details].map((d) => [
                    d.id,
                    {
                        ...d,
                        ...(revisions.has(d.id)
                            ? { modified: revisions.get(d.id) }
                            : {}),
                    },
                ]),
            );
            const reinstated = withdrawnBefore.filter((id) => fresh.has(id));
            const withdrawn = [
                ...new Set([
                    ...withdrawnBefore.filter((id) => !fresh.has(id)),
                    ...fetched.withdrawn,
                    ...reread.withdrawn,
                ]),
            ].slice(0, 500);
            // Details stored before OSV's date was kept are a baseline: what
            // changed in them, and when, is not known.
            const compared = kept.flatMap((before) => {
                const latest = fresh.get(before.id);
                return latest && before.modified
                    ? [{ before, now: latest }]
                    : [];
            });
            const details = [
                ...kept
                    .filter((d) => !withdrawn.includes(d.id))
                    .map((d) => fresh.get(d.id) ?? d),
                ...[...fresh.values()].filter(
                    (d) => !kept.some((k) => k.id === d.id),
                ),
            ].slice(0, DETAILS_KEPT);
            // An advisory gone from a version still in use: OSV leaves out
            // the withdrawn ones, so the list alone never says why. A check
            // that did not cover everything says nothing about what is gone.
            const left = (
                watch.checkedAt && !snapshot.partial
                    ? leftTheList(
                          watch.packages ?? [],
                          snapshot.packages,
                          new Set(watch.withdrawn),
                      )
                    : []
            ).slice(0, DETAILS_PER_CHECK);
            const why = await read([...new Set(left.map((l) => l.id))]);
            const changes = keptChanges(
                [
                    ...left.map((l) => {
                        const now = why.details.find((d) => d.id === l.id);
                        return leftChange(
                            l,
                            why.withdrawn.includes(l.id)
                                ? 'withdrawn'
                                : now
                                  ? 'not_affected'
                                  : 'unlisted',
                            new Date(),
                            now?.cve ??
                                watch.details?.find((d) => d.id === l.id)?.cve,
                        );
                    }),
                    ...detailChanges(snapshot.packages, compared, new Date()),
                    ...(watch.changes ?? []),
                ],
                snapshot.packages,
                new Date(),
            );
            const ids = [
                ...new Set([
                    ...reinstated,
                    ...newAdvisoryIds(
                        watch.checkedAt && watch.packages,
                        snapshot.packages,
                    ),
                ]),
            ].filter((id) => !withdrawn.includes(id));
            // Alert on what asks to be acted on now, or what could not be
            // rated yet; the rest waits on the report.
            const byId = new Map(details.map((d) => [d.id, d]));
            // Which of them are used in real attacks. When the list cannot
            // be read, what the last read said stays.
            const catalog = await exploitedList.read();
            const known = new Map(
                watch.exploited?.map((e) => [e.cve, e.since]),
            );
            const exploited = new Map(
                details.flatMap((d) => {
                    const since = exploitedSince(d, catalog ?? known);
                    return since ? [[d.cve ?? d.id, since] as const] : [];
                }),
            );
            // An advisory already listed that attackers started to use. The
            // first read is a baseline, as it is for the advisories.
            const attacked = watch.exploitedAt
                ? kept
                      .filter(
                          (d) =>
                              exploitedSince(d, exploited) &&
                              !exploitedSince(d, known),
                      )
                      .map((d) => d.id)
                : [];
            // One already listed that got worse: it did not ask to be acted
            // on now before OSV changed it.
            const raised = compared
                .filter(
                    ({ before, now: latest }) =>
                        urgencyOf([before], false, known) !== 'now' &&
                        urgencyOf([latest], false, exploited) === 'now',
                )
                .map((r) => r.now.id);
            const urgent = [
                ...new Set([...attacked, ...raised, ...ids]),
            ].filter((id) =>
                snapshot.packages.some(
                    (p) =>
                        p.ids.includes(id) &&
                        (!byId.has(id) ||
                            urgencyOf([byId.get(id)], !!p.dev, exploited) ===
                                'now'),
                ),
            );
            if (newer && snapshot.partial)
                throw Error('Incomplete advisory coverage');
            // A withdrawn bulletin alone is not a dependency fix by this PR.
            const remaining = new Set(
                snapshot.packages.map(
                    (p) => packageKey(p.name, p.ecosystem) + '@' + p.version,
                ),
            );
            const retainedIds = new Set(
                watch.packages
                    ?.filter((p) =>
                        remaining.has(
                            packageKey(p.name, p.ecosystem) + '@' + p.version,
                        ),
                    )
                    .flatMap((p) => p.ids),
            );
            const resolved =
                applied && !merge?.advanced && !watch.partial
                    ? newAdvisoryIds(
                          snapshot.packages,
                          watch.packages ?? [],
                      ).filter((id) => !retainedIds.has(id))
                    : [];
            const fixes =
                merge && resolved.length
                    ? [
                          ...(watch.fixes ?? []),
                          {
                              number: merge.number,
                              url: merge.url,
                              sha: merge.sha,
                              ids: resolved,
                          },
                      ].slice(-20)
                    : watch.fixes;
            // The Node versions the repository pins, against Node's own
            // release index. A failed read keeps what the last one said.
            const pinned = (source.runtimes ?? []).filter(
                (r) => r.name === 'node',
            );
            let runtimes = watch.runtimes ?? [];
            let runtimesFailed = false;
            if (pinned.length)
                try {
                    runtimes = nodeAlerts(
                        pinned,
                        await readNodeReleases(AbortSignal.timeout(20_000)),
                        now,
                    );
                } catch {
                    runtimesFailed = true;
                }
            else runtimes = [];
            const runtimeKey = (r: {
                version: string;
                securityReleases: number;
                endOfLife?: string;
            }) =>
                'node@' +
                r.version +
                '#' +
                r.securityReleases +
                (r.endOfLife ? '#eol' : '');
            const before = new Set((watch.runtimes ?? []).map(runtimeKey));
            const newRuntimes = watch.checkedAt
                ? runtimes.filter((r) => !before.has(runtimeKey(r)))
                : [];
            if (
                alerts &&
                (urgent.length || newRuntimes.length) &&
                (await this.monitors.exists(owned))
            ) {
                await this.notifications.emit({
                    event: NotificationEvent.DEEP_SCAN_ADVISORIES,
                    organizationId,
                    repository: {
                        id: repository.id,
                        name: repository.fullName,
                    },
                    recipients: { kind: 'user', userId },
                    payload: {
                        scanId,
                        repoName: repository.fullName,
                        scheduled: !!scan.scheduleId,
                        count: urgent.length + newRuntimes.length,
                        attacked: urgent.filter((id) =>
                            exploitedSince(byId.get(id), exploited),
                        ).length,
                        ids: [
                            ...attacked.filter((id) => urgent.includes(id)),
                            ...newRuntimes.map((r) => 'Node.js ' + r.version),
                            ...urgent.filter((id) => !attacked.includes(id)),
                        ].slice(0, 3),
                    },
                });
            }
            await this.monitors.updateOne(owned, {
                $set: {
                    ...snapshot,
                    partial: snapshot.partial || fetched.more || runtimesFailed,
                    runtimes,
                    details,
                    changes,
                    exploited: [...exploited].map(([cve, since]) => ({
                        cve,
                        since,
                    })),
                    ...(catalog
                        ? { exploitedAt: exploitedList.readAt() ?? new Date() }
                        : {}),
                    withdrawn,
                    fixes,
                    ...(newer ? { refreshed } : {}),
                    scanId,
                    checkedAt: new Date(),
                    failed: false,
                    nextCheck: next(15),
                    // The choice can be older than the first scan: this is
                    // the branch the scan really read.
                    ...(!newer &&
                        scan.repository?.defaultBranch && {
                            'repository.defaultBranch':
                                scan.repository.defaultBranch,
                        }),
                },
                $unset: {
                    claim: 1,
                    ...(merge && !newer
                        ? { merge: 1, lockPaths: 1, refreshed: 1 }
                        : {}),
                },
            });
        } catch {
            await this.monitors.updateOne(owned, {
                $set: {
                    failed: true,
                    nextCheck: next(5),
                },
                $unset: { claim: 1 },
            });
            this.logger.warn({
                message: 'Dependency advisory refresh deferred',
                context: AdvisoryMonitor.name,
                metadata: { organizationId },
            });
        }
        return true;
    }
}
