import { Inject, Injectable } from '@nestjs/common';
import { readContext } from './application-context';
import { isCloudTarget } from '../domain/cloud-target';
import {
    isDeepScanDeniedPath,
    type DataManifestRecorder,
} from '../domain/data-manifest';
import { runReadingExit } from './sandbox-run';
import { createLogger } from '@libs/core/log/logger';
import { randomUUID } from 'node:crypto';

import { shSingleQuote } from '@libs/code-review/infrastructure/adapters/services/shell-quote';
import { raceWithAbortSignal } from '@libs/core/workflow/infrastructure/abort-signal-race';
import { loadCodeReviewConfigValue } from '@libs/code-review/application/use-cases/custom-agents/custom-agent-context';
import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import {
    CODE_BASE_CONFIG_SERVICE_TOKEN,
    type ICodeBaseConfigService,
} from '@libs/code-review/domain/contracts/CodeBaseConfigService.contract';
import { MAX_SCAN_LINKED_REPOSITORIES } from '@libs/ee/linked-repositories/domain/linked-repository.types';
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
import { LazyLinkedRepoAccess } from '@libs/ee/linked-repositories/infrastructure/linked-repo-access';
import {
    linkedRepoRootPath,
    slugifyRepo,
} from '@libs/ee/linked-repositories/domain/resolve-linked-repositories';
import type { LinkedRepoAccess } from '@libs/ee/linked-repositories/domain/linked-repository.types';
import type { SecurityScanRecord } from '../domain/security-scan.types';
import { GetSecurityScansUseCase } from './get-security-scans.use-case';
import {
    declarations,
    serviceLinks,
    type ContractReport,
    type ContractRepository,
    type Declaration,
} from '../domain/service-contracts';

type Key = Pick<ContractRepository, 'id' | 'platform' | 'host'>;
export const sameContractRepo = (a: Key, b: Key) =>
    a.id === b.id && a.platform === b.platform && a.host === b.host;
type Snapshot = { declarations: Declaration[]; partial: boolean };
/** Linked repositories read at once: each holds a sandbox of its own. */
const PREPARE_CONCURRENCY = 3;

type VerifiedLink = {
    repo: {
        id: string;
        name: string;
        fullName: string;
        url: string;
        host: string;
        platform: string;
        integrationId: string;
    };
    instructions?: string;
    /** The configured ref, or the repository's default branch. */
    ref: string;
    pinned: boolean;
    clone: { url: string; token: string; username?: string };
    candidates: ReturnType<typeof refCandidates>;
};
type LinkedSnapshots = {
    sources?: import('../domain/application-report').Source[];
    snapshots: Snapshot[];
    partial: boolean;
};

function repositoryPath(url: string) {
    return new URL(url).pathname.replace(/\/?$/, '').replace(/\.git$/i, '');
}

const MAX_FILES = 200;
const MAX_FILE_BYTES = 192 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;

/**
 * The refs to try for a configured one: a commit or a full ref as given; a
 * bare name as a branch, then as a tag (`v1.2` is fetched as a branch first
 * and would otherwise be skipped).
 */
export function refCandidates(ref: string): Array<{
    branch: string;
    checkoutSha?: string;
}> {
    if (/^[a-f\d]{40}$/i.test(ref)) return [{ branch: ref, checkoutSha: ref }];
    if (ref.startsWith('refs/heads/'))
        return [{ branch: ref.slice('refs/heads/'.length) }];
    if (ref.startsWith('refs/tags/'))
        return [{ branch: ref, checkoutSha: ref }];
    return [{ branch: ref }, { branch: ref, checkoutSha: `refs/tags/${ref}` }];
}

