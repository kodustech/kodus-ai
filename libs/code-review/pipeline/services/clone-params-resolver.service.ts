import { Inject, Injectable } from '@nestjs/common';
import { isCommitId } from '@libs/common/utils/commit-id';
import { createLogger } from '@libs/core/log/logger';
import { PlatformType } from '@libs/core/domain/enums';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import {
    SelectedRepository,
    selectedRepositoriesByFullName,
    selectedRepositoriesOf,
    storedFullNameOf,
} from '@libs/integrations/domain/integrations/utils/selected-repositories';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { CliReviewPipelineContext } from '@libs/cli-review/pipeline/context/cli-review-pipeline.context';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { isFetchableRemote } from '@libs/sandbox/domain/git-fetch-target';

/**
 * Extract the host of a git remote, accepting both URL forms we deal with
 * (`https://host/path` and the scp-like `git@host:path`).
 */
export function extractRemoteHost(url: string): string | undefined {
    const value = url.trim();
    if (!value) {
        return undefined;
    }

    // scp-like (`git@host:path`) is not a parseable URL — match it first.
    const scpLike = value.match(/^[^@\s/]+@([^:/]+):/);
    if (scpLike) {
        return scpLike[1].toLowerCase();
    }

    try {
        return new URL(value).hostname.toLowerCase() || undefined;
    } catch {
        return undefined;
    }
}

/** The address without its trailing slashes; linear in the address length. */
const withoutTrailingSlashes = (value: string): string => {
    let end = value.length;
    while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
    return value.slice(0, end);
};

/**
 * Parse a git remote URL (HTTPS or SSH) into fullName/name parts.
 *
 * Accepts any number of path segments so hosts with nested namespaces work
 * (e.g. GitLab subgroups `group/subgroup/repo`, Bitbucket workspaces). The
 * final segment is the repo name; everything between the host and the repo
 * name is the path-prefixed fullName.
 *
 * Supports:
 *  - https://github.com/owner/repo(.git)?/?
 *  - https://gitlab.com/group/subgroup/repo(.git)?/?
 *  - git@github.com:owner/repo(.git)?
 *  - git@gitlab.com:group/subgroup/repo(.git)?
 */
export function parseGitRemoteUrl(
    url: string,
): { fullName: string; name: string } | null {
    const extract = (path: string) => {
        const fullName = withoutTrailingSlashes(path.replace(/\.git$/, ''));
        const name = fullName.split('/').pop() || '';

        if (!fullName || !name) {
            return null;
        }

        return { fullName, name };
    };

    // HTTPS format: https://host/<any/number/of/segments>(.git)?/?
    const httpsMatch = url.match(/^https?:\/\/[^/]+\/(.+?)\/?$/);
    if (httpsMatch) {
        const parsed = extract(httpsMatch[1]);
        if (parsed) return parsed;
    }

    // SSH format: git@host:<any/number/of/segments>(.git)?
    const sshMatch = url.match(/^[^@\s]+@[^:]+:(.+?)\/?$/);
    if (sshMatch) {
        const parsed = extract(sshMatch[1]);
        if (parsed) return parsed;
    }

    return null;
}

/**
 * A git address in one form, to compare a remote with a stored repository
 * address: no scheme, no user, `host/path`, no `.git`, lower case.
 */
export function comparableGitAddress(url: string): string {
    return withoutTrailingSlashes(
        url
            .trim()
            .toLowerCase()
            .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
            .replace(/^[^@/\s]+@/, '')
            .replace(/^([^/:]+):(?!\d+(\/|$))/, '$1/'),
    ).replace(/\.git$/, '');
}

@Injectable()
export class CloneParamsResolverService {
    private readonly logger = createLogger(CloneParamsResolverService.name);

    constructor(
        private readonly codeManagementService: CodeManagementService,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: Pick<
            IIntegrationConfigService,
            'findAllOfTeamByConfigKey'
        >,
    ) {}

