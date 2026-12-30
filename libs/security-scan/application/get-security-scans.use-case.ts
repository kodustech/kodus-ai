import { isCloudTarget } from '../domain/cloud-target';
import { AcceptedRisks } from './accepted-risks';
import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import { repositoryHost } from '@libs/issues/domain/scan-fingerprint';
import {
    INTEGRATION_CONFIG_SERVICE_TOKEN,
    IIntegrationConfigService,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import {
    Inject,
    Injectable,
    NotFoundException,
    Optional,
} from '@nestjs/common';
import { isValidObjectId } from 'mongoose';

import {
    fixPrompt,
    cloudRequestedOf,
    liveCheckOf,
    repositoryChecks,
    visiblePlaces,
    type CheckIssue,
} from '../domain/repository-checks';
import {
    SecurityScanRecord,
    SecurityScanReportView,
    SecurityScanStatus,
} from '../domain/security-scan.types';
import {
    ISecurityScanRepository,
    SECURITY_SCAN_REPOSITORY_TOKEN,
    StaleScanWindows,
    RepositorySelection,
    ScannedRepository,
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

export type RepositoryChecks = {
    repository: { id: string; name: string; fullName: string };
    scanId: string;
    finishedAt?: string;
    /** The scan could not read every file it knows: fewer checks ran. */
    partial: boolean;
    issues: CheckIssue[];
    /** Checks the team accepted until a review date, left out of issues. */
    accepted?: number;
    /** Empty when there is nothing to fix. */
    prompt: string;
};

/**
 * The `parts` a read of one scan asks for. Exact and opt-in: any other value,
 * a repeated one or none reads the whole scan, as before.
 */
export function scanReadParts(value: unknown): 'report' | undefined {
    return value === 'report' ? 'report' : undefined;
}

@Injectable()
export class GetSecurityScansUseCase {
    constructor(
        @Inject(SECURITY_SCAN_REPOSITORY_TOKEN)
        private readonly scans: ISecurityScanRepository,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly configs: IIntegrationConfigService,
        @Optional() private readonly accepted?: AcceptedRisks,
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
        return (await this.namedRepositories(organizationId, ids)).map(
            ({ key }) => key,
        );
    }

    /**
     * The same repositories with the names their integration gives them, so a
     * caller can name one before it was ever scanned.
     */
    async namedRepositories(
        organizationId: string,
        ids: string[],
    ): Promise<{ key: ScanRepositoryKey; name: string; fullName: string }[]> {
        if (!ids.length) return [];
        const configs = await this.configs.findByOrganizationAndConfigKey(
            organizationId,
            IntegrationConfigKey.REPOSITORIES,
        );
        const allowed = new Set(ids);
        const byId = new Map<
            string,
            Map<
                string,
                { key: ScanRepositoryKey; name: string; fullName: string }
            >
        >();
        for (const config of configs) {
            const platform = config.integration?.platform;
            if (!platform || !Array.isArray(config.configValue)) continue;
            for (const repository of config.configValue) {
                const id = String(repository?.id);
                if (!allowed.has(id)) continue;
                const host = repositoryHost(repository.http_url);
                const key = { id, platform, host };
                const candidates = byId.get(id) ?? new Map();
                candidates.set(JSON.stringify(key), {
                    key,
                    name: String(repository?.name ?? ''),
                    fullName: String(
                        repository?.full_name ?? repository?.name ?? '',
                    ),
                });
                byId.set(id, candidates);
            }
        }
        return [...byId.values()].flatMap((candidates) =>
            candidates.size === 1 && [...candidates.values()][0].key.host
                ? [...candidates.values()]
                : [],
        );
    }

    /** Every repository the caller may see that a scan ever ran on. */
    async scannedRepositories(
        organizationId: string,
        repositoryIds: string[] | undefined,
        { cloudAccounts = false }: { cloudAccounts?: boolean } = {},
    ): Promise<ScannedRepository[]> {
        return this.scans.findScannedRepositories(
            organizationId,
            await this.repositoryScope(organizationId, repositoryIds),
            cloudAccounts,
        );
    }

    /** `repositoryIds` = the repositories the caller may see; undefined = all. */
    async list(
        organizationId: string,
        repositoryIds: string[] | undefined,
        limit = 20,
        issueRepositoryIds: string[] | null = [],
        {
            cloudAccounts = false,
            repository,
        }: {
            cloudAccounts?: boolean;
            /** Only this repository's scans. */
            repository?: RepositorySelection;
        } = {},
    ): Promise<SecurityScanRecord[]> {
        await this.scans.failStale(organizationId, STALE_SCAN_AFTER);
        const scope = await this.repositoryScope(organizationId, repositoryIds);
        const listOptions: [RepositorySelection?, boolean?] = cloudAccounts
            ? [repository, true]
            : repository
              ? [repository]
              : [];
        const records = await this.scans.findRecent(
            organizationId,
            scope,
            Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 100) : 20,
            ...listOptions,
        );
        if (
            !records.some(
                (r) =>
                    r.contractReport ||
                    r.applicationReport ||
                    r.cloudProgress?.length ||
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
            this.visibleReport(record, scope, issues, cloudAccounts),
        );
    }

    async get(
        organizationId: string,
        scanId: string,
        repositoryIds: string[] | undefined,
        issueRepositoryIds: string[] | null = [],
        { cloudAccounts = false }: { cloudAccounts?: boolean } = {},
    ): Promise<SecurityScanRecord> {
        return this.load(
            organizationId,
            scanId,
            repositoryIds,
            issueRepositoryIds,
            cloudAccounts,
            false,
        );
    }

    /**
     * `get` without the run's working state and the data manifest: what the
     * report views read, read under the same rules.
     */
    async getReport(
        organizationId: string,
        scanId: string,
        repositoryIds: string[] | undefined,
        issueRepositoryIds: string[] | null = [],
        { cloudAccounts = false }: { cloudAccounts?: boolean } = {},
    ): Promise<SecurityScanReportView> {
        const {
            units: _units,
            progress: _progress,
            dataManifest: _manifest,
            ...report
        } = await this.load(
            organizationId,
            scanId,
            repositoryIds,
            issueRepositoryIds,
            cloudAccounts,
            true,
        );
        return report;
    }

    private async load(
        organizationId: string,
        scanId: string,
        repositoryIds: string[] | undefined,
        issueRepositoryIds: string[] | null,
        cloudAccounts: boolean,
        reportOnly: boolean,
    ): Promise<SecurityScanRecord> {
        // Not an id a scan could have: as unknown as one that does not exist.
        const scan = isValidObjectId(scanId)
            ? await (reportOnly
                  ? this.scans.findById(scanId, { reportOnly })
                  : this.scans.findById(scanId))
            : null;
        const scope = await this.repositoryScope(organizationId, repositoryIds);
        if (
            !scan ||
            scan.organizationId !== organizationId ||
            // The team's cloud accounts are no repository: who manages the
            // connections sees their scans, whatever repositories they see.
            (isCloudTarget(scan.repository)
                ? !cloudAccounts
                : scope &&
                  !scope.some((r) =>
                      this.matchesRepository(r, scan.repository),
                  ))
        ) {
            throw new NotFoundException('Security scan not found.');
        }
        if (
            !scan.contractReport &&
            !scan.applicationReport &&
            !scan.cloudProgress?.length &&
            !scan.instructionReview &&
            !scan.dataManifest &&
            !scan.businessPolicies?.length &&
            !scan.customInstructions
        )
            return scan;
        const issues = await this.repositoryScope(
            organizationId,
            issueRepositoryIds ?? undefined,
        );
        return this.visibleReport(scan, scope, issues, cloudAccounts);
    }

    /**
     * The deterministic checks of each repository's latest finished scan the
     * caller may read, with a prompt for the developer's own coding agent.
     * `repository` narrows to one (id, name or owner/name); `keys` to some
     * issues. Read through `get`, so a report is shown under the same rules.
     */
    async checks(
        organizationId: string,
        repositoryIds: string[] | undefined,
        issueRepositoryIds: string[] | null,
        filter?: {
            repository?: string;
            keys?: string[];
            /** Page of repositories, in latest-scan order: default 0, 20 and at most 50. */
            offset?: number;
            limit?: number;
        },
        /** Answer `{repositories, total}`; false keeps the plain array of old clients. */
        envelope?: false,
    ): Promise<RepositoryChecks[]>;
    async checks(
        organizationId: string,
        repositoryIds: string[] | undefined,
        issueRepositoryIds: string[] | null,
        filter: {
            repository?: string;
            keys?: string[];
            offset?: number;
            limit?: number;
        },
        envelope: true,
    ): Promise<{ repositories: RepositoryChecks[]; total: number }>;
    async checks(
        organizationId: string,
        repositoryIds: string[] | undefined,
        issueRepositoryIds: string[] | null,
        filter: {
            repository?: string;
            keys?: string[];
            offset?: number;
            limit?: number;
        } = {},
        envelope = false,
    ): Promise<
        RepositoryChecks[] | { repositories: RepositoryChecks[]; total: number }
    > {
        const wanted = filter.repository?.trim().toLowerCase();
        const latest = new Map<string, SecurityScanRecord>();
        const scans = await this.list(
            organizationId,
            repositoryIds,
            100,
            issueRepositoryIds,
        );
        // An id names one repository: a name equal to it is another one's.
        const byId = scans.some(
            ({ repository }) => String(repository.id).toLowerCase() === wanted,
        );
        for (const scan of scans) {
            if (
                scan.status !== SecurityScanStatus.COMPLETED &&
                scan.status !== SecurityScanStatus.STOPPED_BY_BUDGET
            )
                continue;
            // These checks come from the infrastructure read: a newer scan
            // without it says nothing about them, an older one with it does.
            if (scan.analyses && !scan.analyses.includes('infrastructure'))
                continue;
            const { id, name, fullName, platform, host } = scan.repository;
            if (
                wanted &&
                !(byId ? [id] : [name, fullName]).some(
                    (v) => String(v ?? '').toLowerCase() === wanted,
                )
            )
                continue;
            const key = JSON.stringify([platform, host, id]);
            if (!latest.has(key)) latest.set(key, scan);
        }
        const keys = filter.keys?.length ? new Set(filter.keys) : undefined;
        const out: RepositoryChecks[] = [];
        // The scan list reads the 100 most recent scans (see list), so the
        // repositories counted here are those with a finished scan among them.
        const scansOfRepositories = [...latest.values()];
        const pageSize = Math.min(
            Math.max(Math.trunc(filter.limit ?? 20) || 20, 1),
            50,
        );
        const offset = Math.max(Math.trunc(filter.offset ?? 0) || 0, 0);
        for (const scan of scansOfRepositories.slice(
            offset,
            offset + pageSize,
        )) {
            const full = await this.get(
                organizationId,
                scan.uuid,
                repositoryIds,
                issueRepositoryIds,
            );
            const sources = full.applicationReport?.sources;
            if (!sources?.length) continue;
            // Accepted until a review date: left out, and said so.
            const accepted = await this.accepted
                ?.activeKeys(organizationId, scan.repository)
                .catch(() => new Set<string>());
            const all = repositoryChecks(
                sources,
                liveCheckOf(
                    full.applicationReport?.accounts,
                    cloudRequestedOf(scan.analyses),
                ),
            ).filter((i) => !keys || keys.has(i.key));
            // A place is left out only by a mark of its own; the prompt is
            // written from what is left.
            const { issues, hidden } = visiblePlaces(all, accepted);
            out.push({
                repository: {
                    id: scan.repository.id,
                    name: scan.repository.name,
                    fullName: scan.repository.fullName,
                },
                scanId: scan.uuid,
                finishedAt: scan.finishedAt,
                partial: !!full.applicationReport?.partial,
                issues,
                ...(hidden ? { accepted: hidden } : {}),
                prompt: issues.length ? fixPrompt(issues) : '',
            });
        }
        return envelope
            ? { repositories: out, total: scansOfRepositories.length }
            : out;
    }

    /** Carries `hasReport` through every strip below: it holds no report content. */
    private visibleReport(
        scan: SecurityScanRecord,
        scope: ScanRepositoryKey[] | undefined,
        issues: ScanRepositoryKey[] | undefined,
        cloudAccounts = false,
    ): SecurityScanRecord {
        const hasReport = !!scan.applicationReport || !!scan.hasReport;
        const shown = markAdvisories(
            this.stripReport(scan, scope, issues, cloudAccounts),
        );
        return hasReport && !shown.hasReport
            ? { ...shown, hasReport: true }
            : shown;
    }

    private stripReport(
        scan: SecurityScanRecord,
        scope: ScanRepositoryKey[] | undefined,
        issues: ScanRepositoryKey[] | undefined,
        cloudAccounts = false,
    ): SecurityScanRecord {
        // Read from the accounts alone, and only their managers load it.
        if (isCloudTarget(scan.repository) && cloudAccounts) return scan;
        // A running scan's cloud outcomes name accounts: managers only.
        if (scan.cloudProgress && !cloudAccounts) {
            const { cloudProgress: _progress, ...rest } = scan;
            scan = rest;
        }
        const report = scan.contractReport;
        // What the scan read of a cloud account, and the review written from
        // it, are shown only to who may see the account check itself.
        // Told by fields the list keeps too (it leaves the report out): the
        // policy review cites the account as well.
        const readAccount =
            !!scan.applicationReport?.accounts ||
            (scan.analyses?.includes('cloud') &&
                scan.contextProfile?.startsWith('c_'));
        if (readAccount && !cloudAccounts) {
            const { instructionReview: _instructions, ...rest } = scan;
            scan = rest;
            if (scan.applicationReport) {
                const {
                    accounts: _accounts,
                    cloudPriorities: _priorities,
                    // The review that wrote them read the account: any chain
                    // may name it, whatever it cites.
                    attackChains: _chains,
                    uncheckedChains: _unchecked,
                    chainsSkipped: _skipped,
                    review,
                    ...application
                } = scan.applicationReport;
                const { cloud: _cloud, ...kept } = review ?? {};
                scan = {
                    ...scan,
                    applicationReport: {
                        ...application,
                        ...(review ? { review: kept } : {}),
                    },
                };
            }
        }

        // What an account said about a key found in the code (its owner,
        // state and last use) is account data, whatever else the scan read.
        if (
            !cloudAccounts &&
            scan.applicationReport?.sources?.some((source) =>
                source.secretRisks?.some((r) => r.key),
            )
        )
            scan = {
                ...scan,
                applicationReport: {
                    ...scan.applicationReport,
                    sources: scan.applicationReport.sources.map((source) =>
                        source.secretRisks?.some((r) => r.key)
                            ? {
                                  ...source,
                                  secretRisks: source.secretRisks.map(
                                      ({ key: _key, ...risk }) => risk,
                                  ),
                              }
                            : source,
                    ),
                },
            };

        // Each scope as a set of identities: one lookup per finding side.
        const keyOf = (r: { id: string; platform: string; host: string }) =>
            JSON.stringify([r.platform, r.host, r.id]);
        const allowedSets = [scope, issues]
            .filter((allowed): allowed is ScanRepositoryKey[] => !!allowed)
            .map((allowed) => new Set(allowed.map(keyOf)));
        const visible = (repo: ScanRepositoryKey) =>
            allowedSets.every((allowed) => allowed.has(keyOf(repo)));
        // Paths of linked repositories name files the reader may not see:
        // a reader limited to some repositories gets this one's paths only.
        if (
            (scan.dataManifest?.paths.some((p) => p.repo) ||
                scan.dataManifest?.refused.some((p) => p.repo)) &&
            allowedSets.length
        ) {
            const manifest = scan.dataManifest;
            const own = manifest.paths.filter((p) => !p.repo);
            scan = {
                ...scan,
                dataManifest: {
                    ...manifest,
                    paths: own,
                    refused: manifest.refused.filter((p) => !p.repo),
                    truncated:
                        (manifest.truncated ?? 0) +
                        manifest.paths.length -
                        own.length,
                },
            };
        }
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
        const serviceLinks = report.serviceLinks?.filter(
            ({ from, to }) =>
                visible(from.repository) && visible(to.repository),
        );
        const hidden = serviceLinks?.length !== report.serviceLinks?.length;
        // Only the fields of today's report: a scan stored before keeps
        // findings of a check that no longer runs.
        return {
            ...scan,
            contractReport: {
                serviceLinks,
                // How many repositories were reviewed says something about
                // the ones this reader cannot see: not shown once any link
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

/**
 * A stored source that never recorded the advisory lookup says so in the API:
 * `advisoriesChecked: false`, unless a catalog answers for it. Readers that
 * test truthiness see no change.
 */
export function markAdvisories(scan: SecurityScanRecord): SecurityScanRecord {
    const report = scan.applicationReport;
    if (
        !report?.sources?.length ||
        report.catalog ||
        report.sources.every(
            (s) => !s.packages || s.advisoriesChecked !== undefined,
        )
    )
        return scan;
    return {
        ...scan,
        applicationReport: {
            ...report,
            sources: report.sources.map((s) =>
                s.packages && s.advisoriesChecked === undefined
                    ? { ...s, advisoriesChecked: false }
                    : s,
            ),
        },
    };
}
