import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import { shSingleQuote } from '@libs/code-review/infrastructure/adapters/services/shell-quote';
import { loadCodeReviewConfigValue } from '@libs/code-review/application/use-cases/custom-agents/custom-agent-context';
import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import {
    CODE_BASE_CONFIG_SERVICE_TOKEN,
    type ICodeBaseConfigService,
} from '@libs/code-review/domain/contracts/CodeBaseConfigService.contract';
import { MAX_LINKED_REPOSITORIES } from '@libs/ee/linked-repositories/domain/linked-repository.types';
import {
    LICENSE_SERVICE_TOKEN,
    type ILicenseService,
} from '@libs/ee/license/interfaces/license.interface';
import { isTeamsOrEnterpriseTierAllowed } from '@libs/ee/license/tier/teams-or-enterprise-tier-policy';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    USER_SERVICE_TOKEN,
    type IUsersService,
} from '@libs/identity/domain/user/contracts/user.service.contract';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import {
    INTEGRATION_CONFIG_SERVICE_TOKEN,
    type IIntegrationConfigService,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import { repositoryHost } from '@libs/issues/domain/scan-fingerprint';
import {
    PARAMETERS_SERVICE_TOKEN,
    type IParametersService,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import {
    SANDBOX_LEASE_MANAGER_TOKEN,
    type ISandboxLeaseManager,
} from '@libs/sandbox/domain/contracts/sandbox-lease-manager.contract';
import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';
import type {
    readRabbitEndpoints,
    ContractRepository,
    RabbitContractReport,
} from '../domain/rabbit-contract';
import type { SecurityScanRecord } from '../domain/security-scan.types';
import { GetSecurityScansUseCase } from './get-security-scans.use-case';

type Key = Pick<ContractRepository, 'id' | 'platform' | 'host'>;
export const sameContractRepo = (a: Key, b: Key) =>
    a.id === b.id && a.platform === b.platform && a.host === b.host;
type Snapshot = ReturnType<typeof readRabbitEndpoints>;
type LinkedSnapshots = { snapshots: Snapshot[]; partial: boolean };

function repositoryPath(url: string) {
    return new URL(url).pathname.replace(/\/?$/, '').replace(/\.git$/i, '');
}

async function snapshot(
    sandbox: SandboxInstance,
    repo: Omit<ContractRepository, 'revision'>,
    signal?: AbortSignal,
): Promise<Snapshot> {
    const { readRabbitEndpoints } = await import('../domain/rabbit-contract');
    const git = (args: string) =>
        sandbox.run('git -C ' + shSingleQuote(sandbox.repoDir) + ' ' + args, {
            timeoutMs: 10000,
            signal,
        });
    const head = await git('rev-parse HEAD');
    const revision = head.stdout.trim();
    if (
        head.exitCode !== 0 ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)
    )
        throw new Error('Missing revision');
    const match = await git(
        `grep -Ilz --no-textconv -F -e '@golevelup/nestjs-rabbitmq' ${revision} -- '*.ts'`,
    );
    if (match.exitCode === 1) return { endpoints: [], partial: false };
    if (match.exitCode !== 0)
        throw new Error('Could not inspect the source tree');
    const paths = match.stdout.split('\0');
    let partial = paths.pop() !== '' || paths.length > 200;
    const endpoints: Snapshot['endpoints'] = [];
    for (const entry of paths.slice(0, 200)) {
        signal?.throwIfAborted();
        if (!entry.startsWith(revision + ':')) {
            partial = true;
            continue;
        }
        const file = entry.slice(revision.length + 1);
        const object = shSingleQuote(entry);
        const size = await git('cat-file -s ' + object);
        if (size.exitCode !== 0 || Number(size.stdout) > 192 * 1024) {
            partial = true;
            continue;
        }
        const blob = await git('cat-file blob ' + object + ' | base64');
        const bytes = Buffer.from(blob.stdout, 'base64');
        if (blob.exitCode !== 0 || bytes.length !== Number(size.stdout)) {
            partial = true;
            continue;
        }
        const read = readRabbitEndpoints(
            { ...repo, revision },
            file,
            bytes.toString('utf8'),
        );
        partial ||= read.partial;
        endpoints.push(...read.endpoints);
        if (endpoints.length > 2000)
            return { endpoints: endpoints.slice(0, 2000), partial: true };
    }
    return { endpoints, partial };
}

@Injectable()
export class LinkedRabbitContracts {
    constructor(
        @Inject(USER_SERVICE_TOKEN) private readonly users: IUsersService,
        private readonly authorization: AuthorizationService,
        private readonly scanReads: GetSecurityScansUseCase,
        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parameters: IParametersService,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrations: IIntegrationConfigService,
        @Inject(LICENSE_SERVICE_TOKEN)
        private readonly license: ILicenseService,
        @Inject(CODE_BASE_CONFIG_SERVICE_TOKEN)
        private readonly codeConfig: ICodeBaseConfigService,
        private readonly git: CodeManagementService,
        @Inject(SANDBOX_LEASE_MANAGER_TOKEN)
        private readonly leases: ISandboxLeaseManager,
    ) {}

    async scope(scan: SecurityScanRecord) {
        const userId = scan.requestedBy?.userId;
        const owner =
            userId &&
            (await this.users.findOne({
                uuid: userId,
                organization: { uuid: scan.organizationId },
            }));
        if (!owner) return [];
        const user = owner.toObject();
        const [createScope, ...readScopes] = await Promise.all([
            this.authorization.getRepositoryScope({
                user,
                action: Action.Create,
                resource: ResourceType.SecurityScan,
            }),
            this.authorization.getRepositoryScope({
                user,
                action: Action.Read,
                resource: ResourceType.SecurityScan,
            }),
            this.authorization.getRepositoryScope({
                user,
                action: Action.Read,
                resource: ResourceType.Issues,
            }),
        ]);
        if (createScope !== null) {
            const writable = await this.scanReads.repositoryScope(
                scan.organizationId,
                createScope,
            );
            if (
                !writable?.some((key) => sameContractRepo(key, scan.repository))
            )
                return [];
        }
        const restricted = readScopes.filter((ids) => ids !== null);
        return this.scanReads.repositoryScope(
            scan.organizationId,
            restricted[0]?.filter((id) =>
                restricted.every((ids) => ids.includes(id)),
            ),
        );
    }

    /** Linked source is read in its own short-lived checkout, before the origin
     * checkout is acquired. The main scan only ever receives its own repository. */
    async prepare(
        scan: SecurityScanRecord,
        scope: Key[] | undefined,
        signal?: AbortSignal,
    ): Promise<LinkedSnapshots> {
        const deadline = AbortSignal.timeout(120_000);
        const readSignal = signal
            ? AbortSignal.any([signal, deadline])
            : deadline;
        const result: LinkedSnapshots = { snapshots: [], partial: false };
        const org = {
            organizationId: scan.organizationId,
            teamId: scan.teamId,
        };
        try {
            if (
                !isTeamsOrEnterpriseTierAllowed(
                    await this.license.validateOrganizationLicense(org),
                )
            )
                return { ...result, partial: true };
            const value = await loadCodeReviewConfigValue(this.parameters, org);
            const settings = value?.repositories?.find(
                (r) => r.id === scan.repository.id,
            );
            const file =
                settings?.configs?.kodusConfigFileOverridesWebPreferences ===
                true
                    ? await this.codeConfig.getKodusConfigFile({
                          organizationAndTeamData: org,
                          repository: scan.repository,
                          defaultBranch: scan.repository.defaultBranch,
                          overrideConfig: true,
                          throwOnReadError: true,
                      })
                    : undefined;
            const links =
                file?.linkedRepositories ??
                settings?.configs?.linkedRepositories ??
                value?.configs?.linkedRepositories ??
                [];
            if (!links.length) return result;
            const configs =
                await this.integrations.findByOrganizationAndConfigKey(
                    scan.organizationId,
                    IntegrationConfigKey.REPOSITORIES,
                );
            const connected = configs.flatMap((config) =>
                config.team?.uuid === scan.teamId &&
                config.integration?.uuid &&
                Array.isArray(config.configValue)
                    ? config.configValue.map((r) => ({
                          id: String(r.id),
                          name: String(r.name),
                          fullName: String(
                              r.full_name ||
                                  [r.organizationName, r.name]
                                      .filter(Boolean)
                                      .join('/'),
                          ),
                          url: r.http_url,
                          host: repositoryHost(r.http_url),
                          platform: config.integration.platform,
                          integrationId: config.integration.uuid,
                      }))
                    : [],
            );
            const seen = new Set<string>();
            for (const link of links) {
                readSignal.throwIfAborted();
                if (!link?.repository || typeof link.repository !== 'string') {
                    result.partial = true;
                    continue;
                }
                const matches = connected.filter(
                    (r) =>
                        r.fullName.toLowerCase() ===
                        link.repository.trim().toLowerCase(),
                );
                const repo = matches[0];
                if (
                    matches.length !== 1 ||
                    !repo.host ||
                    !repo.platform ||
                    (scope &&
                        !scope.some((allowed) =>
                            sameContractRepo(allowed, repo),
                        ))
                ) {
                    result.partial = true;
                    continue;
                }
                if (
                    sameContractRepo(repo, scan.repository) ||
                    seen.has(repo.fullName)
                )
                    continue;
                if (seen.size === MAX_LINKED_REPOSITORIES) {
                    result.partial = true;
                    break;
                }
                seen.add(repo.fullName);
                try {
                    const organizationAndTeamData = {
                        ...org,
                        integrationId: repo.integrationId,
                    };
                    const branch =
                        link.ref ||
                        (await this.git.getDefaultBranch(
                            {
                                organizationAndTeamData,
                                repository: repo,
                                strict: true,
                            },
                            repo.platform,
                        ));
                    if (
                        typeof branch !== 'string' ||
                        !branch ||
                        !/^[A-Za-z0-9][\w./-]*$/.test(branch)
                    )
                        throw new Error('Unreadable ref');
                    const clone = await this.git.getCloneParams(
                        {
                            organizationAndTeamData,
                            repository: { ...repo, defaultBranch: branch },
                        },
                        repo.platform,
                    );
                    if (
                        !clone?.url ||
                        repositoryHost(clone.url) !== repo.host ||
                        repositoryPath(clone.url) !== repositoryPath(repo.url)
                    )
                        throw new Error('Unverified repository URL');
                    const { sandbox } = await this.leases.acquire(
                        `${scan.organizationId}:${repo.id}:contract-${randomUUID()}`,
                        'security-scan-contract',
                        180_000,
                        {
                            cloneUrl: clone.url,
                            authToken: clone.auth?.token ?? '',
                            authUsername: clone.auth?.username,
                            platform: repo.platform as PlatformType,
                            branch: branch.replace(/^refs\/heads\//, ''),
                            ...(/^[a-f\d]{40}$/i.test(branch) && {
                                checkoutSha: branch,
                            }),
                            ...org,
                        },
                        { signal: readSignal },
                    );
                    try {
                        result.snapshots.push(
                            await snapshot(
                                sandbox,
                                {
                                    id: repo.id,
                                    platform: repo.platform,
                                    host: repo.host,
                                    fullName: repo.fullName,
                                },
                                readSignal,
                            ),
                        );
                    } finally {
                        await sandbox.cleanup();
                    }
                } catch {
                    signal?.throwIfAborted();
                    result.partial = true;
                }
            }
        } catch {
            signal?.throwIfAborted();
            result.partial = true;
        }
        return result;
    }

    async compare(
        scan: SecurityScanRecord,
        sandbox: SandboxInstance,
        linked: LinkedSnapshots,
        signal?: AbortSignal,
    ): Promise<RabbitContractReport> {
        const report: RabbitContractReport = {
            repositoriesReviewed: linked.snapshots.length,
            findings: [],
            partial: linked.partial,
        };
        if (!linked.snapshots.length) return report;
        try {
            const { id, platform, host, fullName } = scan.repository;
            const { compareRabbitContracts } =
                await import('../domain/rabbit-contract');
            const deadline = AbortSignal.timeout(60_000);
            const readSignal = signal
                ? AbortSignal.any([signal, deadline])
                : deadline;
            const origin = await snapshot(
                sandbox,
                { id, platform, host, fullName },
                readSignal,
            );
            report.partial ||= origin.partial;
            for (const other of linked.snapshots) {
                report.partial ||= other.partial;
                const room = 250 - report.findings.length;
                const findings = compareRabbitContracts(
                    origin.endpoints,
                    other.endpoints,
                    room + 1,
                );
                report.findings.push(...findings.slice(0, room));
                report.partial ||= findings.length > room;
            }
        } catch {
            signal?.throwIfAborted();
            report.partial = true;
        }
        return report;
    }
}
