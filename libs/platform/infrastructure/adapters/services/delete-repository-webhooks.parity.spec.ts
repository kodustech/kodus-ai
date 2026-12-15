jest.mock(
    '../../../../ee/configs/environment/environment',
    () => ({ environment: {} }),
    { virtual: true },
);

const forgejoListHooks = jest.fn();
const forgejoDeleteHook = jest.fn();
jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    repoListHooks: (...args: unknown[]) => forgejoListHooks(...args),
    repoDeleteHook: (...args: unknown[]) => forgejoDeleteHook(...args),
}));

import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

import { AzureReposService } from './azureRepos/azureRepos.service';
import { BitbucketCloudService } from './bitbucket/bitbucket-cloud.service';
import { BitbucketDataCenterService } from './bitbucket/bitbucket-data-center.service';
import { ForgejoService } from './forgejo.service';
import { GithubService } from './github/github.service';
import { GitlabService } from './gitlab.service';

/**
 * Every git host removes the Kodus hook the same way and says what it did,
 * per repository: ours deleted, nothing of ours there, kept because another
 * organization's active connection lists the repository (the hook URL is the
 * same for everyone), access revoked, or a failure worth retrying. One
 * repository's failure never costs the others their cleanup.
 */

const URL_ = 'https://kodus.example/webhook';
const orgTeam = {
    organizationId: 'org-deleting',
    teamId: 'team-1',
    integrationId: 'conn-1',
};

type Behavior = 'present' | 'missing' | 'shared' | 'forbidden' | 'broken';
const PLAN: Record<string, Behavior> = {
    '1': 'present',
    '2': 'missing',
    '3': 'shared',
    '4': 'forbidden',
    '5': 'broken',
};
const EXPECTED = [
    ['1', 'removed'],
    ['2', 'already_absent'],
    ['3', 'kept_shared'],
    ['4', 'auth_revoked'],
    ['5', 'transient_error'],
];

const httpError = (status: number) =>
    Object.assign(new Error(`Request failed with status ${status}`), {
        status,
        response: { status, headers: {} },
    });
const failFor = (behavior: Behavior) => {
    if (behavior === 'forbidden') throw httpError(403);
    if (behavior === 'broken') throw httpError(500);
};

const quiet = (service: any) =>
    Object.defineProperty(service, 'logger', {
        value: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });

const repositories = Object.keys(PLAN).map((id) => ({
    id,
    name: `r${id}`,
    full_name: `acme/r${id}`,
    organizationName: 'acme',
    workspaceId: 'ws',
    project: { id: 'proj-1', name: 'proj' },
}));

/** Another organization's active connection lists repository 3. */
const hookedElsewhere = () => ({
    repositoryIdsHookedByOtherConnections: jest.fn(async () => new Set(['3'])),
});

const withCommon = (service: any, deleted: string[]) => {
    Object.defineProperty(service, 'integrationConfigService', {
        value: hookedElsewhere(),
    });
    Object.defineProperty(service, 'configService', {
        value: { get: () => URL_ },
    });
    jest.spyOn(
        service,
        'findOneByOrganizationAndTeamDataAndConfigKey',
    ).mockResolvedValue(repositories);
    return { service, deleted };
};

const integrationRow = (authDetails: Record<string, unknown>) => ({
    findOne: jest.fn().mockResolvedValue({
        uuid: 'conn-1',
        authIntegration: { uuid: 'auth-1', authDetails },
    }),
});

const idOf = (value: string) => value.replace(/[^0-9]/g, '');

