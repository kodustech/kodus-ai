import { createHash, randomUUID } from 'node:crypto';
import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { createLogger } from '@libs/core/log/logger';
import { NotificationService } from '@libs/notifications/application/notification.service';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import {
    SecurityScanStatus,
    type SecurityScanRecord,
} from '../domain/security-scan.types';
import {
    advisoryDetails,
    newAdvisoryIds,
    publishedAdvisories,
} from '../domain/npm-advisories';
import {
    DETAILS_KEPT,
    packageAlerts,
    packageKey,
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
import { DeepScanGate } from './deep-scan.gate';
import {
    LinkedRabbitContracts,
    sameContractRepo,
} from './linked-rabbit-contracts';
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

const keyOf = ({ organizationId, teamId, repository: r }: SecurityScanRecord) =>
    createHash('sha256')
        .update(
            JSON.stringify([organizationId, teamId, r.platform, r.host, r.id]),
        )
        .digest('hex');

@Injectable()
export class AdvisoryMonitor {
    private readonly logger = createLogger(AdvisoryMonitor.name);
    constructor(
        @InjectModel(AdvisoryMonitorModel.name)
        private readonly monitors: Model<AdvisoryMonitorModel>,
        @InjectModel(SecurityScanModel.name)
        private readonly scans: Model<SecurityScanModel>,
        private readonly gate: DeepScanGate,
        private readonly access: LinkedRabbitContracts,
        private readonly start: StartSecurityScanUseCase,
        private readonly notifications: NotificationService,
    ) {}

    async status(scan: SecurityScanRecord) {
        const monitor = await this.monitors.findById(keyOf(scan)).lean().exec();
        if (!monitor) return { enabled: false };
        // A historical report must not expose packages from a different checkout.
        const packages =
            monitor.scanId === scan.uuid
                ? packageAlerts(
                      (monitor.packages ?? []).map((p) => ({
                          ...p,
                          ids: p.ids.filter(
                              (id) => !monitor.withdrawn?.includes(id),
                          ),
                      })),
                      monitor.details ?? [],
                  )
                : [];
        const runtimes =
            monitor.scanId === scan.uuid ? (monitor.runtimes ?? []) : [];
        // Built here, from our own words: the page only copies it.
        const fixable = packages.filter((p) => p.urgency !== 'later');
        return {
            enabled: true,
            failed: !!monitor.failed,
            ...(monitor.scanId === scan.uuid
                ? {
                      tracked: monitor.packages?.length,
                      checkedAt: monitor.checkedAt,
                      partial: monitor.partial,
                      packages,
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

    async configure(
        scan: SecurityScanRecord,
        userId: string,
        enabled: boolean,
    ) {
        if (
            !userId ||
            !scan.applicationReport ||
            !scan.analyses?.includes('supply') ||
            scan.status !== SecurityScanStatus.COMPLETED
        )
            throw new BadRequestException(
                'A completed Supply Chain report is required.',
            );
        const _id = keyOf(scan);
        if (!enabled) {
            await this.monitors.deleteOne({ _id });
            return { enabled: false };
        }
        const { organizationId, teamId, repository } = scan;
        const monitor = await this.monitors
            .findOneAndUpdate(
                { _id },
                {
                    $setOnInsert: {
                        organizationId,
                        teamId,
                        repository,
                        userId,
                        nextCheck: new Date(0),
                    },
                },
                { upsert: true, returnDocument: 'after' },
            )
            .exec();
        if (!monitor?.checkedAt) await this.checkOne(new Date(), _id);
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
                    'status': SecurityScanStatus.COMPLETED,
                    'analyses': 'supply',
                })
                .sort({ createdAt: -1 })
                .select({
                    '_id': 1,
                    'contextProfile': 1,
                    'applicationReport.sources': 1,
                    'scheduleId': 1,
                })
                .lean()
                .exec();
            const source = scan?.applicationReport?.sources.find((s) =>
                sameContractRepo(s.repository, repository),
            );
            if (!scan || !source) throw Error('No inventory');
            const scope = await this.access.scope({
                organizationId,
                repository,
                requestedBy: { userId },
                contextProfile: scan.contextProfile,
            });
            if (scope && !scope.some((r) => sameContractRepo(r, repository)))
                throw Error('Unavailable');
            const snapshot = await publishedAdvisories(
                source,
                AbortSignal.timeout(20_000),
            );
            // Details of each advisory, fetched once: severity, CVE and the
            // version that fixes it. Withdrawn ones are dropped.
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
            const fetched = missing.length
                ? await advisoryDetails(
                      missing,
                      new Set(
                          snapshot.packages
                              .filter((p) => p.ids.length)
                              .map((p) => packageKey(p.name, p.ecosystem)),
                      ),
                      AbortSignal.timeout(20_000),
                  )
                : { details: [], withdrawn: [], more: false };
            const details = [...kept, ...fetched.details].slice(
                0,
                DETAILS_KEPT,
            );
            const withdrawn = [...withdrawnBefore, ...fetched.withdrawn].slice(
                0,
                500,
            );
            const ids = newAdvisoryIds(
                watch.checkedAt && watch.packages,
                snapshot.packages,
            ).filter((id) => !withdrawn.includes(id));
            // Alert on what asks to be acted on now, or what could not be
            // rated yet; the rest waits on the report.
            const byId = new Map(details.map((d) => [d.id, d]));
            const urgent = ids.filter((id) =>
                snapshot.packages.some(
                    (p) =>
                        p.ids.includes(id) &&
                        (!byId.has(id) ||
                            urgencyOf([byId.get(id)], !!p.dev) === 'now'),
                ),
            );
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
            const scanId = String(scan._id);
            if (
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
                        ids: [
                            ...newRuntimes.map((r) => 'Node.js ' + r.version),
                            ...urgent,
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
                    withdrawn,
                    scanId,
                    checkedAt: new Date(),
                    failed: false,
                    nextCheck: new Date(now.getTime() + 15 * 60_000),
                },
                $unset: { claim: 1 },
            });
        } catch {
            await this.monitors.updateOne(owned, {
                $set: {
                    failed: true,
                    nextCheck: new Date(now.getTime() + 5 * 60_000),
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
