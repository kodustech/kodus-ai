import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

import { WebhookSecretUpgradeService } from './webhook-secret-upgrade.service';

/**
 * The upgrade rewrites a customer's webhooks from inside the worker, on a
 * delivery, so it must only touch webhooks Kodus created, at most once per
 * hour per integration, and never fail the delivery that triggered it.
 */
describe('WebhookSecretUpgradeService', () => {
    const orgTeam = { organizationId: 'org-1', teamId: 'team-1' };
    const SWITCH = 'CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE';
    const previousSwitch = process.env[SWITCH];

    beforeEach(() => {
        process.env[SWITCH] = 'true';
    });

    afterAll(() => {
        if (previousSwitch === undefined) {
            delete process.env[SWITCH];
        } else {
            process.env[SWITCH] = previousSwitch;
        }
    });

    const setup = () => {
        const cache = new Map<string, unknown>();
        const claimed = new Set<string>();
        const deps = {
            githubService: { createPullRequestWebhook: jest.fn() },
            gitlabService: { createMergeRequestWebhook: jest.fn() },
            bitbucketService: { createWebhook: jest.fn() },
            forgejoService: { createPullRequestWebhook: jest.fn() },
            azureReposService: { createWebhook: jest.fn() },
            authIntegrationService: {
                markWebhooksSigned: jest.fn().mockResolvedValue(undefined),
                // The fleet-wide claim: granted once per integration.
                claimWebhookUpgrade: jest.fn(
                    async (integrationId: string) =>
                        !claimed.has(integrationId) &&
                        !!claimed.add(integrationId),
                ),
            },
            cacheService: {
                getFromCache: jest.fn(async (key: string) => cache.get(key)),
                addToCache: jest.fn(async (key: string, value: unknown) => {
                    cache.set(key, value);
                }),
            },
        };
        const service = new WebhookSecretUpgradeService(
            deps.githubService as any,
            deps.gitlabService as any,
            deps.bitbucketService as any,
            deps.forgejoService as any,
            deps.azureReposService as any,
            deps.authIntegrationService as any,
            deps.cacheService as any,
        );
        const warn = jest.spyOn((service as any).logger, 'warn');
        jest.spyOn((service as any).logger, 'log').mockImplementation();
        return { service, deps, cache, claimed, warn };
    };

    // `request` does not wait for the upgrade; let it run.
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    const request = (
        service: WebhookSecretUpgradeService,
        platformType: PlatformType,
        authMode?: string,
        integrationId = 'int-1',
    ) =>
        service.request({
            platformType,
            organizationAndTeamData: orgTeam,
            integrationId,
            authDetails: authMode ? { authMode } : undefined,
        });

    it.each([
        [
            PlatformType.GITHUB,
            AuthMode.TOKEN,
            'githubService',
            'createPullRequestWebhook',
            { organizationAndTeamData: orgTeam },
        ],
        [
            PlatformType.GITLAB,
            AuthMode.OAUTH,
            'gitlabService',
            'createMergeRequestWebhook',
            { organizationAndTeamData: orgTeam },
        ],
        [
            PlatformType.BITBUCKET,
            AuthMode.TOKEN,
            'bitbucketService',
            'createWebhook',
            orgTeam,
        ],
        [
            PlatformType.FORGEJO,
            AuthMode.TOKEN,
            'forgejoService',
            'createPullRequestWebhook',
            { organizationAndTeamData: orgTeam },
        ],
        [
            PlatformType.AZURE_REPOS,
            AuthMode.TOKEN,
            'azureReposService',
            'createWebhook',
            orgTeam,
        ],
    ])(
        '%s: reinstalls the webhooks through the provider setup',
        async (platformType, authMode, dep, method, args) => {
            const { service, deps } = setup();

            request(service, platformType, authMode);
            await settle();

            expect(deps[dep][method]).toHaveBeenCalledTimes(1);
            expect(deps[dep][method]).toHaveBeenCalledWith(args);
            // No other provider's webhooks are touched.
            const providers = [
                'githubService',
                'gitlabService',
                'bitbucketService',
                'forgejoService',
                'azureReposService',
            ].filter((name) => name !== dep);
            for (const name of providers) {
                for (const fn of Object.values(deps[name])) {
                    expect(fn).not.toHaveBeenCalled();
                }
            }
            expect(
                deps.authIntegrationService.markWebhooksSigned,
            ).not.toHaveBeenCalled();
        },
    );

    it.each([
        [
            'a GitHub App (deliveries come from the App)',
            PlatformType.GITHUB,
            AuthMode.OAUTH,
        ],
        ['GitHub without auth details', PlatformType.GITHUB, undefined],
    ])(
        'never touches the webhooks of %s',
        async (_label, platformType, authMode) => {
            const { service, deps } = setup();

            request(service, platformType, authMode);
            await settle();

            expect(
                deps.githubService.createPullRequestWebhook,
            ).not.toHaveBeenCalled();
            expect(
                deps.gitlabService.createMergeRequestWebhook,
            ).not.toHaveBeenCalled();
            expect(deps.bitbucketService.createWebhook).not.toHaveBeenCalled();
            expect(
                deps.forgejoService.createPullRequestWebhook,
            ).not.toHaveBeenCalled();
            expect(deps.azureReposService.createWebhook).not.toHaveBeenCalled();
            // Nothing to throttle either.
            expect(deps.cacheService.addToCache).not.toHaveBeenCalled();
            expect(
                deps.authIntegrationService.claimWebhookUpgrade,
            ).not.toHaveBeenCalled();
        },
    );

    it.each(['false', ' FALSE '])(
        'touches no webhook and claims nothing while the switch is %p',
        async (value) => {
            process.env[SWITCH] = value;
            const { service, deps } = setup();

            request(service, PlatformType.GITLAB, AuthMode.OAUTH);
            request(service, PlatformType.GITHUB, AuthMode.TOKEN, 'int-2');
            request(service, PlatformType.BITBUCKET, AuthMode.TOKEN, 'int-3');
            await settle();

            expect(deps.gitlabService.createMergeRequestWebhook).not.toHaveBeenCalled();
            expect(deps.githubService.createPullRequestWebhook).not.toHaveBeenCalled();
            expect(deps.bitbucketService.createWebhook).not.toHaveBeenCalled();
            expect(deps.authIntegrationService.claimWebhookUpgrade).not.toHaveBeenCalled();
            expect(deps.cacheService.addToCache).not.toHaveBeenCalled();
        },
    );

    it.each([undefined, '', 'no'])(
        'upgrades when the switch is %p: it is on unless it says false',
        async (value) => {
            if (value === undefined) {
                delete process.env[SWITCH];
            } else {
                process.env[SWITCH] = value;
            }
            const { service, deps } = setup();

            request(service, PlatformType.GITLAB, AuthMode.OAUTH);
            await settle();

            expect(deps.authIntegrationService.claimWebhookUpgrade).toHaveBeenCalledTimes(1);
            expect(deps.gitlabService.createMergeRequestWebhook).toHaveBeenCalledTimes(1);
        },
    );

    it('reads the switch on every delivery, so turning it on needs no restart', async () => {
        process.env[SWITCH] = 'false';
        const { service, deps } = setup();

        request(service, PlatformType.GITLAB, AuthMode.OAUTH);
        await settle();
        expect(deps.gitlabService.createMergeRequestWebhook).not.toHaveBeenCalled();

        process.env[SWITCH] = ' TRUE ';
        request(service, PlatformType.GITLAB, AuthMode.OAUTH);
        await settle();
        expect(deps.gitlabService.createMergeRequestWebhook).toHaveBeenCalledTimes(1);
    });

    it('runs at most once an hour per integration, even when it failed', async () => {
        const { service, deps } = setup();
        deps.gitlabService.createMergeRequestWebhook.mockRejectedValue(
            new Error('403'),
        );

        request(service, PlatformType.GITLAB, AuthMode.OAUTH);
        await settle();
        request(service, PlatformType.GITLAB, AuthMode.OAUTH);
        await settle();

        expect(
            deps.gitlabService.createMergeRequestWebhook,
        ).toHaveBeenCalledTimes(1);
        expect(deps.cacheService.addToCache).toHaveBeenCalledWith(
            'webhook-secret-upgrade:int-1',
            true,
            60 * 60 * 1000,
        );
        expect(
            deps.authIntegrationService.claimWebhookUpgrade,
        ).toHaveBeenCalledWith('int-1', 24 * 60 * 60 * 1000);

        // Another integration is not held back by the first one.
        request(service, PlatformType.GITLAB, AuthMode.OAUTH, 'int-2');
        await settle();
        expect(
            deps.gitlabService.createMergeRequestWebhook,
        ).toHaveBeenCalledTimes(2);
    });

    it('leaves the setup to the worker that claimed it, or ran it before a restart', async () => {
        const { service, deps, cache, claimed } = setup();
        claimed.add('int-1');

        request(service, PlatformType.BITBUCKET, AuthMode.TOKEN);
        await settle();

        expect(deps.bitbucketService.createWebhook).not.toHaveBeenCalled();
        // And this worker stops asking the database for a while.
        expect(cache.get('webhook-secret-upgrade:int-1')).toBe(true);
        request(service, PlatformType.BITBUCKET, AuthMode.TOKEN);
        await settle();
        expect(
            deps.authIntegrationService.claimWebhookUpgrade,
        ).toHaveBeenCalledTimes(1);
    });

    it('never fails the delivery when the claim itself fails', async () => {
        const { service, deps, warn } = setup();
        deps.authIntegrationService.claimWebhookUpgrade.mockRejectedValue(
            new Error('db down'),
        );

        request(service, PlatformType.GITLAB, AuthMode.OAUTH);
        await settle();

        expect(
            deps.gitlabService.createMergeRequestWebhook,
        ).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Could not install the webhook secret',
            }),
        );
    });

    it('never fails the delivery that asked for it: a failure is logged', async () => {
        const { service, deps, warn } = setup();
        deps.forgejoService.createPullRequestWebhook.mockRejectedValue(
            new Error('token expired'),
        );

        expect(() =>
            request(service, PlatformType.FORGEJO, AuthMode.TOKEN),
        ).not.toThrow();
        await settle();

        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Could not install the webhook secret',
                metadata: {
                    platformType: PlatformType.FORGEJO,
                    integrationId: 'int-1',
                    organizationAndTeamData: orgTeam,
                },
            }),
        );
    });

    it('marks a GitHub App integration through the integration service', async () => {
        const { service, deps } = setup();

        await service.markSigned('int-app');

        expect(
            deps.authIntegrationService.markWebhooksSigned,
        ).toHaveBeenCalledWith('int-app');
    });
});
