jest.mock(
    '../../../../ee/configs/environment/environment',
    () => ({ environment: {} }),
    { virtual: true },
);

const forgejoListHooks = jest.fn();
const forgejoCreateHook = jest.fn();
jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    repoListHooks: (...args: unknown[]) => forgejoListHooks(...args),
    repoCreateHook: (...args: unknown[]) => forgejoCreateHook(...args),
}));

import { deriveWebhookSecret } from '@libs/common/utils/webhooks/webhookSignature';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

import { BitbucketCloudService } from './bitbucket/bitbucket-cloud.service';
import { ForgejoService } from './forgejo.service';
import { GithubService } from './github/github.service';

/**
 * The approval re-check starts from events Kodus's repository hook must be
 * subscribed to: a new hook gets them, and an existing one is updated to them
 * the next time the hook is ensured, whether or not that also puts the
 * repository's secret on it (webhook-secret-install.spec.ts).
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
// `pull_request` turns on its sub-events too, label changes among them.
const FORGEJO_EVENTS = [
    'push',
    'pull_request',
    'issue_comment',
    'pull_request_review',
    'pull_request_review_comment',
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

const secretOf = (platformType: PlatformType, repositoryId: string) =>
    deriveWebhookSecret({ platformType, repositoryId });
const signing = (on: boolean) => {
    process.env.CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE = String(on);
};

const ENV = [
    'CODE_MANAGEMENT_WEBHOOK_TOKEN',
    'CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE',
    'GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK',
] as const;
const previousEnv = ENV.map((name) => [name, process.env[name]] as const);

beforeEach(() => {
    process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN = 'root-webhook-token';
    signing(false);
});
afterAll(() => {
    for (const [name, value] of previousEnv) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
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
            config: {
                url: URL_,
                content_type: 'json',
                insecure_ssl: '0',
                secret: secretOf(PlatformType.GITHUB, '1'),
            },
            events: GITHUB_EVENTS,
            active: true,
        });
    });

    it('adds review threads along with the secret', async () => {
        signing(true);
        const { service, repos } = make({ events: ['push', 'pull_request'] });

        await service.ensureRepositoryWebhooks({
            organizationAndTeamData: orgTeam,
            repositories,
        });

        expect(repos.updateWebhook.mock.calls).toEqual([
            [
                {
                    owner: 'acme',
                    repo: 'r1',
                    hook_id: 9,
                    config: {
                        url: URL_,
                        content_type: 'json',
                        insecure_ssl: '0',
                        secret: secretOf(PlatformType.GITHUB, '1'),
                    },
                    events: GITHUB_EVENTS,
                    active: true,
                },
            ],
        ]);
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
    const make = () => {
        const service = quiet(Object.create(ForgejoService.prototype));
        Object.defineProperty(service, 'configService', {
            value: { get: () => URL_ },
        });
        jest.spyOn(service, 'getAuthDetails').mockResolvedValue({});
        jest.spyOn(service, 'createForgejoClient').mockReturnValue({});
        forgejoListHooks.mockResolvedValue({
            data: [],
            response: { status: 200 },
        });
        forgejoCreateHook.mockResolvedValue({
            data: { id: 2 },
            response: { status: 201 },
        });
        return service;
    };
    const forgejoRepositories = [{ id: '1', name: 'acme/r1' }];

    afterEach(() => jest.clearAllMocks());

    it('subscribes a new hook to pull requests, label changes included', async () => {
        await make().ensureRepositoryWebhooks({
            organizationAndTeamData: orgTeam,
            repositories: forgejoRepositories,
        });

        expect(forgejoCreateHook).toHaveBeenCalledWith({
            client: {},
            path: { owner: 'acme', repo: 'r1' },
            body: {
                type: 'forgejo',
                config: {
                    url: URL_,
                    content_type: 'json',
                    secret: secretOf(PlatformType.FORGEJO, '1'),
                },
                events: FORGEJO_EVENTS,
                active: true,
            },
        });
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
                secret: secretOf(PlatformType.BITBUCKET, 'r1'),
            },
        });
    });

    it('adds resolved comments along with the secret', async () => {
        signing(true);
        const { service, webhooks } = make({
            uuid: '{hook-1}',
            url: URL_,
            active: false,
            events: [...before, 'repo:fork'],
        });

        const result = await service.ensureRepositoryWebhooks({
            organizationAndTeamData: orgTeam,
            repositories: bitbucketRepositories,
        });

        expect(webhooks.update.mock.calls).toEqual([
            [
                {
                    repo_slug: '{r1}',
                    workspace: '{ws}',
                    uid: '{hook-1}',
                    _body: {
                        description: 'Kodus Webhook',
                        url: URL_,
                        active: false,
                        events: [...BITBUCKET_EVENTS, 'repo:fork'],
                        secret: secretOf(PlatformType.BITBUCKET, 'r1'),
                    },
                },
            ],
        ]);
        expect(result.configured).toEqual(['r1']);
        expect(result.unsigned).toBeUndefined();
    });

    it('adds resolved comments to a hook created before them, keeping its other events', async () => {
        const { service, webhooks } = make({
            uuid: '{hook-1}',
            url: URL_,
            description: 'Kodus Webhook',
            active: true,
            skip_cert_verification: true,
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
                skip_cert_verification: true,
                events: [...BITBUCKET_EVENTS, 'repo:fork'],
            },
        });
        expect(webhooks.create).not.toHaveBeenCalled();
        expect(result.configured).toEqual(['r1']);
        // It still has no secret, so the integration must not read as signed.
        expect(result.unsigned).toBe(1);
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