    /**
     * Resolve clone parameters based on context origin.
     * - PR mode: uses codeManagementService.getCloneParams() as before
     * - CLI mode: parses git remote URL and tries to get auth from platform integration
     */
    async resolve(
        context: CodeReviewPipelineContext,
        cliContext?: CliReviewPipelineContext,
    ): Promise<{
        url: string;
        authToken: string;
        authUsername?: string;
        branch: string;
        baseBranch?: string;
        prNumber?: number;
        platform: PlatformType;
        /**
         * CLI-only: SHA the sandbox should checkout instead of fetching the
         * branch ref. Set when the user has a local merge-base with the
         * upstream default branch — guarantees the SHA exists on the remote
         * even if the user's branch hasn't been pushed yet.
         */
        checkoutSha?: string;
    } | null> {
        if (context.origin !== 'cli') {
            const cloneParams = await this.codeManagementService.getCloneParams(
                {
                    repository: context.repository,
                    organizationAndTeamData: context.organizationAndTeamData,
                },
                context.platformType,
            );

            return {
                url: cloneParams.url,
                authToken: cloneParams.auth?.token || '',
                authUsername: cloneParams.auth?.username,
                branch: context.branch,
                baseBranch:
                    context.pullRequest?.base?.ref ||
                    context.repository?.defaultBranch ||
                    'main',
                prNumber: context.pullRequest.number,
                platform: context.platformType,
            };
        }

        // CLI mode
        const gitContext = cliContext?.gitContext;
        if (!gitContext?.remote) {
            return null;
        }

        const parsed = parseGitRemoteUrl(gitContext.remote);
        if (!parsed) {
            this.logger.warn({
                message: `Could not parse git remote URL: ${gitContext.remote}`,
                context: CloneParamsResolverService.name,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    remoteHost: extractRemoteHost(gitContext.remote),
                },
            });
            return null;
        }

        // The CLI can only infer a platform from well-known SaaS hostnames
        // (github.com, gitlab.com, ...), so a self-managed host — GitLab
        // CE/EE, Bitbucket Server, Gitea/Forgejo, GHES — arrives here
        // undefined. Do NOT guess GitHub: getCloneParams would then hand back
        // a github.com URL built from `fullName` and the sandbox would clone
        // from the wrong server entirely (#1541). Left undefined,
        // getCloneParams resolves the organization's connected integration.
        const inferredPlatform = gitContext.inferredPlatform;
        const branch = gitContext.branch || 'main';

        let platform = inferredPlatform;
        let authToken = '';
        let authUsername: string | undefined;
        let cloneUrl = gitContext.remote;

        // Trial users (anonymous) can pass their own PAT to clone private
        // repos. We use it directly and skip the integration lookup —
        // there's no integration row to find for anonymous traffic.
        if (gitContext.githubPat) {
            authToken = gitContext.githubPat;
            platform = platform ?? PlatformType.GITHUB;
        } else if (!cliContext?.isTrialMode) {
            // Trial mode without a PAT skips this whole lookup: with no
            // PAT, `context.organizationAndTeamData` is the placeholder
            // `{organizationId: 'trial', teamId: 'trial'}`
            // (public-pr-review.use-case.ts), not a real org — there is no
            // integration row to look up. Querying it anyway threw "invalid
            // input syntax for type uuid" against Postgres on every trial
            // review (prod incident, 2026-09-14). It falls straight through
            // to the `!platform` guard below with `platform` untouched:
            // do NOT default it to GITHUB here (caught in review, PR
            // #1954) — unlike the `githubPat` branch above, where the
            // client explicitly signals "this is GitHub" by sending a
            // GitHub-flavored token, a plain trial request carries no such
            // signal, and forcing GITHUB would override that guard for
            // exactly the self-managed hosts (GitLab CE/EE, GHES, Gitea) it
            // exists to skip (#1541: "Do NOT guess GitHub" a few lines up).
            // The intended case — a public github.com trial repo — already
            // arrives with `inferredPlatform === GITHUB` from the hostname
            // check above, so `platform` needs no help here.
            try {
                // The stored credential clones only a repository the
                // workspace selected: the one the remote names, as stored,
                // on the connection it is selected on. Any other remote is
                // cloned without a credential, or not at all.
                const selected = await this.selectedRepositoryOf(
                    context.organizationAndTeamData,
                    gitContext.remote,
                    parsed,
                );

                if (!selected) {
                    this.logger.warn({
                        message:
                            'The CLI remote is not a repository the workspace selected; cloning without the stored credential',
                        context: CloneParamsResolverService.name,
                        metadata: {
                            organizationId:
                                context.organizationAndTeamData?.organizationId,
                            teamId: context.organizationAndTeamData?.teamId,
                            remoteHost: extractRemoteHost(gitContext.remote),
                        },
                    });
                }

                // Passing an undefined platform is deliberate: getCloneParams
                // then resolves the team's connected integration itself, which
                // is the only thing that knows a self-managed host.
                const cloneParams = selected
                    ? await this.codeManagementService.getCloneParams(
                          {
                              repository: {
                                  id: String(selected.repository.id),
                                  defaultBranch: branch,
                                  fullName: selected.fullName,
                                  name: selected.fullName.split('/').pop(),
                              },
                              organizationAndTeamData: {
                                  ...context.organizationAndTeamData,
                                  integrationId: selected.integrationId,
                              },
                          },
                          inferredPlatform,
                      )
                    : null;

                // The stored credential travels only with the address the
                // connection gives for the repository, never with the one
                // the caller sent.
                if (cloneParams?.url) {
                    authToken = cloneParams.auth?.token || '';
                    authUsername = cloneParams.auth?.username;
                    platform = cloneParams.provider ?? platform;
                    cloneUrl = cloneParams.url;
                }
            } catch (error) {
                this.logger.warn({
                    message: `Could not get auth token for CLI sandbox, trying without auth`,
                    context: CloneParamsResolverService.name,
                    error,
                    metadata: {
                        organizationAndTeamData:
                            context.organizationAndTeamData,
                        remoteHost: extractRemoteHost(gitContext.remote),
                        inferredPlatform,
                    },
                });
            }
        }

