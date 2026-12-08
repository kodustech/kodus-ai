import { PlatformType } from '@libs/core/domain/enums';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

import {
    CODE_HOST_CREDENTIAL_ALERT_COOLDOWN_SECONDS,
    CodeHostCredentialAlertService,
} from './code-host-credential-alert.service';

const organizationAndTeamData = { organizationId: 'org-1', teamId: 'team-1' };

const makeService = (opts: {
    integrationId?: string;
    authMode?: AuthMode;
    /** The connection's auth record cannot be read. */
    authDetails?: 'missing' | 'throws';
    resolveFails?: boolean;
    allowed?: boolean;
    emitFails?: boolean;
}) => {
    const integrationService = {
        resolveCodeManagementConnection: opts.resolveFails
            ? jest.fn().mockRejectedValue(new Error('db down'))
            : jest.fn().mockResolvedValue({
                  integration: opts.integrationId
                      ? { uuid: opts.integrationId }
                      : undefined,
                  platform: null,
                  ambiguous: false,
              }),
        getPlatformAuthDetails:
            opts.authDetails === 'throws'
                ? jest.fn().mockRejectedValue(new Error('db down'))
                : jest
                      .fn()
                      .mockResolvedValue(
                          opts.authDetails === 'missing'
                              ? undefined
                              : opts.authMode
                                ? { authMode: opts.authMode }
                                : {},
                      ),
    };
    const notificationService = {
        emit: opts.emitFails
            ? jest.fn().mockRejectedValue(new Error('smtp down'))
            : jest.fn().mockResolvedValue(undefined),
    };
    const rateLimiter = {
        shouldEmit: jest.fn().mockResolvedValue(opts.allowed ?? true),
        release: jest.fn().mockResolvedValue(undefined),
    };
    const service = new CodeHostCredentialAlertService(
        integrationService as any,
        notificationService as any,
        rateLimiter as any,
    );
    const logger = (service as any).logger;
    return {
        service,
        integrationService,
        notificationService,
        rateLimiter,
        logger,
    };
};

const report = (
    service: CodeHostCredentialAlertService,
    overrides: Partial<
        Parameters<CodeHostCredentialAlertService['report']>[0]
    > = {},
) =>
    service.report({
        organizationAndTeamData,
        platformType: PlatformType.BITBUCKET,
        status: 401,
        repository: { id: 'repo-1', name: 'api', fullName: 'acme/api' },
        prNumber: 7,
        prUrl: 'https://bitbucket.org/acme/api/pull-requests/7',
        stage: 'ValidateNewCommitsStage',
        ...overrides,
    });