const HOSTS: Array<{
    name: string;
    make: () => { service: any; deleted: string[] };
}> = [
    {
        name: 'GitHub (token)',
        make: () => {
            const deleted: string[] = [];
            const service = quiet(Object.create(GithubService.prototype));
            Object.defineProperty(service, 'integrationService', {
                value: integrationRow({ authMode: AuthMode.TOKEN }),
            });
            jest.spyOn(service, 'getGithubAuthDetails').mockResolvedValue({
                authMode: AuthMode.TOKEN,
            });
            jest.spyOn(service, 'getCorrectOwner').mockResolvedValue('acme');
            jest.spyOn(service, 'instanceOctokit').mockResolvedValue({
                repos: {
                    listWebhooks: jest.fn(async ({ repo }) => {
                        const behavior = PLAN[idOf(repo)];
                        failFor(behavior);
                        return {
                            data:
                                behavior === 'present'
                                    ? [{ id: 9, config: { url: URL_ } }]
                                    : [
                                          {
                                              id: 8,
                                              config: { url: 'https://other' },
                                          },
                                      ],
                        };
                    }),
                    deleteWebhook: jest.fn(async ({ repo }) => {
                        deleted.push(idOf(repo));
                    }),
                },
            });
            return withCommon(service, deleted);
        },
    },
    {
        name: 'GitLab',
        make: () => {
            const deleted: string[] = [];
            const service = quiet(Object.create(GitlabService.prototype));
            Object.defineProperty(service, 'integrationService', {
                value: integrationRow({ authMode: AuthMode.TOKEN }),
            });
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({});
            jest.spyOn(service, 'instanceGitlabApi').mockReturnValue({
                ProjectHooks: {
                    all: jest.fn(async (id: string) => {
                        failFor(PLAN[id]);
                        return PLAN[id] === 'present'
                            ? [{ id: 9, url: URL_ }]
                            : [];
                    }),
                    remove: jest.fn(async (id: string) => {
                        deleted.push(String(id));
                    }),
                },
            });
            return withCommon(service, deleted);
        },
    },
    {
        name: 'Bitbucket Cloud',
        make: () => {
            const deleted: string[] = [];
            const service = quiet(
                Object.create(BitbucketCloudService.prototype),
            );
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
                authMode: AuthMode.TOKEN,
                integrationId: 'conn-1',
            });
            jest.spyOn(service, 'getPaginatedResults').mockImplementation(
                async (_api: unknown, res: any) => res,
            );
            jest.spyOn(service, 'instanceBitbucketApi').mockReturnValue({
                webhooks: {
                    listForRepo: jest.fn(async ({ repo_slug }) => {
                        const behavior = PLAN[idOf(repo_slug)];
                        failFor(behavior);
                        return behavior === 'present'
                            ? [{ uuid: '{h}', url: URL_ }]
                            : [];
                    }),
                },
                repositories: {
                    deleteWebhook: jest.fn(async ({ repo_slug }) => {
                        deleted.push(idOf(repo_slug));
                    }),
                },
            });
            return withCommon(service, deleted);
        },
    },
    {
        name: 'Bitbucket Data Center',
        make: () => {
            const deleted: string[] = [];
            const service = quiet(
                Object.create(BitbucketDataCenterService.prototype),
            );
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
                integrationId: 'conn-1',
            });
            jest.spyOn(service, 'getAxiosInstance').mockReturnValue({
                get: jest.fn(async (url: string) => {
                    const behavior = PLAN[idOf(url.split('/repos/')[1])];
                    failFor(behavior);
                    return {
                        data: {
                            values:
                                behavior === 'present'
                                    ? [{ id: 9, url: URL_ }]
                                    : [],
                        },
                    };
                }),
                delete: jest.fn(async (url: string) => {
                    deleted.push(idOf(url.split('/repos/')[1].split('/')[0]));
                }),
            });
            return withCommon(service, deleted);
        },
    },
    {
        name: 'Azure Repos',
        make: () => {
            const deleted: string[] = [];
            const service = quiet(Object.create(AzureReposService.prototype));
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
                authMode: AuthMode.TOKEN,
                orgName: 'acme',
                token: 't',
                integrationId: 'conn-1',
            });
            jest.spyOn(
                service as any,
                'getProjectIdFromRepository',
            ).mockImplementation((async (_o: unknown, id: string) => {
                failFor(PLAN[id]);
                return 'proj-1';
            }) as any);
            Object.defineProperty(service, 'azureReposRequestHelper', {
                value: {
                    listSubscriptions: jest.fn(async () =>
                        Object.entries(PLAN)
                            .filter(([, behavior]) => behavior === 'present')
                            .map(([id]) => ({
                                id: `sub-${id}`,
                                publisherInputs: {
                                    projectId: 'proj-1',
                                    repository: id,
                                },
                                consumerInputs: { url: URL_ },
                            })),
                    ),
                    deleteWebhookById: jest.fn(async ({ subscriptionId }) => {
                        deleted.push(idOf(subscriptionId));
                    }),
                },
            });
            return withCommon(service, deleted);
        },
    },
    {
        name: 'Forgejo',
        make: () => {
            const deleted: string[] = [];
            const service = quiet(Object.create(ForgejoService.prototype));
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
                integrationId: 'conn-1',
            });
            jest.spyOn(service, 'createForgejoClient').mockReturnValue({});
            jest.spyOn(service as any, 'extractRepoInfo').mockImplementation(((
                name: string,
            ) => ({ owner: 'acme', repo: name })) as any);
            forgejoListHooks.mockImplementation(async ({ path }) => {
                const behavior = PLAN[idOf(path.repo)];
                failFor(behavior);
                return {
                    data:
                        behavior === 'present'
                            ? [{ id: 9, config: { url: URL_ } }]
                            : [],
                };
            });
            forgejoDeleteHook.mockImplementation(async ({ path }) => {
                deleted.push(idOf(path.repo));
            });
            return withCommon(service, deleted);
        },
    },
];

