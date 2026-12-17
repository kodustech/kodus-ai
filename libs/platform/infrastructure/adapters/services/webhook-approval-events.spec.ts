jest.mock(
    '../../../../ee/configs/environment/environment',
    () => ({ environment: {} }),
    { virtual: true },
);

const forgejoListHooks = jest.fn();
const forgejoCreateHook = jest.fn();
const forgejoEditHook = jest.fn();
jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    repoListHooks: (...args: unknown[]) => forgejoListHooks(...args),
    repoCreateHook: (...args: unknown[]) => forgejoCreateHook(...args),
    repoEditHook: (...args: unknown[]) => forgejoEditHook(...args),
}));

import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

import { ForgejoService } from './forgejo.service';
import { GithubService } from './github/github.service';

/**
 * The approval re-check starts from events Kodus's repository hook must be
 * subscribed to: a new hook gets them, and an existing one is updated to them
 * the next time the hook is ensured.
 */

const URL_ = 'https://kodus.example/webhook';
const orgTeam = { organizationId: 'org-1', teamId: 'team-1' };
const repositories = [
    {
        id: '1',
        name: 'r1',
        full_name: 'acme/r1',
        organizationName: 'acme',
    },
];

const quiet = (service: any) =>
    Object.defineProperty(service, 'logger', {
        value: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });

describe('GitHub token hook', () => {
    const make = (existing?: { events: string[] }) => {
        const service = quiet(Object.create(GithubService.prototype));
        jest.spyOn(service, 'getGithubAuthDetails').mockResolvedValue({
            authMode: AuthMode.TOKEN,
        });
        jest.spyOn(service, 'getCorrectOwner').mockResolvedValue('acme');
        jest.spyOn(service, 'getGithubWebhookUrl').mockReturnValue(URL_);
        const repos = {
            listWebhooks: jest.fn().mockResolvedValue({
                data: existing
                    ? [
                          {
                              id: 9,
                              active: true,
                              config: { url: URL_ },
                              events: existing.events,
                          },
                      ]
                    : [],
            }),
            createWebhook: jest.fn().mockResolvedValue({ data: { id: 1 } }),
            updateWebhook: jest.fn().mockResolvedValue({}),
        };
        jest.spyOn(service, 'instanceOctokit').mockResolvedValue({ repos });
        return { service, repos };
    };

    it('subscribes a new hook to resolved review threads', async () => {
        const { service, repos } = make();

        await service.ensureRepositoryWebhooks({
            organizationAndTeamData: orgTeam,
            repositories,
        });

        expect(repos.createWebhook).toHaveBeenCalledWith(
            expect.objectContaining({
                events: expect.arrayContaining([
                    'pull_request',
                    'pull_request_review_thread',
                ]),
            }),
        );
    });

    it('adds review threads to a hook created before them', async () => {
        const { service, repos } = make({
            events: [
                'push',
                'pull_request',
                'issue_comment',
                'pull_request_review_comment',
                'pull_request_review',
            ],
        });

        await service.ensureRepositoryWebhooks({
            organizationAndTeamData: orgTeam,
            repositories,
        });

        expect(repos.updateWebhook).toHaveBeenCalledWith(
            expect.objectContaining({
                hook_id: 9,
                events: expect.arrayContaining(['pull_request_review_thread']),
            }),
        );
        expect(repos.createWebhook).not.toHaveBeenCalled();
    });
});

describe('Forgejo hook', () => {
    const make = (existing?: { events: string[] }) => {
        const service = quiet(Object.create(ForgejoService.prototype));
        Object.defineProperty(service, 'configService', {
            value: { get: () => URL_ },
        });
        jest.spyOn(service, 'getAuthDetails').mockResolvedValue({});
        jest.spyOn(service, 'createForgejoClient').mockReturnValue({});
        forgejoListHooks.mockResolvedValue({
            data: existing
                ? [{ id: 1, config: { url: URL_ }, events: existing.events }]
                : [],
            response: { status: 200 },
        });
        forgejoCreateHook.mockResolvedValue({
            data: { id: 2 },
            response: { status: 201 },
        });
        forgejoEditHook.mockResolvedValue({
            data: { id: 1 },
            response: { status: 200 },
        });
        return service;
    };
    const forgejoRepositories = [{ id: '1', name: 'acme/r1' }];

    afterEach(() => jest.clearAllMocks());

    it('subscribes a new hook to label changes', async () => {
        await make().ensureRepositoryWebhooks({
            organizationAndTeamData: orgTeam,
            repositories: forgejoRepositories,
        });

        expect(forgejoCreateHook).toHaveBeenCalledWith(
            expect.objectContaining({
                body: expect.objectContaining({
                    events: expect.arrayContaining([
                        'pull_request',
                        'pull_request_label',
                    ]),
                }),
            }),
        );
    });

    it('adds label changes to a hook created before them', async () => {
        await make({
            events: [
                'push',
                'pull_request',
                'issue_comment',
                'pull_request_review',
                'pull_request_review_comment',
            ],
        }).ensureRepositoryWebhooks({
            organizationAndTeamData: orgTeam,
            repositories: forgejoRepositories,
        });

        expect(forgejoEditHook).toHaveBeenCalledWith(
            expect.objectContaining({
                path: expect.objectContaining({ id: 1 }),
                body: expect.objectContaining({
                    events: expect.arrayContaining(['pull_request_label']),
                }),
            }),
        );
        expect(forgejoCreateHook).not.toHaveBeenCalled();
    });
});