        // No integration and nothing inferable: we know neither the platform
        // nor a credential, and platform drives the git auth header shape.
        // Skip the sandbox instead of guessing — the review still runs, just
        // without the sandbox-dependent stages.
        if (!platform) {
            this.logger.warn({
                message: `Could not resolve the platform for the CLI sandbox remote; skipping sandbox`,
                context: CloneParamsResolverService.name,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    remoteHost: extractRemoteHost(gitContext.remote),
                },
            });
            return null;
        }

        // Ensure HTTPS (E2B requires HTTPS for token auth)
        if (cloneUrl.startsWith('git@')) {
            // `git@host:path(.git)?`, split by hand.
            const colon = cloneUrl.indexOf(':');
            const host = colon > 4 ? cloneUrl.slice(4, colon) : '';
            const rest = colon > 4 ? cloneUrl.slice(colon + 1) : '';
            const path =
                rest.length > 4 && rest.endsWith('.git')
                    ? rest.slice(0, -4)
                    : rest;
            if (host && path) {
                cloneUrl = `https://${host}/${path}`;
            } else {
                this.logger.warn({
                    message: `Could not parse SSH-like git remote URL: ${cloneUrl}`,
                    context: CloneParamsResolverService.name,
                    metadata: {
                        organizationAndTeamData:
                            context.organizationAndTeamData,
                        remoteHost: extractRemoteHost(cloneUrl),
                        platform,
                    },
                });
                return null;
            }
        }

        // The remote and the commit are whatever the caller sent. Git is
        // handed an http(s) address and a full commit id, or nothing: the
        // review still runs, without the sandbox-dependent stages.
        const checkoutSha = gitContext.mergeBaseSha || undefined;
        if (
            !isFetchableRemote(cloneUrl) ||
            (checkoutSha !== undefined && !isCommitId(checkoutSha))
        ) {
            this.logger.warn({
                message: `The CLI sandbox remote or commit is not one git is given; skipping sandbox`,
                context: CloneParamsResolverService.name,
                metadata: {
                    organizationAndTeamData: context.organizationAndTeamData,
                    remoteHost: extractRemoteHost(cloneUrl),
                    platform,
                },
            });
            return null;
        }

        return {
            url: cloneUrl,
            authToken,
            authUsername,
            branch,
            prNumber: undefined,
            platform,
            checkoutSha,
        };
    }

    /**
     * The selected repository a remote names: the one stored with that
     * address, else the one stored under that `owner/name` (a remote can
     * reach the server by another host name). None when no repository, or
     * more than one, matches.
     */
    private async selectedRepositoryOf(
        organizationAndTeamData: OrganizationAndTeamData,
        remote: string,
        parsed: { fullName: string; name: string },
    ): Promise<(SelectedRepository & { fullName: string }) | undefined> {
        const selected = await selectedRepositoriesOf(
            this.integrationConfigService,
            organizationAndTeamData,
        );
        const address = comparableGitAddress(remote);
        const byAddress = selected.filter(
            (entry) =>
                typeof entry.repository.http_url === 'string' &&
                !!entry.repository.http_url &&
                comparableGitAddress(entry.repository.http_url) === address,
        );
        const candidates = byAddress.length
            ? byAddress
            : selectedRepositoriesByFullName(selected, parsed.fullName);
        if (candidates.length !== 1) {
            return undefined;
        }

        const [match] = candidates;
        const fullName =
            storedFullNameOf(match.repository) ??
            (typeof match.repository.http_url === 'string'
                ? parseGitRemoteUrl(match.repository.http_url)?.fullName
                : undefined) ??
            match.repository.name;
        return { ...match, fullName };
    }
}
