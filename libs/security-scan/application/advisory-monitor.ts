import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { inventory } from '../domain/application-report';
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
import { newAdvisoryIds, publishedAdvisories } from '../domain/npm-advisories';
import { AdvisoryMonitorModel } from '../infrastructure/advisory-monitor.model';
import { SecurityScanModel } from '../infrastructure/security-scan.model';
import { DeepScanGate } from './deep-scan.gate';
import {
    LinkedRabbitContracts,
    sameContractRepo,
} from './linked-rabbit-contracts';
import { StartSecurityScanUseCase } from './start-security-scan.use-case';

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
        private readonly git?: CodeManagementService,
    ) {}

    async status(scan: SecurityScanRecord) {
        const monitor = await this.monitors.findById(keyOf(scan)).lean().exec();
        if (!monitor) return { enabled: false };
        // A historical report must not expose packages from a different checkout.
        return {
            enabled: true,
            failed: !!monitor.failed,
            ...(monitor.scanId === scan.uuid
                ? {
                      tracked: monitor.packages?.length,
                      fixes: monitor.fixes,
                      checkedAt: monitor.checkedAt,
                      partial: monitor.partial,
                      packages: monitor.packages?.filter((p) => p.ids.length),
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
            if (!scan || !source) throw Error('No inventory');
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
                            !/(^|\/)(package-lock\.json|pnpm-lock\.yaml)$/.test(
                                path,
                            ) ||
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
                    source = updated;
                    refreshed = { scanId, sha: merge.sha, source };
                    applied = true;
                }
            }
            const snapshot = await publishedAdvisories(
                source,
                AbortSignal.timeout(20_000),
            );
            const ids = newAdvisoryIds(
                watch.checkedAt && watch.packages,
                snapshot.packages,
            );
            if (newer && snapshot.partial)
                throw Error('Incomplete advisory coverage');
            // A withdrawn bulletin alone is not a dependency fix by this PR.
            const remaining = new Set(
                snapshot.packages.map((p) => p.name + '@' + p.version),
            );
            const retainedIds = new Set(
                watch.packages
                    ?.filter((p) => remaining.has(p.name + '@' + p.version))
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
            if (ids.length && (await this.monitors.exists(owned))) {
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
                        count: ids.length,
                        ids: ids.slice(0, 3),
                    },
                });
            }
            await this.monitors.updateOne(owned, {
                $set: {
                    ...snapshot,
                    fixes,
                    ...(newer ? { refreshed } : {}),
                    scanId,
                    checkedAt: new Date(),
                    failed: false,
                    nextCheck: new Date(now.getTime() + 15 * 60_000),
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