async function snapshot(
    sandbox: SandboxInstance,
    repo: Omit<ContractRepository, 'revision'>,
    signal?: AbortSignal,
    /** The scan's data record; `repoTag` names a linked repository in it. */
    recorder?: DataManifestRecorder,
    repoTag?: string,
): Promise<Snapshot> {
    // Read back whatever the exit: `git grep` exits 1 for no match, and E2B
    // throws on that, which counted every linked repository with no declared
    // interface as not reviewed.
    const git = (args: string) =>
        runReadingExit(
            sandbox,
            'git -C ' + shSingleQuote(sandbox.repoDir) + ' ' + args,
            { timeoutMs: 10000, signal },
        );
    const head = await git('rev-parse HEAD');
    const revision = head.stdout.trim();
    if (
        head.exitCode !== 0 ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)
    )
        throw new Error('Missing revision');
    const paths: string[] = [];
    let partial = false;
    // Declared interfaces only: no framework or stack is assumed.
    for (const pattern of [
        `-E -e '(^|[[:space:]{,])"?(openapi|swagger|asyncapi)"?[[:space:]]*:|backstage[.]io/|^[[:space:]]*service[[:space:]]+' ` +
            revision +
            " -- '*.yaml' '*.yml' '*.json' '*.proto'",
    ]) {
        const match = await git('grep -Ilz --no-textconv ' + pattern);
        if (match.exitCode === 1) continue;
        if (match.exitCode !== 0) {
            partial = true;
            continue;
        }
        const names = match.stdout.split('\0');
        if (names.pop() !== '') partial = true;
        for (const name of names) {
            if (paths.length === MAX_FILES) {
                partial = true;
                break;
            }
            paths.push(name);
        }
    }
    const interfaces: Declaration[] = [];
    const entries = paths.slice(0, MAX_FILES).filter((entry) => {
        if (!entry.startsWith(revision + ':')) {
            partial = true;
            return false;
        }
        // A credential file is never read, even when it declares an interface.
        const file = entry.slice(revision.length + 1);
        if (isDeepScanDeniedPath(file)) {
            recorder?.refuse(file, repoTag);
            partial = true;
            return false;
        }
        return true;
    });
    if (!entries.length) return { declarations: interfaces, partial };
    // Every file in one round trip: its size, then its bytes in base64, NUL
    // separated. Too large a file, or past the total, is named with '-' and
    // no bytes. One call per repository, not two per file, so a service with
    // many consumers does not spend the deadline of the repositories after it.
    const dir = shSingleQuote(sandbox.repoDir);
    const read = await sandbox.run(
        `t=0; for e in ${entries.map(shSingleQuote).join(' ')}; do ` +
            `s=$(git -C ${dir} cat-file -s "$e" 2>/dev/null) || { printf '%s\\000-\\000\\000' "$e"; continue; }; ` +
            `if [ "$s" -gt ${MAX_FILE_BYTES} ] || [ $((t+s)) -gt ${MAX_TOTAL_BYTES} ]; then printf '%s\\000-\\000\\000' "$e"; continue; fi; ` +
            `t=$((t+s)); printf '%s\\000%s\\000' "$e" "$s"; ` +
            `git -C ${dir} cat-file blob "$e" | base64 | tr -d '\\n'; printf '\\000'; done`,
        { timeoutMs: 60_000, signal },
    );
    if (read.exitCode !== 0) throw new Error('Could not read the source tree');
    const fields = read.stdout.split('\0');
    for (let i = 0; i + 2 < fields.length; i += 3) {
        const [entry, size, data] = fields.slice(i, i + 3);
        const bytes = Buffer.from(data, 'base64');
        if (size === '-' || bytes.length !== Number(size)) {
            partial = true;
            continue;
        }
        const file = entry.slice(revision.length + 1);
        // Parsed here into declarations; those reach the contract prompts.
        recorder?.record(file, 0, 'derived', repoTag);
        try {
            const parsed = declarations(
                { repository: { ...repo, revision }, file },
                bytes.toString('utf8'),
            );
            const remaining = 500 - interfaces.length;
            interfaces.push(...parsed.slice(0, remaining));
            partial ||= parsed.length > remaining;
        } catch {
            partial = true;
        }
    }
    // Fewer records than files: the output was cut.
    partial ||= fields.length < entries.length * 3;
    return { declarations: interfaces, partial };
}

const logger = createLogger('LinkedRepositories');

@Injectable()
export class LinkedRepositories {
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

    async scope(
        scan: Pick<
            SecurityScanRecord,
            'organizationId' | 'repository' | 'requestedBy' | 'contextProfile'
        >,
    ) {
        const userId = scan.requestedBy?.userId;
        const owner =
            userId &&
            (await this.users.findOne({
                uuid: userId,
                organization: { uuid: scan.organizationId },
            }));
        if (!owner) return [];
        const user = owner.toObject();
        // No repository to scope to: the accounts belong to who manages the
        // team's cloud connections, still true when the scan runs.
        if (isCloudTarget(scan.repository))
            return (await this.authorization.check({
                user,
                action: Action.Manage,
                resource: ResourceType.PluginSettings,
            }))
                ? undefined
                : [];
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
        // Match report visibility before assuming the environment role.
        if (
            scan.contextProfile &&
            scan.contextProfile !== 'repository' &&
            restricted.length
        )
            return [];
        return this.scanReads.repositoryScope(
            scan.organizationId,
            restricted[0]?.filter((id) =>
                restricted.every((ids) => ids.includes(id)),
            ),
        );
    }

