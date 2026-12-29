import { deriveWebhookSecret } from '@libs/common/utils/webhooks/webhookSignature';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

const repoListHooks = jest.fn();
const repoCreateHook = jest.fn();
const repoEditHook = jest.fn();
const repoDeleteHook = jest.fn();

jest.mock('@llamaduck/forgejo-ts', () => ({
    ...jest.requireActual('@llamaduck/forgejo-ts'),
    repoListHooks: (...args: unknown[]) => repoListHooks(...args),
    repoCreateHook: (...args: unknown[]) => repoCreateHook(...args),
    repoEditHook: (...args: unknown[]) => repoEditHook(...args),
    repoDeleteHook: (...args: unknown[]) => repoDeleteHook(...args),
}));

import { BitbucketCloudService } from './bitbucket/bitbucket-cloud.service';
import { BitbucketDataCenterService } from './bitbucket/bitbucket-data-center.service';
import { ForgejoService } from './forgejo.service';
import { GithubService } from './github/github.service';
import { GitlabService } from './gitlab.service';

/**
 * Every provider's webhook setup registers each repository's secret, on new
 * hooks and on the ones created before signing, and marks the integration as
 * version 2 only when every selected repository took it. A repository that
 * fails is recorded with its reason and the run goes on, so the failure shows
 * as an integration left unmarked.
 */
const ROOT = 'root-webhook-token';
const INTEGRATION = 'int-1';
const URL = 'https://kodus.example/webhook';
const orgTeam = { organizationId: 'org-1', teamId: 'team-1' };
const logger = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
};

const build = <T extends object>(
    Service: { prototype: T },
    fields: Record<string, unknown>,
) => {
    const service: any = Object.create(Service.prototype);
    Object.assign(service, {
        logger,
        authIntegrationService: { markWebhooksSigned: jest.fn() },
        // The connection whose setup outcome is recorded.
        integrationService: {
            findOne: jest.fn().mockResolvedValue({ uuid: INTEGRATION }),
        },
        integrationConfigService: {
            findIntegrationConfigFormatted: jest.fn().mockResolvedValue({}),
            createOrUpdateConfig: jest.fn(),
        },
        ...fields,
    });
    return service;
};

