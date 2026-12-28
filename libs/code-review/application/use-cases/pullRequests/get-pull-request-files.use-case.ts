import {
    GatewayTimeoutException,
    Inject,
    Injectable,
    ServiceUnavailableException,
} from '@nestjs/common';

import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import {
    selectedRepositoriesOf,
    selectedRepositoryById,
} from '@libs/integrations/domain/integrations/utils/selected-repositories';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import {
    IPullRequestsService,
    PULL_REQUESTS_SERVICE_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';

export interface GetPullRequestFilesParams {
    organizationId: string;
    teamId: string;
    repositoryId: string;
    /** Not read: the repository is the one the workspace selected with this id. */
    repositoryName?: string;
    prNumber: number;
}

export interface PullRequestFileDto {
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    changes: number;
    patch?: string;
    previous_filename?: string;
}

export interface PullRequestCommitDto {
    sha: string;
    message: string;
    authorLogin?: string;
    authoredAt?: string;
    htmlUrl: string;
}

export interface GetPullRequestFilesResult {
    files: PullRequestFileDto[];
    commits: PullRequestCommitDto[];
    commitsUnavailable?: boolean;
}

/**
 * Returns a PR's changed files (with unified-diff patches) + commit metadata
 * for the review screen. Tries the Git provider first and falls back to the
 * `pullRequests` snapshot captured at review time, so the screen still renders
 * when the provider is unreachable (and for cloned/historical PRs).
 *
 * Lives in the application layer (not the controller) because it orchestrates
 * multiple services, recovers from provider errors and shapes the result.
 */
@Injectable()
export class GetPullRequestFilesUseCase {
    constructor(
        private readonly codeManagementService: CodeManagementService,
        @Inject(PULL_REQUESTS_SERVICE_TOKEN)
        private readonly pullRequestsService: IPullRequestsService,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,
    ) {}

    async execute(
        params: GetPullRequestFilesParams,
    ): Promise<GetPullRequestFilesResult> {
        const { organizationId, teamId, repositoryId, prNumber } = params;
        const organizationAndTeamData = { organizationId, teamId };

        // The snapshot supplies commit metadata even on a provider hit.
        // Start it immediately so fallback doesn't add another round trip.
        let expired = false;
        const live = async () => {
            try {
                // The provider is asked about the repository the workspace
                // selected with this id, on the connection it is selected
                // on. One it did not select has only its stored snapshot.
                const selected = selectedRepositoryById(
                    await selectedRepositoriesOf(
                        this.integrationConfigService,
                        organizationAndTeamData,
                    ),
                    repositoryId,
                );
                // A slow repository lookup must not start a provider call
                // after the response has already fallen back to stored patches.
                if (!selected || expired) return null;
                return await this.codeManagementService.getFilesByPullRequestId(
                    {
                        organizationAndTeamData: {
                            ...organizationAndTeamData,
                            integrationId: selected.integrationId,
                        },
                        repository: {
                            name: selected.repository.name,
                            id: String(selected.repository.id),
                        },
                        prNumber,
                    },
                );
            } catch {
                return null;
            }
        };
        let timer: ReturnType<typeof setTimeout>;
        const timeout = new Promise<undefined>((resolve) => {
            timer = setTimeout(() => {
                expired = true;
                resolve(undefined);
            }, 12_000);
        });
        const [providerFiles, stored] = await Promise.all([
            Promise.race([live(), timeout]),
            Promise.race([
                this.pullRequestsService
                    .findByNumberAndRepositoryId(
                        prNumber,
                        repositoryId,
                        organizationAndTeamData,
                    )
                    .catch(() => undefined),
                timeout,
            ]),
        ]).finally(() => {
            expired = true;
            clearTimeout(timer);
        });
        const commitsUnavailable = stored === undefined;
        if (
            providerFiles == null &&
            !stored?.files?.some((file) => file?.patch)
        ) {
            if (providerFiles === undefined) {
                throw new GatewayTimeoutException(
                    'Timed out loading pull request files',
                );
            }
            throw new ServiceUnavailableException(
                'Pull request files unavailable',
            );
        }

        const commits = mapStoredCommits(stored);

        if (providerFiles && providerFiles.length > 0) {
            return {
                files: providerFiles.map((f: any) => ({
                    filename: f.filename,
                    status: f.status,
                    additions: f.additions,
                    deletions: f.deletions,
                    changes: f.changes,
                    patch: f.patch,
                    previous_filename: f.previous_filename,
                })),
                commits,
                ...(commitsUnavailable && { commitsUnavailable: true }),
            };
        }

        return {
            files: (stored?.files || [])
                .filter((f: any) => f?.patch)
                .map((f: any) => ({
                    filename: f.path ?? f.filename,
                    status: f.status,
                    // Coalesce both payload shapes: the snapshot uses
                    // added/deleted/previousName, the provider uses
                    // additions/deletions/previous_filename. Dropping either
                    // breaks stats + rename detection on cloned/unreachable PRs.
                    additions: f.added ?? f.additions,
                    deletions: f.deleted ?? f.deletions,
                    changes: f.changes,
                    patch: f.patch,
                    previous_filename: f.previousName ?? f.previous_filename,
                })),
            commits,
            ...(commitsUnavailable && { commitsUnavailable: true }),
        };
    }
}

/**
 * Maps the commit metadata captured in the `pullRequests` snapshot into the
 * shape the review screen's Commits tab consumes. The provider files call
 * doesn't carry commits, so this is the only source for cloned/historical PRs.
 * The commit HTML url is derived from the stored PR url (strip the PR/MR
 * suffix, append `/commit/<sha>`) since the snapshot doesn't store it.
 */
function mapStoredCommits(stored: any): PullRequestCommitDto[] {
    const prUrl: string = stored?.url ?? '';
    const base = prUrl.includes('/pull/')
        ? prUrl.split('/pull/')[0]
        : prUrl.includes('/-/merge_requests/')
          ? prUrl.split('/-/merge_requests/')[0]
          : prUrl.includes('/pullrequest/')
            ? prUrl.split('/pullrequest/')[0]
            : '';

    return (stored?.commits || []).map((c: any) => {
        const sha: string = c?.sha ?? '';
        const author = c?.author ?? {};
        return {
            sha,
            message: String(c?.message ?? '').split('\n')[0],
            authorLogin: author.username || author.name || undefined,
            authoredAt: author.date || c?.created_at || undefined,
            htmlUrl: base && sha ? `${base}/commit/${sha}` : prUrl,
        };
    });
}