    /**
     * The linked repositories the scan's owner may read, each matched to one
     * connected repository and its clone URL verified, with the refs to try.
     * Anything that does not resolve makes the result partial, never a guess.
     */
    async resolve(
        scan: SecurityScanRecord,
        scope: Key[] | undefined,
        signal?: AbortSignal,
    ): Promise<{ links: VerifiedLink[]; partial: boolean }> {
        const result = { links: [] as VerifiedLink[], partial: false };
        const org = {
            organizationId: scan.organizationId,
            teamId: scan.teamId,
        };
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
            settings?.configs?.kodusConfigFileOverridesWebPreferences === true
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
        const configs = await this.integrations.findByOrganizationAndConfigKey(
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
            signal?.throwIfAborted();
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
                    !scope.some((allowed) => sameContractRepo(allowed, repo)))
            ) {
                result.partial = true;
                continue;
            }
            if (
                sameContractRepo(repo, scan.repository) ||
                seen.has(repo.fullName)
            )
                continue;
            if (seen.size === MAX_SCAN_LINKED_REPOSITORIES) {
                result.partial = true;
                break;
            }
            seen.add(repo.fullName);
            try {
                const organizationAndTeamData = {
                    ...org,
                    integrationId: repo.integrationId,
                };
                // Trimmed, and blank is absent, as the linked-repository
                // resolver reads it.
                const configured =
                    typeof link.ref === 'string' ? link.ref.trim() : '';
                const branch =
                    configured ||
                    // Raced with the caller's signal: a lookup that hangs
                    // must not hold the scan past it.
                    (signal
                        ? await raceWithAbortSignal(
                              this.git.getDefaultBranch(
                                  {
                                      organizationAndTeamData,
                                      repository: repo,
                                      strict: true,
                                  },
                                  repo.platform,
                              ),
                              signal,
                          )
                        : await this.git.getDefaultBranch(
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
                result.links.push({
                    repo,
                    instructions:
                        typeof link.instructions === 'string'
                            ? link.instructions.trim().slice(0, 500) ||
                              undefined
                            : undefined,
                    ref: configured || branch.replace(/^refs\/heads\//, ''),
                    pinned: !!configured,
                    clone: {
                        url: clone.url,
                        token: clone.auth?.token ?? '',
                        username: clone.auth?.username,
                    },
                    // A configured ref may be a tag; the provider's default
                    // is a branch only (a failed branch fetch must not fall
                    // back to a same-named tag), normalized off `refs/heads/`.
                    candidates: configured
                        ? refCandidates(configured)
                        : [{ branch: branch.replace(/^refs\/heads\//, '') }],
                });
            } catch {
                signal?.throwIfAborted();
                result.partial = true;
            }
        }
        return result;
    }

    /**
     * What the code auditors may read of the linked repositories: the same
     * lazy access the review's agent gets, cloned into the scan's sandbox on
     * first use, limited to the repositories `resolve` verified. Any stack
     * works: the auditors read the other side, nothing is parsed here.
     */
    async access(
        scan: SecurityScanRecord,
        scope: Key[] | undefined,
        sandbox: SandboxInstance,
        signal?: AbortSignal,
    ): Promise<LinkedRepoAccess | undefined> {
        let resolved: VerifiedLink[];
        try {
            ({ links: resolved } = await this.resolve(scan, scope, signal));
        } catch {
            signal?.throwIfAborted();
            return undefined;
        }
        if (!resolved.length) return undefined;
        const byName = new Map(resolved.map((l) => [l.repo.fullName, l]));
        return new LazyLinkedRepoAccess({
            sandbox,
            warnings: [],
            resolved: resolved.map((l) => ({
                repository: l.repo.fullName,
                fullName: l.repo.fullName,
                id: l.repo.id,
                name: l.repo.name,
                instructions: l.instructions,
                preferredRef: l.ref,
                refCandidates: l.candidates.map((c) => ({
                    fetchRef: c.checkoutSha ?? c.branch,
                    displayRef: l.ref,
                    source: l.pinned ? 'config-pin' : 'default',
                })),
                defaultBranch: l.ref,
                rootPath: linkedRepoRootPath(
                    sandbox.repoDir,
                    slugifyRepo(l.repo.fullName),
                ),
                status: 'pending',
            })),
            getCloneParams: async (repo) => {
                const link = byName.get(repo.fullName);
                return link
                    ? {
                          url: link.clone.url,
                          authToken: link.clone.token,
                          authUsername: link.clone.username,
                          platform: link.repo.platform as PlatformType,
                      }
                    : null;
            },
        });
    }

    /** Linked source is read in its own short-lived checkout, before the origin
     * checkout is acquired. The main scan only ever receives its own repository. */
    async prepare(
        scan: SecurityScanRecord,
        scope: Key[] | undefined,
        signal?: AbortSignal,
        recorder?: DataManifestRecorder,
    ): Promise<LinkedSnapshots> {
        const within = (ms: number) => {
            const deadline = AbortSignal.timeout(ms);
            return signal ? AbortSignal.any([signal, deadline]) : deadline;
        };
        const result: LinkedSnapshots = { snapshots: [], partial: false };
        const org = {
            organizationId: scan.organizationId,
            teamId: scan.teamId,
        };
        try {
            const verified = await this.resolve(scan, scope, within(120_000));
            result.partial = verified.partial;
            const { links } = verified;
            // A few checkouts at once, with the time of each round: the tenth
            // repository gets the time the first one gets.
            const readSignal = within(
                120_000 * Math.ceil(links.length / PREPARE_CONCURRENCY),
            );
            // Kept by position: the report lists them as they are linked.
            const sources: LinkedSnapshots['sources'] = [];
            const snapshots: LinkedSnapshots['snapshots'] = [];
            const readLink = async (
                { repo, clone, candidates }: VerifiedLink,
                at: number,
            ) => {
                readSignal.throwIfAborted();
                try {
                    let sandbox: SandboxInstance | undefined;
                    let lastError: unknown;
                    for (const candidate of candidates) {
                        try {
                            ({ sandbox } = await this.leases.acquire(
                                `${scan.organizationId}:${repo.id}:contract-${randomUUID()}`,
                                'security-scan-contract',
                                180_000,
                                {
                                    cloneUrl: clone.url,
                                    authToken: clone.token,
                                    authUsername: clone.username,
                                    platform: repo.platform as PlatformType,
                                    ...candidate,
                                    ...org,
                                },
                                { signal: readSignal },
                            ));
                            break;
                        } catch (error) {
                            readSignal.throwIfAborted();
                            lastError = error;
                        }
                    }
                    if (!sandbox) throw lastError;
                    const key = {
                        id: repo.id,
                        platform: repo.platform,
                        host: repo.host,
                        fullName: repo.fullName,
                    };
                    try {
                        if (
                            scan.contextProfile &&
                            (!scan.analyses ||
                                scan.analyses.some(
                                    (a) =>
                                        a === 'supply' ||
                                        a === 'infrastructure',
                                ))
                        )
                            sources[at] = await readContext(
                                sandbox,
                                key,
                                readSignal,
                                scan.analyses,
                                recorder,
                                repo.fullName,
                            );
                        if (!scan.analyses || scan.analyses.includes('code'))
                            snapshots[at] = await snapshot(
                                sandbox,
                                key,
                                readSignal,
                                recorder,
                                repo.fullName,
                            );
                    } finally {
                        await sandbox.cleanup();
                    }
                } catch (error) {
                    signal?.throwIfAborted();
                    result.partial = true;
                    // Said once per repository: a read that failed silently
                    // is how every linked repository counted as unreviewed.
                    logger.warn({
                        message:
                            'Security scan could not read a linked repository; the report is partial',
                        context: LinkedRepositories.name,
                        error,
                        metadata: {
                            organizationId: scan.organizationId,
                            repository: repo.fullName,
                        },
                    });
                }
            };
            let next = 0;
            const ended = await Promise.allSettled(
                Array.from({ length: PREPARE_CONCURRENCY }, async () => {
                    while (next < links.length) {
                        const at = next++;
                        await readLink(links[at], at);
                    }
                }),
            );
            result.snapshots = snapshots.filter(Boolean);
            const read = sources.filter(Boolean);
            if (read.length) result.sources = read;
            // Past the deadline, what was read is kept and the rest is not.
            signal?.throwIfAborted();
            if (ended.some((e) => e.status === 'rejected'))
                result.partial = true;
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
        recorder?: DataManifestRecorder,
    ): Promise<ContractReport> {
        const report: ContractReport & {
            serviceLinks: ReturnType<typeof serviceLinks>;
        } = {
            repositoriesReviewed: linked.snapshots.length,
            serviceLinks: [],
            partial: linked.partial,
        };
        if (!linked.snapshots.length) return report;
        try {
            const { id, platform, host, fullName } = scan.repository;
            const deadline = AbortSignal.timeout(60_000);
            const readSignal = signal
                ? AbortSignal.any([signal, deadline])
                : deadline;
            const origin = await snapshot(
                sandbox,
                { id, platform, host, fullName },
                readSignal,
                recorder,
            );
            report.partial ||= origin.partial;
            for (const other of linked.snapshots) {
                report.partial ||= other.partial;
                const remaining = 100 - report.serviceLinks.length;
                const links = serviceLinks(
                    origin.declarations,
                    other.declarations,
                    remaining + 1,
                );
                report.serviceLinks.push(...links.slice(0, remaining));
                report.partial ||= links.length > remaining;
            }
        } catch {
            signal?.throwIfAborted();
            report.partial = true;
        }
        return report;
    }
}