describe('CodeHostCredentialAlertService', () => {
    it('tells the owners once, naming the host, the status, the repository and the connection', async () => {
        const {
            service,
            notificationService,
            rateLimiter,
            integrationService,
        } = makeService({ integrationId: 'int-1' });

        await report(service);

        expect(
            integrationService.resolveCodeManagementConnection,
        ).toHaveBeenCalledWith(organizationAndTeamData, {
            platform: PlatformType.BITBUCKET,
            repository: { id: 'repo-1', name: 'api', fullName: 'acme/api' },
        });
        expect(rateLimiter.shouldEmit).toHaveBeenCalledWith(
            'notif-rate:code_host_credential_rejected:org-1:int-1:BITBUCKET',
            CODE_HOST_CREDENTIAL_ALERT_COOLDOWN_SECONDS,
        );
        expect(CODE_HOST_CREDENTIAL_ALERT_COOLDOWN_SECONDS).toBe(24 * 60 * 60);
        expect(notificationService.emit).toHaveBeenCalledWith({
            event: NotificationEvent.CODE_HOST_CREDENTIAL_REJECTED,
            organizationId: 'org-1',
            payload: {
                platform: 'Bitbucket',
                httpStatus: 401,
                repoName: 'acme/api',
                prUrl: 'https://bitbucket.org/acme/api/pull-requests/7',
                integrationId: 'int-1',
            },
        });
    });

    it('stays quiet inside the cooldown', async () => {
        const { service, notificationService } = makeService({
            integrationId: 'int-1',
            allowed: false,
        });

        await report(service);

        expect(notificationService.emit).not.toHaveBeenCalled();
    });

    it("does not tell the customer when GitHub refuses the GitHub App's own credential", async () => {
        const { service, notificationService, rateLimiter, logger } =
            makeService({ integrationId: 'int-1', authMode: AuthMode.OAUTH });

        await report(service, { platformType: PlatformType.GITHUB });

        expect(notificationService.emit).not.toHaveBeenCalled();
        expect(rateLimiter.shouldEmit).not.toHaveBeenCalled();
        expect(logger.error).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    reason: 'code_host_credential_rejected',
                    credentialOwner: 'kodus',
                    notified: false,
                }),
            }),
        );
    });

    it('treats a GitHub connection with no recorded auth mode as the GitHub App', async () => {
        const { service, notificationService } = makeService({
            integrationId: 'int-1',
        });

        await report(service, { platformType: PlatformType.GITHUB });

        expect(notificationService.emit).not.toHaveBeenCalled();
    });

    it.each(['missing', 'throws'] as const)(
        'tells the owners when it cannot tell whose GitHub credential was refused (auth record %s)',
        async (authDetails) => {
            const { service, notificationService, logger } = makeService({
                integrationId: 'int-1',
                authDetails,
            });

            await report(service, { platformType: PlatformType.GITHUB });

            expect(notificationService.emit).toHaveBeenCalledTimes(1);
            expect(logger.warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'Code host rejected the credential',
                    metadata: expect.objectContaining({
                        credentialOwner: 'unknown',
                        notified: true,
                    }),
                }),
            );
        },
    );

    it('tells the customer when GitHub refuses their personal access token', async () => {
        const { service, notificationService } = makeService({
            integrationId: 'int-1',
            authMode: AuthMode.TOKEN,
        });

        await report(service, { platformType: PlatformType.GITHUB });

        expect(notificationService.emit).toHaveBeenCalledWith(
            expect.objectContaining({
                payload: expect.objectContaining({
                    platform: 'GitHub',
                    httpStatus: 401,
                }),
            }),
        );
    });

    it('tells the customer when GitHub refuses the GitHub App access (403: suspended)', async () => {
        const { service, notificationService } = makeService({
            integrationId: 'int-1',
            authMode: AuthMode.OAUTH,
        });

        await report(service, {
            platformType: PlatformType.GITHUB,
            status: 403,
        });

        expect(notificationService.emit).toHaveBeenCalled();
    });

    it('tells the customer when GitLab refuses an OAuth connection: the grant is theirs', async () => {
        const { service, notificationService, integrationService } =
            makeService({ integrationId: 'int-1', authMode: AuthMode.OAUTH });

        await report(service, { platformType: PlatformType.GITLAB });

        expect(
            integrationService.getPlatformAuthDetails,
        ).not.toHaveBeenCalled();
        expect(notificationService.emit).toHaveBeenCalled();
    });

    it('falls back to the team when the connection cannot be resolved', async () => {
        const { service, notificationService, rateLimiter } = makeService({
            resolveFails: true,
        });

        await report(service);

        expect(rateLimiter.shouldEmit).toHaveBeenCalledWith(
            'notif-rate:code_host_credential_rejected:org-1:team-1:BITBUCKET',
            CODE_HOST_CREDENTIAL_ALERT_COOLDOWN_SECONDS,
        );
        expect(notificationService.emit).toHaveBeenCalled();
    });

    it('never throws into the review, and frees the cooldown when the notice could not be written', async () => {
        const { service, logger, rateLimiter } = makeService({
            integrationId: 'int-1',
            emitFails: true,
        });

        await expect(report(service)).resolves.toBeUndefined();
        expect(rateLimiter.release).toHaveBeenCalledWith(
            'notif-rate:code_host_credential_rejected:org-1:int-1:BITBUCKET',
        );
        expect(logger.error).toHaveBeenCalledWith(
            expect.objectContaining({
                message:
                    'Could not tell the owners that the code host rejected the credential',
            }),
        );
    });

    it('logs every refusal with the tenant, the connection and whether the owners were told', async () => {
        const { service, logger } = makeService({ integrationId: 'int-1' });

        await report(service);

        expect(logger.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Code host rejected the credential',
                metadata: expect.objectContaining({
                    organizationAndTeamData,
                    integrationId: 'int-1',
                    platform: PlatformType.BITBUCKET,
                    status: 401,
                    repositoryId: 'repo-1',
                    prNumber: 7,
                    stage: 'ValidateNewCommitsStage',
                    notified: true,
                    credentialOwner: 'customer',
                    reason: 'code_host_credential_rejected',
                }),
            }),
        );
    });

    it('does nothing without an organization', async () => {
        const { service, notificationService } = makeService({});

        await report(service, {
            organizationAndTeamData: { organizationId: '', teamId: 'team-1' },
        });

        expect(notificationService.emit).not.toHaveBeenCalled();
    });
});
