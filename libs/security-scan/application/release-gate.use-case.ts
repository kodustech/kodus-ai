import {
    BadRequestException,
    Inject,
    Injectable,
    NotFoundException,
} from '@nestjs/common';

import {
    IIssuesService,
    ISSUES_SERVICE_TOKEN,
} from '@libs/issues/domain/contracts/issues.service.contract';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import {
    gateConcerns,
    gateCoverage,
    gateStaleness,
    partialCause,
    releaseGate,
    scanIsPartial,
    type GateScan,
    type GateSeverity,
    type GateVerdict,
} from '../domain/release-gate';
import type { SecurityScanRecord } from '../domain/security-scan.types';
import {
    ISecurityScanRepository,
    SECURITY_SCAN_REPOSITORY_TOKEN,
} from '../infrastructure/security-scan.repository';
import {
    ISecurityScanScheduleRepository,
    SECURITY_SCAN_SCHEDULE_REPOSITORY_TOKEN,
} from '../infrastructure/security-scan-schedule.repository';
import { GetSecurityScansUseCase } from './get-security-scans.use-case';

export type ReleaseGateAnswer = GateVerdict & {
    repository: { id: string; name: string; fullName: string };
};

@Injectable()
export class ReleaseGateUseCase {
    constructor(
        @Inject(SECURITY_SCAN_REPOSITORY_TOKEN)
        private readonly scans: ISecurityScanRepository,
        @Inject(ISSUES_SERVICE_TOKEN)
        private readonly issues: IIssuesService,
        private readonly getScans: GetSecurityScansUseCase,
        @Inject(SECURITY_SCAN_SCHEDULE_REPOSITORY_TOKEN)
        private readonly schedules: ISecurityScanScheduleRepository,
    ) {}

    /**
     * The gate of one repository the key reaches. `reach` is the key's own
     * list: a repository outside it, or one the org does not hold, is "not
     * found", never told apart, so the route says nothing of what exists.
     */
    async check(params: {
        organizationId: string;
        reach: string[];
        repository: string;
        failOn?: GateSeverity;
        /** A validated commit (7 to 40 hex): the scan must be of it. */
        commit?: string;
        /** The scan must have finished within this many seconds. */
        maxAgeSeconds?: number;
    }): Promise<ReleaseGateAnswer> {
        const wanted = params.repository.trim().toLowerCase();
        const notFound = new NotFoundException('Repository not found');
        if (!wanted || !params.reach.length) throw notFound;
        // Only repositories one platform instance names unambiguously.
        const reached = await this.getScans.namedRepositories(
            params.organizationId,
            params.reach,
        );
        const byName = reached.filter(
            (r) => r.fullName.toLowerCase() === wanted,
        );
        const byId = reached.find((r) => r.key.id.toLowerCase() === wanted);
        // The same name on two platforms: answering for either could pass the
        // release of the other.
        if (!byId && byName.length > 1)
            throw new BadRequestException(
                'More than one repository this key reaches has that name: use the repository id.',
            );
        const named = byId ?? byName[0];
        if (!named) throw notFound;
        const { key } = named;
        // Asked of the repository directly: a window of recent scans of the
        // organization loses the code scan under newer ones of other kinds.
        const latest = await this.scans.findLatestCodeScan(
            params.organizationId,
            key,
        );
        const schedule = await this.schedules.find(params.organizationId, key);
        const scheduleFailing = !!schedule?.enabled && !!schedule.lastErrorCode;
        const issues = await this.issues.findOpenScanFindingVerdicts({
            organizationId: params.organizationId,
            repositoryPlatform: key.platform as PlatformType,
            repositoryHost: key.host,
            repositoryId: key.id,
        });
        // The report that holds the concerns can be another scan than the
        // code one: the real ones have no code analysis.
        const evidence = await this.scans.findLatestContextEvidence(
            params.organizationId,
            key,
        );
        const now = Date.now();
        const ageOf = (finishedAt?: string) => {
            const at = finishedAt ? Date.parse(finishedAt) : NaN;
            return Number.isNaN(at)
                ? {}
                : { ageSeconds: Math.max(0, Math.floor((now - at) / 1000)) };
        };
        const verdict = releaseGate({
            issues,
            failOn: params.failOn,
            concerns: gateConcerns(evidence ?? undefined, { scheduleFailing }),
            ...(evidence
                ? {
                      report: {
                          scanId: evidence.uuid,
                          ...(evidence.finishedAt
                              ? { finishedAt: evidence.finishedAt }
                              : {}),
                          ...(evidence.commitSha
                              ? { commitSha: evidence.commitSha }
                              : {}),
                          ...ageOf(evidence.finishedAt),
                      },
                  }
                : {}),
            ...(latest ? { scan: this.gateScan(latest, ageOf, params) } : {}),
        });
        return {
            repository: {
                id: key.id,
                name: named.name,
                fullName: named.fullName,
            },
            ...verdict,
        };
    }

    private gateScan(
        latest: SecurityScanRecord,
        ageOf: (finishedAt?: string) => { ageSeconds?: number },
        asked: { commit?: string; maxAgeSeconds?: number },
    ): GateScan {
        const age = ageOf(latest.finishedAt);
        const partial = scanIsPartial(latest);
        const cause = partialCause(latest);
        const coverage = gateCoverage(latest);
        const staleness = gateStaleness(
            { commitSha: latest.commitSha, ...age },
            asked,
        );
        return {
            id: latest.uuid,
            status: latest.status,
            ...(latest.finishedAt ? { finishedAt: latest.finishedAt } : {}),
            ...age,
            ...(latest.commitSha ? { commitSha: latest.commitSha } : {}),
            partial,
            ...(cause ? { partialCause: cause } : {}),
            ...(coverage ? { coverage } : {}),
            ...(staleness ? { staleness } : {}),
        };
    }
}
