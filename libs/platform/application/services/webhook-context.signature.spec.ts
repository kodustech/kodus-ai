import { createHmac } from 'crypto';

import { Test } from '@nestjs/testing';

import { AUTOMATION_SERVICE_TOKEN } from '@libs/automation/domain/automation/contracts/automation.service';
import { TEAM_AUTOMATION_SERVICE_TOKEN } from '@libs/automation/domain/teamAutomation/contracts/team-automation.service';
import {
    AZURE_TOKEN_NOT_ISSUED,
    azureWebhookToken,
    deriveWebhookSecret,
    readAzureWebhookSignature,
    readWebhookSignature,
} from '@libs/common/utils/webhooks/webhookSignature';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { INTEGRATION_CONFIG_SERVICE_TOKEN } from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';

import { WebhookContextService } from './webhook-context.service';
import { WebhookSecretUpgradeService } from './webhook-secret-upgrade.service';

/**
 * Anyone who knows a repository id could POST a "pull request opened" for it
 * and have Kody review it on the owner's account. A delivery now has to prove
 * it came from the repository's webhook once the integration is known to
 * sign (version 2); integrations created before signing keep working.
 */
describe('WebhookContextService — webhook signatures', () => {
    const ROOT = 'root-webhook-token';
    const previousRoot = process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN;
    const body = Buffer.from('{"action":"opened"}');

    let service: WebhookContextService;
    let configs: any[];
    let upgrade: { request: jest.Mock; markSigned: jest.Mock };

    const integration = (
        id: string,
        org: string,
        authDetails: Record<string, unknown>,
    ) => ({
        team: { uuid: `team-${org}`, organization: { uuid: org } },
        integration: { uuid: id, authIntegration: { authDetails } },
    });

    // Signed with the secret of repo-1 on the given server (github.com when
    // absent), as the hook Kodus installed there signs.
    const signedOn = (host?: string, bytes = body) =>
        readWebhookSignature(
            PlatformType.GITHUB,
            {
                'x-hub-signature-256': `sha256=${createHmac(
                    'sha256',
                    deriveWebhookSecret({
                        platformType: PlatformType.GITHUB,
                        host,
                        repositoryId: 'repo-1',
                    }),
                )
                    .update(bytes)
                    .digest('hex')}`,
            },
            bytes,
        );

    const contextFor = (signature: unknown) =>
        service.getContext(PlatformType.GITHUB, 'repo-1', {
            signature: signature as any,
        });

    beforeAll(() => {
        process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN = ROOT;
    });
    afterAll(() => {
        process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN = previousRoot;
    });

    beforeEach(async () => {
        process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED = 'true';
        configs = [];
        upgrade = {
            request: jest.fn(),
            markSigned: jest.fn().mockResolvedValue(undefined),
        };

        const module = await Test.createTestingModule({
            providers: [
                WebhookContextService,
                {
                    provide: INTEGRATION_CONFIG_SERVICE_TOKEN,
                    useValue: {
                        findIntegrationConfigWithTeams: jest.fn(
                            async () => configs,
                        ),
                    },
                },
                {
                    provide: TEAM_AUTOMATION_SERVICE_TOKEN,
                    useValue: {
                        find: jest
                            .fn()
                            .mockResolvedValue([{ uuid: 'team-automation' }]),
                    },
                },
                {
                    provide: AUTOMATION_SERVICE_TOKEN,
                    useValue: {
                        find: jest.fn().mockResolvedValue([{ uuid: 'auto' }]),
                    },
                },
                { provide: WebhookSecretUpgradeService, useValue: upgrade },
            ],
        }).compile();

        service = module.get(WebhookContextService);
    });

    afterEach(() => {
        delete process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED;
    });

    describe('an integration on version 2', () => {
        beforeEach(() => {
            configs = [
                integration('int-a', 'org-a', {
                    authMode: 'token',
                    webhookVersion: 2,
                }),
            ];
        });

        it('refuses an unsigned delivery', async () => {
            expect(await contextFor(null)).toBeNull();
        });

        it('refuses a delivery signed for the same repository id on another server', async () => {
            expect(
                await contextFor(signedOn('https://ghe.other.example')),
            ).toBeNull();
        });

        it("accepts a delivery signed with the repository's secret", async () => {
            const context = await contextFor(signedOn());
            expect(context?.organizationAndTeamData.organizationId).toBe(
                'org-a',
            );
        });

        describe('resolved for a push, with no review automation asked', () => {
            const pushContextFor = (signature: unknown) =>
                service.getRuntimePushContext(PlatformType.GITHUB, 'repo-1', {
                    signature: signature as any,
                });

            it('refuses an unsigned delivery', async () => {
                expect(await pushContextFor(null)).toBeNull();
            });

            it('refuses a delivery signed for another server', async () => {
                expect(
                    await pushContextFor(signedOn('https://ghe.other.example')),
                ).toBeNull();
            });

            it("accepts a delivery signed with the repository's secret", async () => {
                expect(await pushContextFor(signedOn())).toEqual({
                    organizationAndTeamData: {
                        organizationId: 'org-a',
                        teamId: 'team-org-a',
                        integrationId: 'int-a',
                    },
                });
            });
        });

        it('while not enforced, still processes an unsigned delivery', async () => {
            process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED = 'false';

            const context = await contextFor(null);
            expect(context?.organizationAndTeamData.organizationId).toBe(
                'org-a',
            );
        });
    });

    describe('an integration on version 1', () => {
        beforeEach(() => {
            configs = [integration('int-a', 'org-a', { authMode: 'token' })];
        });

        it('keeps accepting unsigned deliveries', async () => {
            const context = await contextFor(null);
            expect(context?.organizationAndTeamData.organizationId).toBe(
                'org-a',
            );
        });

        it('asks for its webhooks to get the secret', async () => {
            await contextFor(null);

            expect(upgrade.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    platformType: PlatformType.GITHUB,
                    integrationId: 'int-a',
                    organizationAndTeamData: {
                        organizationId: 'org-a',
                        teamId: 'team-org-a',
                        integrationId: 'int-a',
                    },
                }),
            );
        });

        it('does not ask again once its deliveries arrive signed', async () => {
            await contextFor(signedOn());

            expect(upgrade.request).not.toHaveBeenCalled();
        });
    });

    it('a GitHub App integration moves to version 2 on its first delivery signed by the App', async () => {
        configs = [integration('int-app', 'org-a', { authMode: 'oauth' })];

        await contextFor({ kind: 'github-app' });

        expect(upgrade.markSigned).toHaveBeenCalledWith('int-app');
        expect(upgrade.request).not.toHaveBeenCalled();
    });

    it('a repository connected in two organizations: an unsigned delivery never resolves to the signed one', async () => {
        configs = [
            integration('int-signed', 'org-signed', {
                authMode: 'token',
                webhookVersion: 2,
            }),
            integration('int-legacy', 'org-legacy', { authMode: 'token' }),
        ];

        const context = await contextFor(null);

        expect(context?.organizationAndTeamData.organizationId).toBe(
            'org-legacy',
        );
    });

    it('a repository connected in two organizations shares one webhook, so a delivery it signed is accepted for both', async () => {
        // Whichever organization installed the secret last, the other one
        // must keep receiving its reviews.
        configs = [
            integration('int-a', 'org-a', {
                authMode: 'token',
                webhookVersion: 2,
            }),
            integration('int-b', 'org-b', {
                authMode: 'token',
                webhookVersion: 2,
            }),
        ];

        const context = await contextFor(signedOn());

        expect(context?.organizationAndTeamData.organizationId).toBe('org-a');
        expect(
            await service.acceptsDelivery(PlatformType.GITHUB, 'repo-1', {
                signature: signedOn(),
            }),
        ).toBe(true);
    });

    it('the same repository id on two servers: a delivery resolves only to the server that signed it', async () => {
        configs = [
            integration('int-cloud', 'org-cloud', {
                authMode: 'token',
                webhookVersion: 2,
            }),
            integration('int-ghe', 'org-ghe', {
                authMode: 'token',
                host: 'https://ghe.example.com',
                webhookVersion: 2,
            }),
        ];

        const context = await contextFor(signedOn('https://ghe.example.com'));

        expect(context?.organizationAndTeamData.organizationId).toBe('org-ghe');
    });

    describe('moving towards version 2', () => {
        it('never asks a version-2 integration to reinstall its webhooks, in the shadow run either', async () => {
            // While not enforced the refused delivery goes on, and must not
            // turn into setup calls on every repository.
            process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED = 'false';
            configs = [
                integration('int-a', 'org-a', {
                    authMode: 'token',
                    webhookVersion: 2,
                }),
            ];

            const context = await contextFor(null);

            expect(context?.organizationAndTeamData.organizationId).toBe(
                'org-a',
            );
            expect(upgrade.request).not.toHaveBeenCalled();
            expect(upgrade.markSigned).not.toHaveBeenCalled();
        });

        it('never marks a GitHub App integration from a delivery its repository secret signed', async () => {
            // Only the App's own signature proves the App sends signed.
            configs = [integration('int-app', 'org-a', { authMode: 'oauth' })];

            await contextFor(signedOn());

            expect(upgrade.markSigned).not.toHaveBeenCalled();
        });

        it('asks nothing for a config without an integration id', async () => {
            configs = [
                {
                    team: { uuid: 'team-a', organization: { uuid: 'org-a' } },
                    integration: { authIntegration: { authDetails: {} } },
                },
            ];

            await contextFor(null);

            expect(upgrade.request).not.toHaveBeenCalled();
        });

        it('never asks a version-2 integration to reinstall its webhooks', async () => {
            // Reinstalling costs API calls on every repository; once signed,
            // a refused delivery is an unverified one, not a stale hook.
            configs = [
                integration('int-a', 'org-a', {
                    authMode: 'token',
                    webhookVersion: 2,
                }),
            ];

            await contextFor(null);

            expect(upgrade.request).not.toHaveBeenCalled();
            expect(upgrade.markSigned).not.toHaveBeenCalled();
        });

        it.each([
            ['unsigned', null],
            [
                'signed with something else',
                { kind: 'hmac', digest: 'ab', rawBody: '' },
            ],
        ])(
            'never marks a GitHub App integration as signed from a delivery %s',
            async (_label, signature) => {
                configs = [
                    integration('int-app', 'org-a', { authMode: 'oauth' }),
                ];

                await contextFor(signature);

                expect(upgrade.markSigned).not.toHaveBeenCalled();
            },
        );

        it('never marks a personal-token integration from a delivery the App signed', async () => {
            // Its own hooks may still be unsigned: only its webhook setup
            // can say they all have the secret.
            configs = [integration('int-a', 'org-a', { authMode: 'token' })];

            await contextFor({ kind: 'github-app' });

            expect(upgrade.markSigned).not.toHaveBeenCalled();
        });

        it('processes the delivery when marking the integration fails', async () => {
            configs = [integration('int-app', 'org-a', { authMode: 'oauth' })];
            upgrade.markSigned.mockRejectedValue(new Error('db down'));
            const warn = jest.spyOn((service as any).logger, 'warn');

            const context = await contextFor({ kind: 'github-app' });
            await new Promise((resolve) => setImmediate(resolve));

            expect(context?.organizationAndTeamData.organizationId).toBe(
                'org-a',
            );
            expect(warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'Could not mark the integration as signed',
                    metadata: { integrationId: 'int-app' },
                }),
            );
        });
    });

    describe('what the shadow run logs', () => {
        it('warns, with where it came from, about a version-2 delivery it would refuse', async () => {
            process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED = 'false';
            configs = [
                integration('int-a', 'org-a', {
                    authMode: 'token',
                    webhookVersion: 2,
                }),
            ];
            const warn = jest.spyOn((service as any).logger, 'warn');

            await contextFor(null);

            expect(warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message:
                        'Webhook delivery would be refused: signature does not verify',
                    metadata: {
                        platformType: PlatformType.GITHUB,
                        repositoryId: 'repo-1',
                        integrationId: 'int-a',
                        organizationId: 'org-a',
                        webhookVersion: 2,
                        signatureStatus: 'missing',
                    },
                }),
            );
        });

        it('says when it refused one', async () => {
            configs = [
                integration('int-a', 'org-a', {
                    authMode: 'token',
                    webhookVersion: 2,
                }),
            ];
            const warn = jest.spyOn((service as any).logger, 'warn');

            await contextFor(null);

            expect(warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message:
                        'Webhook delivery refused: signature does not verify',
                }),
            );
        });

        it('only notes, without warning, a version-1 delivery without a signature', async () => {
            configs = [integration('int-a', 'org-a', { authMode: 'token' })];
            const warn = jest.spyOn((service as any).logger, 'warn');
            const log = jest.spyOn((service as any).logger, 'log');

            await contextFor(null);

            expect(warn).not.toHaveBeenCalled();
            expect(log).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'Webhook delivery without a verified signature',
                    metadata: expect.objectContaining({
                        webhookVersion: 1,
                        signatureStatus: 'missing',
                    }),
                }),
            );
        });

        it('logs nothing about a delivery that verifies', async () => {
            configs = [
                integration('int-a', 'org-a', {
                    authMode: 'token',
                    webhookVersion: 2,
                }),
            ];
            const warn = jest.spyOn((service as any).logger, 'warn');
            const log = jest.spyOn((service as any).logger, 'log');

            await contextFor(signedOn());

            const about = (spy: jest.SpyInstance) =>
                spy.mock.calls.filter(([entry]) =>
                    String(entry?.message).startsWith('Webhook delivery'),
                );
            expect(about(warn)).toEqual([]);
            expect(about(log)).toEqual([]);
        });
    });

    describe('acceptsDelivery (paths that find the integration themselves)', () => {
        it('is false when any integration of the repository refuses the delivery', async () => {
            configs = [
                integration('int-a', 'org-a', {
                    authMode: 'token',
                    webhookVersion: 2,
                }),
            ];

            expect(
                await service.acceptsDelivery(PlatformType.GITHUB, 'repo-1', {
                    signature: null,
                }),
            ).toBe(false);
            expect(
                await service.acceptsDelivery(PlatformType.GITHUB, 'repo-1', {
                    signature: signedOn(),
                }),
            ).toBe(true);
        });

        it('without a named integration, one that refuses is enough to refuse', async () => {
            configs = [
                integration('int-legacy', 'org-legacy', { authMode: 'token' }),
                integration('int-signed', 'org-signed', {
                    authMode: 'token',
                    webhookVersion: 2,
                }),
            ];

            expect(
                await service.acceptsDelivery(PlatformType.GITHUB, 'repo-1', {
                    signature: null,
                }),
            ).toBe(false);
            expect(
                await service.acceptsDelivery(PlatformType.GITHUB, 'repo-1', {
                    signature: null,
                    integrationId: 'int-unknown',
                }),
            ).toBe(false);
        });

        it('refuses when no integration holds the repository', async () => {
            configs = [];

            for (const signature of [null, signedOn()]) {
                expect(
                    await service.acceptsDelivery(
                        PlatformType.GITHUB,
                        'repo-1',
                        { signature, integrationId: 'int-a' },
                    ),
                ).toBe(false);
                expect(
                    await service.acceptsDelivery(
                        PlatformType.GITHUB,
                        'repo-1',
                        { signature },
                    ),
                ).toBe(false);
            }
        });

        it('while not enforced, a repository no integration holds is let through', async () => {
            process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED = 'false';
            configs = [];

            expect(
                await service.acceptsDelivery(PlatformType.GITHUB, 'repo-1', {
                    signature: null,
                }),
            ).toBe(true);
        });

        it('while not enforced, accepts what it would refuse', async () => {
            process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED = 'false';
            configs = [
                integration('int-a', 'org-a', {
                    authMode: 'token',
                    webhookVersion: 2,
                }),
            ];

            expect(
                await service.acceptsDelivery(PlatformType.GITHUB, 'repo-1', {
                    signature: null,
                }),
            ).toBe(true);
        });

        it('judges the integration that will act when it is named', async () => {
            configs = [
                integration('int-cloud', 'org-cloud', {
                    authMode: 'token',
                    webhookVersion: 2,
                }),
                integration('int-ghe', 'org-ghe', {
                    authMode: 'token',
                    host: 'https://ghe.example.com',
                    webhookVersion: 2,
                }),
            ];
            const fromGhe = signedOn('https://ghe.example.com');

            expect(
                await service.acceptsDelivery(PlatformType.GITHUB, 'repo-1', {
                    signature: fromGhe,
                    integrationId: 'int-ghe',
                }),
            ).toBe(true);
            expect(
                await service.acceptsDelivery(PlatformType.GITHUB, 'repo-1', {
                    signature: fromGhe,
                    integrationId: 'int-cloud',
                }),
            ).toBe(false);
        });

        it('is true for version-1 integrations', async () => {
            configs = [integration('int-a', 'org-a', { authMode: 'token' })];

            expect(
                await service.acceptsDelivery(PlatformType.GITHUB, 'repo-1', {
                    signature: null,
                }),
            ).toBe(true);
        });
    });

    describe('Azure DevOps (the token travels in the subscription URL)', () => {
        // What the receiver hands on: nothing for the token used before, the
        // repository's secret for one issued here. It never forwards a value
        // with the prefix that was not issued here.
        const handedOn = (token: string) => {
            const read = readAzureWebhookSignature(token);
            if (read === AZURE_TOKEN_NOT_ISSUED) {
                throw new Error('the receiver refuses this token');
            }
            return read;
        };
        const azureContext = (token: string, repositoryId = 'repo-1') =>
            service.getContext(PlatformType.AZURE_REPOS, repositoryId, {
                signature: handedOn(token),
            });
        const tokenOf = (repositoryId: string, organizationName = 'acme') =>
            azureWebhookToken({ organizationName, repositoryId });

        beforeEach(() => {
            configs = [
                integration('int-a', 'org-a', {
                    orgName: 'acme',
                    webhookVersion: 2,
                }),
            ];
        });

        it("accepts the repository's own token", async () => {
            const result = await azureContext(tokenOf('repo-1'));

            expect(result?.organizationAndTeamData.organizationId).toBe(
                'org-a',
            );
        });

        it('refuses the legacy shared token', async () => {
            // What the receiver hands on for a valid token of the old kind.
            expect(await azureContext('iv:shared-token')).toBeNull();
        });

        it("refuses another repository's token", async () => {
            expect(await azureContext(tokenOf('repo-2'))).toBeNull();
        });

        it("refuses the same repository id's token from another Azure organization", async () => {
            expect(await azureContext(tokenOf('repo-1', 'other'))).toBeNull();
        });
    });
});