describe.each(HOSTS)('$name: deleteWebhook', ({ make }) => {
    it('reports each repository, deletes only our unshared hooks, and never stops at one failure', async () => {
        const { service, deleted } = make();

        const results = await service.deleteWebhook({
            organizationAndTeamData: orgTeam,
        });

        expect(
            results.map((r: { target: string; outcome: string }) => [
                r.target,
                r.outcome,
            ]),
        ).toEqual(EXPECTED);
        expect(deleted).toEqual(['1']);
        expect(
            service.integrationConfigService
                .repositoryIdsHookedByOtherConnections,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                integrationId: 'conn-1',
                repositoryIds: ['1', '2', '3', '4', '5'],
            }),
        );
    });
});

describe('GitHub (App): deleteWebhook', () => {
    const make = (otherLinks: string[], uninstall: jest.Mock) => {
        const service = quiet(Object.create(GithubService.prototype));
        Object.defineProperty(service, 'integrationService', {
            value: integrationRow({
                authMode: AuthMode.OAUTH,
                installationId: 77,
            }),
        });
        jest.spyOn(
            service as any,
            'otherLinksOfInstallation',
        ).mockResolvedValue(otherLinks);
        jest.spyOn(service as any, 'createOctokitInstance').mockReturnValue({
            apps: { deleteInstallation: uninstall },
        });
        return service;
    };

    it('uninstalls an installation nobody else uses', async () => {
        const uninstall = jest.fn().mockResolvedValue({});
        const results = await make([], uninstall).deleteWebhook({
            organizationAndTeamData: orgTeam,
        });
        expect(results).toEqual([
            expect.objectContaining({ target: '77', outcome: 'removed' }),
        ]);
        expect(uninstall).toHaveBeenCalledWith({ installation_id: 77 });
    });

    it('keeps an installation another active connection uses', async () => {
        const uninstall = jest.fn();
        const results = await make(['auth-other-org'], uninstall).deleteWebhook(
            { organizationAndTeamData: orgTeam },
        );
        expect(results).toEqual([
            expect.objectContaining({ target: '77', outcome: 'kept_shared' }),
        ]);
        expect(uninstall).not.toHaveBeenCalled();
    });

    it('reports an uninstall GitHub refuses as revoked access, instead of only logging it', async () => {
        const uninstall = jest.fn().mockRejectedValue(httpError(404));
        const results = await make([], uninstall).deleteWebhook({
            organizationAndTeamData: orgTeam,
        });
        expect(results).toEqual([
            expect.objectContaining({
                target: '77',
                outcome: 'already_absent',
            }),
        ]);
    });
});
