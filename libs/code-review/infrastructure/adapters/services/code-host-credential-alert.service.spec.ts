import { PlatformType } from '@libs/core/domain/enums';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

import {
    CODE_HOST_CREDENTIAL_ALERT_WINDOW_MS,
    CodeHostCredentialAlertService,
} from './code-host-credential-alert.service';

const organizationAndTeamData = { organizationId: 'org-1', teamId: 'team-1' };

const makeService = (opts: {
    integrationId?: string;
    authMode?: AuthMode;
    /** A Bitbucket Data Center connection stores its server. */
    host?: string;
    /** The connection's auth record cannot be read. */
    authDetails?: 'missing' | 'throws';
    resolveFails?: boolean;
    /** Another process already took the window. */
    held?: boolean;
    /** The lock table cannot be reached. */
    claimFails?: boolean;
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
                : jest.fn().mockResolvedValue(
                      opts.authDetails === 'missing'
                          ? undefined
                          : {
                                ...(opts.authMode
                                    ? { authMode: opts.authMode }
                                    : {}),
                                ...(opts.host ? { host: opts.host } : {}),
                            },
                  ),
    };
    const notificationService = {
        emit: opts.emitFails
            ? jest.fn().mockRejectedValue(new Error('smtp down'))
            : jest.fn().mockResolvedValue(undefined),
    };
    // The lock table, shared by every process: a key taken stays taken
    // until its window ends or it is released.
    const taken = new Set<string>();
    const release = jest.fn();
    const locks = {
        claim: jest.fn(async (key: string) => {
            if (opts.claimFails) {
                throw new Error('db down');
            }
            if (opts.held || taken.has(key)) {
                return null;
            }
            taken.add(key);
            return {
                release: async () => {
                    release(key);
                    return taken.delete(key);
                },
            };
        }),
    };
    const service = new CodeHostCredentialAlertService(
        integrationService as any,
        notificationService as any,
        locks as any,
    );
    const logger = (service as any).logger;
    return {
        service,
        integrationService,
        notificationService,
        locks,
        release,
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
        const { service, notificationService, locks, integrationService } =
            makeService({ integrationId: 'int-1' });

        await report(service);

        expect(
            integrationService.resolveCodeManagementConnection,
        ).toHaveBeenCalledWith(organizationAndTeamData, {
            platform: PlatformType.BITBUCKET,
            repository: { id: 'repo-1', name: 'api', fullName: 'acme/api' },
        });
        expect(locks.claim).toHaveBeenCalledWith(
            'notif:code_host_credential_rejected:org-1:int-1:BITBUCKET:401',
            CODE_HOST_CREDENTIAL_ALERT_WINDOW_MS,
        );
        expect(CODE_HOST_CREDENTIAL_ALERT_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
        expect(notificationService.emit).toHaveBeenCalledWith({
            event: NotificationEvent.CODE_HOST_CREDENTIAL_REJECTED,
            organizationId: 'org-1',
            teamId: 'team-1',
            payload: {
                platform: 'Bitbucket Cloud',
                httpStatus: 401,
                repoName: 'acme/api',
                prUrl: 'https://bitbucket.org/acme/api/pull-requests/7',
                integrationId: 'int-1',
                credentialKind: 'token',
            },
        });
    });

    it('stays quiet while another process holds the window', async () => {
        const { service, notificationService, logger } = makeService({
            integrationId: 'int-1',
            held: true,
        });

        await report(service);

        expect(notificationService.emit).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Code host rejected the credential',
                metadata: expect.objectContaining({ notified: false }),
            }),
        );
    });

    it('keys a 403 by repository, so neither another repository nor a 401 waits behind it', async () => {
        const { service, notificationService, locks } = makeService({
            integrationId: 'int-1',
        });
        const repoA = { id: 'repo-a', name: 'a', fullName: 'acme/a' };
        const repoB = { id: 'repo-b', name: 'b', fullName: 'acme/b' };

        await report(service, { status: 403, repository: repoA });
        await report(service, { status: 403, repository: repoB });
        await report(service, { status: 401, repository: repoA });
        await report(service, { status: 403, repository: repoA });
        await report(service, { status: 401, repository: repoB });

        expect(locks.claim.mock.calls.map(([key]) => key)).toEqual([
            'notif:code_host_credential_rejected:org-1:int-1:BITBUCKET:403:repo-a',
            'notif:code_host_credential_rejected:org-1:int-1:BITBUCKET:403:repo-b',
            'notif:code_host_credential_rejected:org-1:int-1:BITBUCKET:401',
            'notif:code_host_credential_rejected:org-1:int-1:BITBUCKET:403:repo-a',
            'notif:code_host_credential_rejected:org-1:int-1:BITBUCKET:401',
        ]);
        expect(
            notificationService.emit.mock.calls.map(([n]) => [
                n.payload.httpStatus,
                n.payload.repoName,
            ]),
        ).toEqual([
            [403, 'acme/a'],
            [403, 'acme/b'],
            [401, 'acme/a'],
        ]);
    });

    it('still tells the owners when the window cannot be claimed, and says so', async () => {
        const { service, notificationService, logger } = makeService({
            integrationId: 'int-1',
            claimFails: true,
        });

        await report(service);

        expect(notificationService.emit).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                message:
                    'Could not claim the notice window of a rejected credential; telling the owners anyway',
                metadata: expect.objectContaining({
                    claimKey:
                        'notif:code_host_credential_rejected:org-1:int-1:BITBUCKET:401',
                }),
            }),
        );
    });

    it("does not tell the customer when GitHub refuses the GitHub App's own credential", async () => {
        const { service, notificationService, locks, logger } = makeService({
            integrationId: 'int-1',
            authMode: AuthMode.OAUTH,
        });

        await report(service, { platformType: PlatformType.GITHUB });

        expect(notificationService.emit).not.toHaveBeenCalled();
        expect(locks.claim).not.toHaveBeenCalled();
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

    it('names a Bitbucket Data Center connection as such', async () => {
        const { service, notificationService } = makeService({
            integrationId: 'int-1',
            host: 'https://bitbucket.example.test',
        });

        await report(service);

        expect(notificationService.emit).toHaveBeenCalledWith(
            expect.objectContaining({
                payload: expect.objectContaining({
                    platform: 'Bitbucket Data Center',
                }),
            }),
        );
    });

    it('names Bitbucket Cloud when the auth record has no server', async () => {
        const { service, notificationService } = makeService({
            integrationId: 'int-1',
        });

        await report(service);

        expect(notificationService.emit.mock.calls[0][0].payload.platform).toBe(
            'Bitbucket Cloud',
        );
    });

    it('names neither Cloud nor Data Center when the auth record is missing or cannot be read', async () => {
        for (const authDetails of ['missing', 'throws'] as const) {
            const { service, notificationService } = makeService({
                integrationId: 'int-1',
                authDetails,
            });

            await report(service);

            expect(
                notificationService.emit.mock.calls[0][0].payload.platform,
            ).toBe('Bitbucket');
        }
    });

    it('tells the customer when GitLab refuses an OAuth connection: the grant is theirs', async () => {
        const { service, notificationService } = makeService({
            integrationId: 'int-1',
            authMode: AuthMode.OAUTH,
        });

        await report(service, { platformType: PlatformType.GITLAB });

        expect(notificationService.emit).toHaveBeenCalledWith(
            expect.objectContaining({
                payload: expect.objectContaining({
                    platform: 'GitLab',
                    credentialKind: 'app',
                }),
            }),
        );
    });

    it.each([
        [PlatformType.GITHUB, AuthMode.TOKEN, 401, 'token'],
        [PlatformType.GITHUB, AuthMode.OAUTH, 403, 'app'],
        [PlatformType.GITHUB, undefined, 403, 'app'],
        [PlatformType.GITLAB, AuthMode.TOKEN, 401, 'token'],
        [PlatformType.GITLAB, undefined, 401, 'token'],
        [PlatformType.FORGEJO, AuthMode.OAUTH, 401, 'app'],
        [PlatformType.FORGEJO, AuthMode.TOKEN, 401, 'token'],
        [PlatformType.AZURE_REPOS, AuthMode.TOKEN, 401, 'token'],
        [PlatformType.BITBUCKET, AuthMode.BASIC, 401, 'token'],
    ] as const)(
        'says whether a %s connection signing in with %s has a credential to update (%s)',
        async (platformType, authMode, status, credentialKind) => {
            const { service, notificationService, integrationService } =
                makeService({ integrationId: 'int-1', authMode });

            await report(service, { platformType, status });

            expect(
                integrationService.getPlatformAuthDetails,
            ).toHaveBeenCalledWith(
                { ...organizationAndTeamData, integrationId: 'int-1' },
                platformType,
            );
            expect(
                notificationService.emit.mock.calls[0][0].payload
                    .credentialKind,
            ).toBe(credentialKind);
        },
    );

    it.each(['missing', 'throws'] as const)(
        'leaves out what kind of credential it is when the auth record is %s',
        async (authDetails) => {
            const { service, notificationService } = makeService({
                integrationId: 'int-1',
                authDetails,
            });

            await report(service, { platformType: PlatformType.GITLAB });

            expect(
                notificationService.emit.mock.calls[0][0].payload,
            ).not.toHaveProperty('credentialKind');
        },
    );

    it('falls back to the team when the connection cannot be resolved', async () => {
        const { service, notificationService, locks } = makeService({
            resolveFails: true,
        });

        await report(service);

        expect(locks.claim).toHaveBeenCalledWith(
            'notif:code_host_credential_rejected:org-1:team-1:BITBUCKET:401',
            CODE_HOST_CREDENTIAL_ALERT_WINDOW_MS,
        );
        expect(notificationService.emit).toHaveBeenCalled();
    });

    it('never throws into the review, and frees the window when the notice could not be written', async () => {
        const { service, logger, release, locks } = makeService({
            integrationId: 'int-1',
            emitFails: true,
        });

        await expect(report(service)).resolves.toBeUndefined();
        expect(release).toHaveBeenCalledWith(
            'notif:code_host_credential_rejected:org-1:int-1:BITBUCKET:401',
        );
        await report(service);
        expect(locks.claim).toHaveBeenCalledTimes(2);
        expect(release).toHaveBeenCalledTimes(2);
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
