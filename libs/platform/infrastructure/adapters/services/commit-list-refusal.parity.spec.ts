jest.mock(
    '../../../../ee/configs/environment/environment',
    () => ({ environment: {} }),
    { virtual: true },
);

const repoGetPullRequestCommits = jest.fn();

jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    repoGetPullRequestCommits: (...args: unknown[]) =>
        repoGetPullRequestCommits(...args),
}));

import { AzureReposService } from './azureRepos/azureRepos.service';
import { BitbucketCloudService } from './bitbucket/bitbucket-cloud.service';
import { BitbucketDataCenterService } from './bitbucket/bitbucket-data-center.service';
import { codeHostCredentialRefusal } from './code-host-credential-refusal';
import { ForgejoService } from './forgejo.service';
import { GithubService } from './github/github.service';
import { GitlabService } from './gitlab.service';

/**
 * A host that refuses the stored credential while listing a PR's commits
 * makes every git host reject the call, with the refusal readable. Read as
 * an empty list, it skipped every PR as "PR has 0 commits" (#2202).
 */

const orgTeam = { organizationId: 'org-1', teamId: 'team-1' };
const repository = { id: 'repo-1', name: 'acme/widget', project: { id: 'p1' } };

const quiet = (service: any) =>
    Object.defineProperty(service, 'logger', {
        value: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });

const read = (service: any) =>
    service.getCommitsForPullRequestForCodeReview({
        organizationAndTeamData: orgTeam,
        repository,
        prNumber: 7,
    });

const HOSTS: Array<{
    name: string;
    refuse: (status: number) => Promise<unknown>;
}> = [
    {
        name: 'GitHub',
        refuse: (status) => {
            const service = quiet(Object.create(GithubService.prototype));
            jest.spyOn(service, 'getGithubAuthDetails').mockResolvedValue({
                org: 'acme',
            });
            jest.spyOn(service, 'instanceOctokit').mockResolvedValue({
                paginate: jest.fn().mockRejectedValue(
                    Object.assign(new Error('Bad credentials'), {
                        status,
                        request: {},
                    }),
                ),
                pulls: { listCommits: jest.fn() },
            });
            return read(service);
        },
    },
    {
        name: 'GitLab',
        refuse: (status) => {
            const service = quiet(Object.create(GitlabService.prototype));
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({});
            jest.spyOn(service, 'instanceGitlabApi').mockReturnValue({
                MergeRequests: {
                    allCommits: jest.fn().mockRejectedValue(
                        Object.assign(new Error('Unauthorized'), {
                            cause: { response: { status } },
                        }),
                    ),
                },
            });
            return read(service);
        },
    },
    {
        name: 'Bitbucket Cloud',
        refuse: (status) => {
            const service = quiet(
                Object.create(BitbucketCloudService.prototype),
            );
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({});
            jest.spyOn(service, 'getRepoById').mockResolvedValue({
                id: 'repo-1',
                workspaceId: 'ws-1',
            });
            jest.spyOn(service, 'instanceBitbucketApi').mockReturnValue({
                pullrequests: {
                    listCommits: jest.fn().mockRejectedValue(
                        Object.assign(new Error('Unauthorized'), {
                            name: 'HTTPError',
                            status,
                            request: {},
                        }),
                    ),
                },
            });
            return read(service);
        },
    },
    {
        name: 'Bitbucket Data Center',
        refuse: (status) => {
            const service = quiet(
                Object.create(BitbucketDataCenterService.prototype),
            );
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({});
            jest.spyOn(service, 'getRepoConfig').mockResolvedValue({
                name: 'widget',
                workspaceId: 'PRJ',
            });
            jest.spyOn(service, 'getAxiosInstance').mockReturnValue({
                get: jest.fn().mockRejectedValue(
                    Object.assign(new Error('Unauthorized'), {
                        isAxiosError: true,
                        request: {},
                        response: { status },
                    }),
                ),
            });
            return read(service);
        },
    },
    {
        name: 'Azure Repos',
        refuse: (status) => {
            const service = quiet(Object.create(AzureReposService.prototype));
            Object.defineProperty(service, 'azureReposRequestHelper', {
                value: {
                    getCommitsForPullRequest: jest.fn().mockRejectedValue(
                        Object.assign(new Error('Unauthorized'), {
                            isAxiosError: true,
                            request: {},
                            response: { status },
                        }),
                    ),
                },
            });
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
                orgName: 'acme',
                token: 't',
            });
            jest.spyOn(service, 'getProjectIdFromRepository').mockResolvedValue(
                'p1',
            );
            return read(service);
        },
    },
    {
        name: 'Forgejo',
        refuse: (status) => {
            const service = quiet(Object.create(ForgejoService.prototype));
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
                host: 'https://git.test',
            });
            jest.spyOn(service, 'createForgejoClient').mockReturnValue({});
            // The client hands the HTTP error back instead of throwing it.
            repoGetPullRequestCommits.mockResolvedValue(
                Object.assign(new Error('Unauthorized'), {
                    response: { status },
                    error: {},
                }),
            );
            return read(service);
        },
    },
];

describe('commit list on a refused credential, every git host', () => {
    it.each(HOSTS.flatMap((host) => [401, 403].map((s) => [host.name, s])))(
        '%s rejects a %s with the refusal readable',
        async (name, status) => {
            const host = HOSTS.find((h) => h.name === name)!;

            const error = await host.refuse(status as number).then(
                () => undefined,
                (e: unknown) => e,
            );

            expect(error).toBeDefined();
            expect(codeHostCredentialRefusal(error)).toEqual({ status });
        },
    );
});
