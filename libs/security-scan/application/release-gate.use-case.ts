import { Inject, Injectable, NotFoundException } from '@nestjs/common';

import {
    IIssuesService,
    ISSUES_SERVICE_TOKEN,
} from '@libs/issues/domain/contracts/issues.service.contract';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import {
    releaseGate,
    scanIsPartial,
    type GateSeverity,
    type GateVerdict,
} from '../domain/release-gate';
import { SecurityScanStatus } from '../domain/security-scan.types';
import {
    ISecurityScanRepository,
    SECURITY_SCAN_REPOSITORY_TOKEN,
} from '../infrastructure/security-scan.repository';
import { GetSecurityScansUseCase } from './get-security-scans.use-case';

/** Scans looked through for the repository's latest finished code read. */
const RECENT_SCANS = 100;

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
    }): Promise<ReleaseGateAnswer> {
        const wanted = params.repository.trim().toLowerCase();
        const notFound = new NotFoundException('Repository not found');
        if (!wanted || !params.reach.length) throw notFound;
        // Only repositories one platform instance names unambiguously.
        const named = (
            await this.getScans.namedRepositories(
                params.organizationId,
                params.reach,
            )
        ).find((r) =>
            [r.key.id, r.fullName].some((v) => v.toLowerCase() === wanted),
        );
        if (!named) throw notFound;
        const { key } = named;
        const recent = await this.scans.findRecent(
            params.organizationId,
            [key],
            RECENT_SCANS,
        );
        const ofKey = recent.filter(
            ({ repository: r }) =>
                r.id === key.id &&
                r.platform === key.platform &&
                (r.host ?? '') === key.host,
        );
        // The latest scan that finished reading code: one without the code
        // analysis says nothing of code findings.
        const latest = ofKey.find(
            (s) =>
                (s.status === SecurityScanStatus.COMPLETED ||
                    s.status === SecurityScanStatus.STOPPED_BY_BUDGET) &&
                (!s.analyses || s.analyses.includes('code')),
        );
        const issues = await this.issues.findOpenScanFindingVerdicts({
            organizationId: params.organizationId,
            repositoryPlatform: key.platform as PlatformType,
            repositoryHost: key.host,
            repositoryId: key.id,
        });
        const verdict = releaseGate({
            issues,
            failOn: params.failOn,
            ...(latest
                ? {
                      scan: {
                          id: latest.uuid,
                          status: latest.status,
                          ...(latest.finishedAt
                              ? { finishedAt: latest.finishedAt }
                              : {}),
                          ...(latest.commitSha
                              ? { commitSha: latest.commitSha }
                              : {}),
                          partial: scanIsPartial(latest),
                      },
                  }
                : {}),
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
}
