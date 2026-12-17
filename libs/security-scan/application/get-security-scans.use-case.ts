import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import { repositoryHost } from '@libs/issues/domain/scan-fingerprint';
import {
    INTEGRATION_CONFIG_SERVICE_TOKEN,
    IIntegrationConfigService,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { isValidObjectId } from 'mongoose';

import { SecurityScanRecord } from '../domain/security-scan.types';
import {
    ISecurityScanRepository,
    SECURITY_SCAN_REPOSITORY_TOKEN,
    StaleScanWindows,
    ScanRepositoryKey,
} from '../infrastructure/security-scan.repository';

/**
 * A running scan writes to its record after every unit, and one job runs at
 * most 34 minutes: an hour of silence means the worker running it is gone. A
 * queued one (new, or between two jobs) waits as long as the queue's backlog,
 * so it is given a day before its job is taken as lost.
 */
export const STALE_SCAN_AFTER: StaleScanWindows = {
    runningMs: 60 * 60 * 1000,
    queuedMs: 24 * 60 * 60 * 1000,
};

@Injectable()
export class GetSecurityScansUseCase {
    constructor(
        @Inject(SECURITY_SCAN_REPOSITORY_TOKEN)
        private readonly scans: ISecurityScanRepository,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly configs: IIntegrationConfigService,
    ) {}

    /**
     * The repositories behind the ids a caller may see, by platform, host and
     * id. Legacy permission ids identify no instance: ambiguous ids fail
     * closed. Undefined ids: every repository.
     */
    async repositoryScope(
        organizationId: string,
        ids: string[] | undefined,
    ): Promise<ScanRepositoryKey[] | undefined> {
        if (ids === undefined) return undefined;
        if (!ids.length) return [];
        const configs = await this.configs.findByOrganizationAndConfigKey(
            organizationId,
            IntegrationConfigKey.REPOSITORIES,
        );
        const allowed = new Set(ids);
        const byId = new Map<string, Map<string, ScanRepositoryKey>>();
        for (const config of configs) {
            const platform = config.integration?.platform;
            if (!platform || !Array.isArray(config.configValue)) continue;
            for (const repository of config.configValue) {
                const id = String(repository?.id);
                if (!allowed.has(id)) continue;
                const host = repositoryHost(repository.http_url);
                const key = { id, platform, host };
                const candidates = byId.get(id) ?? new Map();
                candidates.set(JSON.stringify(key), key);
                byId.set(id, candidates);
            }
        }
        return [...byId.values()].flatMap((candidates) =>
            candidates.size === 1 && [...candidates.values()][0].host
                ? [...candidates.values()]
                : [],
        );
    }

    /** `repositoryIds` = the repositories the caller may see; undefined = all. */
    async list(
        organizationId: string,
        repositoryIds: string[] | undefined,
        limit = 20,
        issueRepositoryIds: string[] | null = [],
    ): Promise<SecurityScanRecord[]> {
        await this.scans.failStale(organizationId, STALE_SCAN_AFTER);
        const scope = await this.repositoryScope(organizationId, repositoryIds);
        const records = await this.scans.findRecent(
            organizationId,
            scope,
            Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 100) : 20,
        );
        if (
            !records.some(
                (r) =>
                    r.contractReport ||
                    r.applicationReport ||
                    r.businessPolicies?.length ||
                    r.customInstructions ||
                    r.instructionReview,
            )
        )
            return records;
        const issues = await this.repositoryScope(
            organizationId,
            issueRepositoryIds ?? undefined,
        );
        return records.map((record) =>
            this.visibleReport(record, scope, issues),
        );
    }

    async get(
        organizationId: string,
        scanId: string,
        repositoryIds: string[] | undefined,
        issueRepositoryIds: string[] | null = [],
    ): Promise<SecurityScanRecord> {
        // Not an id a scan could have: as unknown as one that does not exist.
        const scan = isValidObjectId(scanId)
            ? await this.scans.findById(scanId)
            : null;
        const scope = await this.repositoryScope(organizationId, repositoryIds);
        if (
            !scan ||
            scan.organizationId !== organizationId ||
            (scope &&
                !scope.some((r) => this.matchesRepository(r, scan.repository)))
        ) {
            throw new NotFoundException('Security scan not found.');
        }
        if (
            !scan.contractReport &&
            !scan.applicationReport &&
            !scan.instructionReview &&
            !scan.businessPolicies?.length &&
            !scan.customInstructions
        )
            return scan;
        const issues = await this.repositoryScope(
            organizationId,
            issueRepositoryIds ?? undefined,
        );
        return this.visibleReport(scan, scope, issues);
    }

    private visibleReport(
        scan: SecurityScanRecord,
        scope: ScanRepositoryKey[] | undefined,
        issues: ScanRepositoryKey[] | undefined,
    ) {
        const report = scan.contractReport;

        // Each scope as a set of identities: one lookup per finding side.
        const keyOf = (r: { id: string; platform: string; host: string }) =>
            JSON.stringify([r.platform, r.host, r.id]);
        const allowedSets = [scope, issues]
            .filter((allowed): allowed is ScanRepositoryKey[] => !!allowed)
            .map((allowed) => new Set(allowed.map(keyOf)));
        const visible = (repo: ScanRepositoryKey) =>
            allowedSets.every((allowed) => allowed.has(keyOf(repo)));
        // List results omit the inventory sources. Never show derived text if
        // the reader cannot see the underlying repositories and issues.
        if (
            !visible(scan.repository) ||
            ((scan.includeLinkedRepositories ||
                (scan.contextProfile &&
                    scan.contextProfile !== 'repository')) &&
                allowedSets.length)
        ) {
            const {
                businessPolicies: _policies,
                customInstructions: _instructions,
                instructionReview: _review,
                ...rest
            } = scan;
            scan = rest;
        }
        if (
            scan.applicationReport &&
            (!visible(scan.repository) ||
                scan.applicationReport.sources.some(
                    (s) => !visible(s.repository),
                ) ||
                (scan.contextProfile !== 'repository' &&
                    (scope !== undefined || issues !== undefined)))
        ) {
            const {
                applicationReport: _hidden,
                instructionReview: _review,
                ...rest
            } = scan;
            scan = rest;
        }
        if (!report) return scan;
        if (!visible(scan.repository)) {
            const { contractReport: _contractReport, ...rest } = scan;
            return rest;
        }
        const findings = report.findings.filter(
            (finding) =>
                visible(finding.publisher.repository) &&
                visible(finding.subscriber.repository),
        );
        const serviceLinks = report.serviceLinks?.filter(
            ({ from, to }) =>
                visible(from.repository) && visible(to.repository),
        );
        const hidden =
            findings.length < report.findings.length ||
            serviceLinks?.length !== report.serviceLinks?.length;
        return {
            ...scan,
            contractReport: {
                ...report,
                serviceLinks,
                findings,
                // How many repositories were reviewed says something about
                // the ones this reader cannot see: not shown once any finding
                // is hidden from them.
                repositoriesReviewed: hidden
                    ? undefined
                    : report.repositoriesReviewed,
                partial: report.partial || hidden,
            },
        };
    }

    private matchesRepository(
        candidate: ScanRepositoryKey,
        repository: { id: string; platform: string; host: string },
    ): boolean {
        return (
            candidate.id === repository.id &&
            candidate.platform === repository.platform &&
            candidate.host === repository.host
        );
    }
}
