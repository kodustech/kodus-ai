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

import { BitbucketCloudService } from './bitbucket/bitbucket-cloud.service';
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

const GITHUB_EVENTS = [
    'push',
    'pull_request',
    'issue_comment',
    'pull_request_review_comment',
    'pull_request_review',
    'pull_request_review_thread',
];
const FORGEJO_EVENTS = [
    'push',
    'pull_request',
    'issue_comment',
    'pull_request_review',
    'pull_request_review_comment',
    'pull_request_label',
];
const BITBUCKET_EVENTS = [
    'pullrequest:created',
    'pullrequest:updated',
    'pullrequest:rejected',
    'pullrequest:fulfilled',
    'pullrequest:comment_created',
    'pullrequest:comment_resolved',
    'repo:push',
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

        expect(repos.createWebhook).toHaveBeenCalledWith({
            owner: 'acme',
            repo: 'r1',
            config: { url: URL_, content_type: 'json', insecure_ssl: '0' },
            events: GITHUB_EVENTS,
            active: true,
        });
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

        expect(repos.updateWebhook).toHaveBeenCalledWith({
            owner: 'acme',
            repo: 'r1',
            hook_id: 9,
            events: GITHUB_EVENTS,
            active: true,
        });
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

        expect(forgejoCreateHook).toHaveBeenCalledWith({
            client: {},
            path: { owner: 'acme', repo: 'r1' },
            body: {
                type: 'forgejo',
                config: { url: URL_, content_type: 'json' },
                events: FORGEJO_EVENTS,
                active: true,
            },
        });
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

        expect(forgejoEditHook).toHaveBeenCalledWith({
            client: {},
            path: { owner: 'acme', repo: 'r1', id: 1 },
            body: {
                config: { url: URL_, content_type: 'json' },
                events: FORGEJO_EVENTS,
                active: true,
            },
        });
        expect(forgejoCreateHook).not.toHaveBeenCalled();
    });
});

describe('Bitbucket Cloud hook', () => {
    const before = [
        'pullrequest:created',
        'pullrequest:updated',
        'pullrequest:rejected',
        'pullrequest:fulfilled',
        'pullrequest:comment_created',
        'repo:push',
    ];
    const make = (existing?: Record<string, unknown>) => {
        process.env.GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK = URL_;
        const service = quiet(Object.create(BitbucketCloudService.prototype));
        jest.spyOn(service, 'getAuthDetails').mockResolvedValue({});
        const webhooks = {
            listForRepo: jest.fn().mockResolvedValue({
                data: { values: existing ? [existing] : [] },
            }),
            create: jest.fn().mockResolvedValue({}),
            update: jest.fn().mockResolvedValue({}),
        };
        jest.spyOn(service, 'instanceBitbucketApi').mockReturnValue({
            webhooks,
        });
        jest.spyOn(service, 'getPaginatedResults').mockImplementation(
            async (_api: unknown, res: any) => res.data.values,
        );
        return { service, webhooks };
    };
    const bitbucketRepositories = [{ id: 'r1', workspaceId: 'ws' }];

    it('subscribes a new hook to resolved comments', async () => {
        const { service, webhooks } = make();

        await service.ensureRepositoryWebhooks({
            organizationAndTeamData: orgTeam,
            repositories: bitbucketRepositories,
        });

        expect(webhooks.create).toHaveBeenCalledWith({
            repo_slug: '{r1}',
            workspace: '{ws}',
            _body: {
                description: 'Kodus Webhook',
                url: URL_,
                active: true,
                events: BITBUCKET_EVENTS,
            },
        });
    });

    it('adds resolved comments to a hook created before them, keeping its other events', async () => {
        const { service, webhooks } = make({
            uuid: '{hook-1}',
            url: URL_,
            description: 'Kodus Webhook',
            active: true,
            events: [...before, 'repo:fork'],
        });

        const result = await service.ensureRepositoryWebhooks({
            organizationAndTeamData: orgTeam,
            repositories: bitbucketRepositories,
        });

        expect(webhooks.update).toHaveBeenCalledWith({
            repo_slug: '{r1}',
            workspace: '{ws}',
            uid: '{hook-1}',
            _body: {
                description: 'Kodus Webhook',
                url: URL_,
                active: true,
                events: [
                    ...before,
                    'repo:fork',
                    'pullrequest:comment_resolved',
                ],
            },
        });
        expect(webhooks.create).not.toHaveBeenCalled();
        expect(result.configured).toEqual(['r1']);
    });

    it('leaves a hook that already has every event alone', async () => {
        const { service, webhooks } = make({
            uuid: '{hook-1}',
            url: URL_,
            events: [...before, 'pullrequest:comment_resolved'],
        });

        await service.ensureRepositoryWebhooks({
            organizationAndTeamData: orgTeam,
            repositories: bitbucketRepositories,
        });

        expect(webhooks.update).not.toHaveBeenCalled();
        expect(webhooks.create).not.toHaveBeenCalled();
    });

    it.each([
        [
            'events cannot be read',
            { uuid: '{hook-1}', url: URL_ },
            'Bitbucket refused the webhook: its events could not be read.',
        ],
        [
            'id is missing while events are',
            { url: URL_, events: before },
            'Bitbucket refused the webhook: it has no id to update.',
        ],
    ])(
        'reports a hook whose %s as not set up, and leaves it as it is',
        async (_name, existing, reason) => {
            const { service, webhooks } = make(existing);

            const result = await service.ensureRepositoryWebhooks({
                organizationAndTeamData: orgTeam,
                repositories: bitbucketRepositories,
            });

            expect(result.configured).toEqual([]);
            expect(result.failed).toEqual({ r1: { kind: 'error', reason } });
            expect(webhooks.update).not.toHaveBeenCalled();
            expect(webhooks.create).not.toHaveBeenCalled();
        },
    );
});