describe('webhook secret installation', () => {
    const previousRoot = process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN;
    const previousUrls = {
        gitlab: process.env.API_GITLAB_CODE_MANAGEMENT_WEBHOOK,
        bitbucket: process.env.GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK,
    };
    // The secret of the repository each test sets up, on its server.
    const secretOf = (
        platformType: PlatformType,
        repositoryId: string,
        host?: string,
    ) => deriveWebhookSecret({ platformType, host, repositoryId });

    beforeAll(() => {
        process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN = ROOT;
        process.env.API_GITLAB_CODE_MANAGEMENT_WEBHOOK = URL;
        process.env.GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK = URL;
    });
    afterAll(() => {
        process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN = previousRoot;
        process.env.API_GITLAB_CODE_MANAGEMENT_WEBHOOK = previousUrls.gitlab;
        process.env.GLOBAL_BITBUCKET_CODE_MANAGEMENT_WEBHOOK =
            previousUrls.bitbucket;
    });
    beforeEach(() => {
        repoListHooks.mockReset();
        repoCreateHook.mockReset();
        repoEditHook.mockReset();
        repoDeleteHook.mockReset();
        // Rewriting a hook that exists is the secret upgrade's job.
        process.env.CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE = 'true';
    });

    afterEach(() => {
        delete process.env.CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE;
    });

    describe('GitHub (personal token)', () => {
        // After the root secret is set, in the outer beforeAll.
        let secret: string;
        beforeAll(() => {
            secret = secretOf(PlatformType.GITHUB, '10');
        });
        const make = (existingHooks: unknown[]) => {
            const octokit = {
                repos: {
                    listWebhooks: jest
                        .fn()
                        .mockResolvedValue({ data: existingHooks }),
                    createWebhook: jest
                        .fn()
                        .mockResolvedValue({ data: { id: 2 } }),
                    updateWebhook: jest
                        .fn()
                        .mockResolvedValue({ data: { id: 1 } }),
                    deleteWebhook: jest.fn(),
                },
            };
            const service = build(GithubService, {
                configService: { get: () => URL },
            });
            jest.spyOn(service, 'getGithubAuthDetails').mockResolvedValue({
                authMode: AuthMode.TOKEN,
                integrationId: INTEGRATION,
            });
            jest.spyOn(service, 'instanceOctokit').mockResolvedValue(octokit);
            jest.spyOn(service, 'getCorrectOwner').mockResolvedValue('acme');
            jest.spyOn(
                service,
                'findOneByOrganizationAndTeamDataAndConfigKey',
            ).mockResolvedValue([{ id: '10', name: 'api' }]);
            return { service, octokit };
        };

        it('keeps the certificate setting an admin chose when adding the secret', async () => {
            const { service, octokit } = make([
                {
                    id: 1,
                    config: {
                        url: URL,
                        content_type: 'form',
                        insecure_ssl: '1',
                    },
                },
            ]);

            await service.createPullRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            expect(octokit.repos.updateWebhook).toHaveBeenCalledWith(
                expect.objectContaining({
                    hook_id: 1,
                    config: {
                        url: URL,
                        content_type: 'form',
                        insecure_ssl: '1',
                        secret,
                    },
                }),
            );
        });

        it('sets the secret on the existing hook in place, without deleting it', async () => {
            const { service, octokit } = make([
                { id: 1, config: { url: URL } },
            ]);

            await service.createPullRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            expect(octokit.repos.deleteWebhook).not.toHaveBeenCalled();
            expect(octokit.repos.updateWebhook).toHaveBeenCalledWith(
                expect.objectContaining({
                    hook_id: 1,
                    config: expect.objectContaining({ secret }),
                }),
            );
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).toHaveBeenCalledWith(INTEGRATION);
        });

        it('leaves an existing hook as it was while the upgrade is off, and does not mark the integration', async () => {
            process.env.CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE = 'false';
            const { service, octokit } = make([
                { id: 1, config: { url: URL } },
            ]);

            await service.createPullRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            expect(octokit.repos.updateWebhook).not.toHaveBeenCalled();
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).not.toHaveBeenCalled();
        });

        it('puts the secret on an existing hook when the integration is already signed, with the upgrade off', async () => {
            // A repository selected after the integration was marked may bring
            // a hook from before signing; left unsigned, its deliveries would
            // be refused once refusals are enforced.
            process.env.CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE = 'false';
            const { service, octokit } = make([
                { id: 1, config: { url: URL } },
            ]);
            jest.spyOn(service, 'getGithubAuthDetails').mockResolvedValue({
                authMode: AuthMode.TOKEN,
                integrationId: INTEGRATION,
                webhookVersion: 2,
            });

            await service.createPullRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            expect(octokit.repos.updateWebhook).toHaveBeenCalledWith(
                expect.objectContaining({
                    hook_id: 1,
                    config: expect.objectContaining({ secret }),
                }),
            );
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).toHaveBeenCalledWith(INTEGRATION);
        });

        it('keeps the hook as it was created before, adding only the secret', async () => {
            // What main created; an update that changed it would cut events
            // a customer's repository receives today.
            const asCreatedBefore = {
                owner: 'acme',
                repo: 'api',
                config: {
                    url: URL,
                    content_type: 'json',
                    insecure_ssl: '0',
                },
                events: [
                    'push',
                    'pull_request',
                    'issue_comment',
                    'pull_request_review_comment',
                    'pull_request_review',
                    'pull_request_review_thread',
                ],
                active: true,
            };
            const existing = make([{ id: 1, config: { url: URL } }]);
            await existing.service.createPullRequestWebhook({
                organizationAndTeamData: orgTeam,
            });
            const missing = make([]);
            await missing.service.createPullRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            const withSecret = {
                ...asCreatedBefore,
                config: { ...asCreatedBefore.config, secret },
            };
            expect(existing.octokit.repos.updateWebhook).toHaveBeenCalledWith({
                ...withSecret,
                hook_id: 1,
            });
            expect(missing.octokit.repos.createWebhook).toHaveBeenCalledWith(
                withSecret,
            );
        });

        it('creates a missing hook with the secret', async () => {
            const { service, octokit } = make([]);

            await service.createPullRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            expect(octokit.repos.createWebhook).toHaveBeenCalledWith(
                expect.objectContaining({
                    config: expect.objectContaining({ secret }),
                }),
            );
        });

        it('does not mark the integration when a repository fails', async () => {
            const { service, octokit } = make([]);
            octokit.repos.createWebhook.mockRejectedValue(new Error('403'));

            await service.createPullRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            expect(octokit.repos.createWebhook).toHaveBeenCalled();
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).not.toHaveBeenCalled();
        });
    });

    describe('GitLab', () => {
        // After the root secret is set, in the outer beforeAll.
        let secret: string;
        beforeAll(() => {
            secret = secretOf(PlatformType.GITLAB, '10');
        });
        const make = (hooks: unknown[], editFails = false) => {
            const ProjectHooks = {
                all: jest.fn().mockResolvedValue(hooks),
                add: jest.fn().mockResolvedValue({}),
                edit: editFails
                    ? jest.fn().mockRejectedValue(new Error('403'))
                    : jest.fn().mockResolvedValue({}),
                remove: jest.fn(),
            };
            const service = build(GitlabService, {});
            jest.spyOn(
                service,
                'findOneByOrganizationAndTeamDataAndConfigKey',
            ).mockResolvedValue([{ id: '10', name: 'api' }]);
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
                integrationId: INTEGRATION,
            });
            jest.spyOn(service, 'instanceGitlabApi').mockReturnValue({
                ProjectHooks,
            });
            jest.spyOn(
                service,
                'recordWebhookCreationFailuresGuarded',
            ).mockResolvedValue(undefined);
            return { service, ProjectHooks };
        };

        it('sets the token on a hook created before signing', async () => {
            const { service, ProjectHooks } = make([{ id: 7, url: URL }]);

            await service.createMergeRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            expect(ProjectHooks.edit).toHaveBeenCalledWith(
                '10',
                7,
                URL,
                expect.objectContaining({ token: secret }),
            );
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).toHaveBeenCalledWith(INTEGRATION);
        });

        it('leaves an existing hook as it was while the upgrade is off, and does not mark the integration', async () => {
            process.env.CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE = 'false';
            const { service, ProjectHooks } = make([{ id: 7, url: URL }]);

            await service.createMergeRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            expect(ProjectHooks.edit).not.toHaveBeenCalled();
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).not.toHaveBeenCalled();
        });

        it('sets the token on an existing hook when the integration is already signed, with the upgrade off', async () => {
            process.env.CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE = 'false';
            const { service, ProjectHooks } = make([{ id: 7, url: URL }]);
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
                integrationId: INTEGRATION,
                webhookVersion: 2,
            });

            await service.createMergeRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            expect(ProjectHooks.add).not.toHaveBeenCalled();
            expect(ProjectHooks.edit).toHaveBeenCalledWith(
                '10',
                7,
                URL,
                expect.objectContaining({ token: secret }),
            );
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).toHaveBeenCalledWith(INTEGRATION);
        });

        it('creates a missing hook with the token', async () => {
            const { service, ProjectHooks } = make([]);
            ProjectHooks.all
                .mockResolvedValueOnce([])
                .mockResolvedValueOnce([{ id: 8, url: URL }]);

            await service.createMergeRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            expect(ProjectHooks.add).toHaveBeenCalledWith(
                '10',
                URL,
                expect.objectContaining({ token: secret }),
            );
            expect(ProjectHooks.edit).not.toHaveBeenCalled();
        });

        it('does not mark the integration when a project keeps no token', async () => {
            const { service } = make([{ id: 7, url: URL }], true);

            await service.createMergeRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).not.toHaveBeenCalled();
        });
    });

    describe('Bitbucket Cloud', () => {
        // After the root secret is set, in the outer beforeAll.
        let secret: string;
        beforeAll(() => {
            secret = secretOf(PlatformType.BITBUCKET, 'r1');
        });
        const makeCloud = (existing: unknown[], repos: unknown[]) => {
            const webhooks = {
                listForRepo: jest.fn().mockResolvedValue({}),
                create: jest.fn().mockResolvedValue({}),
                update: jest.fn().mockResolvedValue({}),
            };
            const service = build(BitbucketCloudService, {});
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
                integrationId: INTEGRATION,
            });
            jest.spyOn(service, 'instanceBitbucketApi').mockReturnValue({
                webhooks,
            });
            jest.spyOn(
                service,
                'findOneByOrganizationAndTeamDataAndConfigKey',
            ).mockResolvedValue(repos);
            jest.spyOn(service, 'getPaginatedResults').mockResolvedValue(
                existing,
            );
            return { service, webhooks };
        };

        it('keeps a paused hook paused and the events added to it', async () => {
            const { service, webhooks } = makeCloud(
                [
                    {
                        uuid: '{hook}',
                        url: URL,
                        active: false,
                        events: ['pullrequest:created', 'repo:push'],
                    },
                ],
                [{ id: 'r1', workspaceId: 'w1' }],
            );

            await service.createWebhook(orgTeam);

            const { _body } = webhooks.update.mock.calls[0][0];
            expect(_body.active).toBe(false);
            expect(_body.events).toEqual([
                'pullrequest:created',
                'pullrequest:updated',
                'pullrequest:rejected',
                'pullrequest:fulfilled',
                'pullrequest:comment_created',
                'pullrequest:comment_resolved',
                'repo:push',
            ]);
            expect(_body.secret).toBe(secret);
        });

        it('creates a missing hook with the secret, as main created it', async () => {
            const { service, webhooks } = makeCloud(
                [{ uuid: '{other}', url: 'https://elsewhere.example' }],
                [{ id: 'r1', workspaceId: 'w1' }],
            );

            await service.createWebhook(orgTeam);

            expect(webhooks.update).not.toHaveBeenCalled();
            expect(webhooks.create).toHaveBeenCalledWith({
                repo_slug: '{r1}',
                workspace: '{w1}',
                _body: {
                    description: 'Kodus Webhook',
                    url: URL,
                    active: true,
                    events: [
                        'pullrequest:created',
                        'pullrequest:updated',
                        'pullrequest:rejected',
                        'pullrequest:fulfilled',
                        'pullrequest:comment_created',
                        'pullrequest:comment_resolved',
                        'repo:push',
                    ],
                    secret,
                },
            });
        });

        it('does not mark the integration when a repository fails', async () => {
            const { service, webhooks } = makeCloud(
                [],
                [{ id: 'r1', workspaceId: 'w1' }],
            );
            webhooks.create.mockRejectedValue(new Error('403'));

            await service.createWebhook(orgTeam);

            expect(webhooks.create).toHaveBeenCalled();
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).not.toHaveBeenCalled();
        });

        it('does not mark an integration with no repository', async () => {
            const { service } = makeCloud([], []);

            await service.createWebhook(orgTeam);

            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).not.toHaveBeenCalled();
        });

        it('sets the secret on the existing hook and marks the integration', async () => {
            const webhooks = {
                listForRepo: jest.fn().mockResolvedValue({}),
                create: jest.fn(),
                update: jest.fn().mockResolvedValue({}),
            };
            const service = build(BitbucketCloudService, {});
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
                integrationId: INTEGRATION,
            });
            jest.spyOn(service, 'instanceBitbucketApi').mockReturnValue({
                webhooks,
            });
            jest.spyOn(
                service,
                'findOneByOrganizationAndTeamDataAndConfigKey',
            ).mockResolvedValue([{ id: 'r1', workspaceId: 'w1' }]);
            jest.spyOn(service, 'getPaginatedResults').mockResolvedValue([
                { uuid: '{hook}', url: URL },
            ]);

            await service.createWebhook(orgTeam);

            expect(webhooks.create).not.toHaveBeenCalled();
            // As main created it, plus the secret.
            expect(webhooks.update).toHaveBeenCalledWith({
                repo_slug: '{r1}',
                workspace: '{w1}',
                uid: '{hook}',
                _body: {
                    description: 'Kodus Webhook',
                    url: URL,
                    active: true,
                    events: [
                        'pullrequest:created',
                        'pullrequest:updated',
                        'pullrequest:rejected',
                        'pullrequest:fulfilled',
                        'pullrequest:comment_created',
                        'pullrequest:comment_resolved',
                        'repo:push',
                    ],
                    secret,
                },
            });
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).toHaveBeenCalledWith(INTEGRATION);
        });

        it('leaves an existing hook as it was while the upgrade is off, and does not mark the integration', async () => {
            process.env.CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE = 'false';
            const webhooks = {
                listForRepo: jest.fn().mockResolvedValue({}),
                create: jest.fn(),
                update: jest.fn().mockResolvedValue({}),
            };
            const service = build(BitbucketCloudService, {});
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
                integrationId: INTEGRATION,
            });
            jest.spyOn(service, 'instanceBitbucketApi').mockReturnValue({
                webhooks,
            });
            jest.spyOn(
                service,
                'findOneByOrganizationAndTeamDataAndConfigKey',
            ).mockResolvedValue([{ id: 'r1', workspaceId: 'w1' }]);
            jest.spyOn(service, 'getPaginatedResults').mockResolvedValue([
                {
                    uuid: '{hook}',
                    url: URL,
                    events: [
                        'pullrequest:created',
                        'pullrequest:updated',
                        'pullrequest:rejected',
                        'pullrequest:fulfilled',
                        'pullrequest:comment_created',
                        'pullrequest:comment_resolved',
                        'repo:push',
                    ],
                },
            ]);

            await service.createWebhook(orgTeam);

            expect(webhooks.update).not.toHaveBeenCalled();
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).not.toHaveBeenCalled();
        });

        it('puts the secret on an existing hook when the integration is already signed, with the upgrade off', async () => {
            process.env.CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE = 'false';
            const { service, webhooks } = makeCloud(
                [{ uuid: '{hook}', url: URL, skip_cert_verification: true }],
                [{ id: 'r1', workspaceId: 'w1' }],
            );
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
                integrationId: INTEGRATION,
                webhookVersion: 2,
            });

            await service.createWebhook(orgTeam);

            expect(webhooks.create).not.toHaveBeenCalled();
            expect(webhooks.update).toHaveBeenCalledWith(
                expect.objectContaining({
                    uid: '{hook}',
                    _body: expect.objectContaining({
                        secret,
                        skip_cert_verification: true,
                    }),
                }),
            );
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).toHaveBeenCalledWith(INTEGRATION);
        });
    });

    describe('Bitbucket Data Center', () => {
        // After the root secret is set, in the outer beforeAll.
        let secret: string;
        beforeAll(() => {
            secret = secretOf(PlatformType.BITBUCKET, '42');
        });
        const dcBody = (value: string) => ({
            name: 'Kodus Webhook',
            url: URL,
            active: true,
            events: [
                'pr:opened',
                'pr:modified',
                'pr:reviewer:updated',
                'pr:comment:added',
                'pr:merged',
                'pr:declined',
                'pr:from_ref_updated',
                'repo:refs_changed',
            ],
            configuration: { secret: value },
        });
        const makeDc = (existing: unknown[], repos: unknown[]) => {
            const axios = {
                get: jest.fn().mockResolvedValue({
                    data: { values: existing },
                }),
                post: jest.fn().mockResolvedValue({}),
                put: jest.fn().mockResolvedValue({}),
            };
            const service = build(BitbucketDataCenterService, {
                configService: { get: () => URL },
                integrationConfigService: {
                    findOne: jest
                        .fn()
                        .mockResolvedValue({ configValue: repos }),
                },
            });
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
                integrationId: INTEGRATION,
            });
            jest.spyOn(service, 'getAxiosInstance').mockReturnValue(axios);
            return { service, axios };
        };
        const repo42 = { id: '42', workspaceId: 'PRJ', name: 'api' };

        it('keeps a paused hook paused and the events added to it', async () => {
            const { service, axios } = makeDc(
                [
                    {
                        id: 5,
                        url: URL,
                        active: false,
                        events: ['pr:opened', 'repo:refs_changed'],
                    },
                ],
                [repo42],
            );

            await service.createWebhook(orgTeam);

            expect(axios.put).toHaveBeenCalledWith(
                '/projects/PRJ/repos/api/webhooks/5',
                {
                    ...dcBody(secret),
                    active: false,
                    events: dcBody(secret).events,
                },
            );
        });

        it('keeps what an admin set on the hook when adding the secret', async () => {
            const { service, axios } = makeDc(
                [
                    {
                        id: 5,
                        url: URL,
                        name: 'Kodus (self-signed)',
                        active: true,
                        sslVerificationRequired: false,
                        configuration: { createdBy: 'admin' },
                        events: dcBody('').events,
                    },
                ],
                [repo42],
            );

            await service.createWebhook(orgTeam);

            expect(axios.put).toHaveBeenCalledWith(
                '/projects/PRJ/repos/api/webhooks/5',
                {
                    ...dcBody(secret),
                    name: 'Kodus (self-signed)',
                    sslVerificationRequired: false,
                    configuration: { createdBy: 'admin', secret },
                },
            );
        });

        it('creates a missing hook with the secret', async () => {
            const { service, axios } = makeDc([], [repo42]);

            await service.createWebhook(orgTeam);

            expect(axios.put).not.toHaveBeenCalled();
            expect(axios.post).toHaveBeenCalledWith(
                '/projects/PRJ/repos/api/webhooks',
                dcBody(secret),
            );
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).toHaveBeenCalledWith(INTEGRATION);
        });

        it('does not mark the integration when a repository fails', async () => {
            const { service, axios } = makeDc([], [repo42]);
            axios.post.mockRejectedValue(new Error('403'));

            await service.createWebhook(orgTeam);

            expect(axios.post).toHaveBeenCalled();
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).not.toHaveBeenCalled();
        });

        it('does not mark an integration with no repository', async () => {
            const { service } = makeDc([], []);

            await service.createWebhook(orgTeam);

            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).not.toHaveBeenCalled();
        });

        it('sets the secret on the existing hook and marks the integration', async () => {
            const axios = {
                get: jest.fn().mockResolvedValue({
                    data: { values: [{ id: 5, url: URL }] },
                }),
                post: jest.fn(),
                put: jest.fn().mockResolvedValue({}),
            };
            const service = build(BitbucketDataCenterService, {
                configService: { get: () => URL },
                integrationConfigService: {
                    findOne: jest.fn().mockResolvedValue({
                        configValue: [
                            { id: '42', workspaceId: 'PRJ', name: 'api' },
                        ],
                    }),
                },
            });
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
                integrationId: INTEGRATION,
            });
            jest.spyOn(service, 'getAxiosInstance').mockReturnValue(axios);

            await service.createWebhook(orgTeam);

            expect(axios.post).not.toHaveBeenCalled();
            // As main created it, plus the secret.
            expect(axios.put).toHaveBeenCalledWith(
                '/projects/PRJ/repos/api/webhooks/5',
                dcBody(secret),
            );
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).toHaveBeenCalledWith(INTEGRATION);
        });

        it('leaves an existing hook as it was while the upgrade is off, and does not mark the integration', async () => {
            process.env.CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE = 'false';
            const axios = {
                get: jest.fn().mockResolvedValue({
                    data: { values: [{ id: 5, url: URL }] },
                }),
                post: jest.fn(),
                put: jest.fn().mockResolvedValue({}),
            };
            const service = build(BitbucketDataCenterService, {
                configService: { get: () => URL },
                integrationConfigService: {
                    findOne: jest.fn().mockResolvedValue({
                        configValue: [
                            { id: '42', workspaceId: 'PRJ', name: 'api' },
                        ],
                    }),
                },
            });
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
                integrationId: INTEGRATION,
            });
            jest.spyOn(service, 'getAxiosInstance').mockReturnValue(axios);

            await service.createWebhook(orgTeam);

            expect(axios.put).not.toHaveBeenCalled();
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).not.toHaveBeenCalled();
        });

        it('puts the secret on an existing hook when the integration is already signed, with the upgrade off', async () => {
            process.env.CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE = 'false';
            const axios = {
                get: jest.fn().mockResolvedValue({
                    data: { values: [{ id: 5, url: URL }] },
                }),
                post: jest.fn(),
                put: jest.fn().mockResolvedValue({}),
            };
            const service = build(BitbucketDataCenterService, {
                configService: { get: () => URL },
                integrationConfigService: {
                    findOne: jest.fn().mockResolvedValue({
                        configValue: [
                            { id: '42', workspaceId: 'PRJ', name: 'api' },
                        ],
                    }),
                },
            });
            jest.spyOn(service, 'getAuthDetails').mockResolvedValue({
                integrationId: INTEGRATION,
                webhookVersion: 2,
            });
            jest.spyOn(service, 'getAxiosInstance').mockReturnValue(axios);

            await service.createWebhook(orgTeam);

            expect(axios.post).not.toHaveBeenCalled();
            expect(axios.put).toHaveBeenCalledWith(
                expect.stringContaining('/webhooks/5'),
                expect.objectContaining({
                    configuration: expect.objectContaining({
                        secret: expect.any(String),
                    }),
                }),
            );
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).toHaveBeenCalledWith(INTEGRATION);
        });
    });

    describe('Forgejo', () => {
        // After the root secret is set, in the outer beforeAll.
        let secret: string;
        beforeAll(() => {
            secret = secretOf(
                PlatformType.FORGEJO,
                '10',
                'https://git.example',
            );
        });
        const make = () => {
            const service = build(ForgejoService, {
                configService: { get: () => URL },
                integrationService: {
                    findOne: jest.fn().mockResolvedValue({
                        uuid: INTEGRATION,
                        authIntegration: {
                            authDetails: { host: 'https://git.example' },
                        },
                    }),
                },
            });
            jest.spyOn(
                service,
                'findOneByOrganizationAndTeamDataAndConfigKey',
            ).mockResolvedValue([{ id: '10', name: 'acme/api' }]);
            jest.spyOn(service, 'createForgejoClient').mockReturnValue({});
            return service;
        };

        it('sets the secret on a hook that already has every event', async () => {
            const service = make();
            repoListHooks.mockResolvedValue({
                data: [
                    {
                        id: 3,
                        config: { url: URL },
                        events: [
                            'push',
                            'pull_request',
                            'issue_comment',
                            'pull_request_review',
                            'pull_request_review_comment',
                        ],
                        active: true,
                    },
                ],
            });
            repoEditHook.mockResolvedValue({});
            repoCreateHook.mockResolvedValue({ data: { id: 4 } });
            repoDeleteHook.mockResolvedValue({});

            await service.createPullRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            // An edit may keep the old secret, so the hook is replaced.
            expect(repoEditHook).not.toHaveBeenCalled();
            expect(repoCreateHook).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({
                        config: expect.objectContaining({ secret }),
                    }),
                }),
            );
            expect(repoDeleteHook).toHaveBeenCalledWith(
                expect.objectContaining({
                    path: expect.objectContaining({ id: 3 }),
                }),
            );
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).toHaveBeenCalledWith(INTEGRATION);
        });

        it('leaves an existing hook as it was while the upgrade is off, and does not mark the integration', async () => {
            process.env.CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE = 'false';
            const service = make();
            repoListHooks.mockResolvedValue({
                data: [
                    {
                        id: 3,
                        config: { url: URL },
                        events: [
                            'push',
                            'pull_request',
                            'issue_comment',
                            'pull_request_review',
                            'pull_request_review_comment',
                        ],
                        active: true,
                    },
                ],
            });
            repoEditHook.mockResolvedValue({});
            repoCreateHook.mockResolvedValue({ data: { id: 4 } });
            repoDeleteHook.mockResolvedValue({});

            await service.createPullRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            expect(repoEditHook).not.toHaveBeenCalled();
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).not.toHaveBeenCalled();
        });

        it('puts the secret on an existing hook when the integration is already signed, with the upgrade off', async () => {
            process.env.CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE = 'false';
            const service = build(ForgejoService, {
                configService: { get: () => URL },
                integrationService: {
                    findOne: jest.fn().mockResolvedValue({
                        uuid: INTEGRATION,
                        authIntegration: {
                            authDetails: {
                                host: 'https://git.example',
                                webhookVersion: 2,
                            },
                        },
                    }),
                },
            });
            jest.spyOn(
                service,
                'findOneByOrganizationAndTeamDataAndConfigKey',
            ).mockResolvedValue([{ id: '10', name: 'acme/api' }]);
            jest.spyOn(service, 'createForgejoClient').mockReturnValue({});
            repoListHooks.mockResolvedValue({
                data: [
                    {
                        id: 3,
                        config: { url: URL },
                        events: [
                            'push',
                            'pull_request',
                            'issue_comment',
                            'pull_request_review',
                            'pull_request_review_comment',
                        ],
                        active: true,
                    },
                ],
            });
            repoEditHook.mockResolvedValue({});
            repoCreateHook.mockResolvedValue({ data: { id: 4 } });
            repoDeleteHook.mockResolvedValue({});

            await service.createPullRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            // An edit may keep the old secret, so the hook is replaced.
            expect(repoEditHook).not.toHaveBeenCalled();
            expect(repoCreateHook).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.objectContaining({
                        config: expect.objectContaining({ secret }),
                    }),
                }),
            );
            expect(repoDeleteHook).toHaveBeenCalledWith(
                expect.objectContaining({
                    path: expect.objectContaining({ id: 3 }),
                }),
            );
            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).toHaveBeenCalledWith(INTEGRATION);
        });

        it('counts the review variants a host lists as the review event, and leaves that hook alone', async () => {
            process.env.CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE = 'false';
            const service = make();
            repoListHooks.mockResolvedValue({
                data: [
                    {
                        id: 3,
                        config: { url: URL },
                        events: [
                            'push',
                            'pull_request',
                            'issue_comment',
                            'pull_request_review_approved',
                            'pull_request_review_rejected',
                            'pull_request_review_comment',
                        ],
                        active: true,
                    },
                ],
            });

            await service.createPullRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            expect(repoEditHook).not.toHaveBeenCalled();
            expect(repoCreateHook).not.toHaveBeenCalled();
            expect(repoDeleteHook).not.toHaveBeenCalled();
        });

        it('does not mark the integration when a repository fails', async () => {
            const service = make();
            repoListHooks.mockRejectedValue(new Error('403'));

            await service.createPullRequestWebhook({
                organizationAndTeamData: orgTeam,
            });

            expect(
                service.authIntegrationService.markWebhooksSigned,
            ).not.toHaveBeenCalled();
        });
    });
});
