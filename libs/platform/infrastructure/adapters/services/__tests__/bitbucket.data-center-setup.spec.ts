import { BadRequestException } from '@nestjs/common';
import axios, { AxiosError } from 'axios';

import {
    CreateAuthIntegrationStatus,
    IntegrationCategory,
    IntegrationConfigKey,
    PlatformType,
} from '@libs/core/domain/enums';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

import { BitbucketService } from '../bitbucket.service';
import { BitbucketCloudService } from '../bitbucket/bitbucket-cloud.service';
import { BitbucketDataCenterService } from '../bitbucket/bitbucket-data-center.service';

import { writtenError } from './written-log';

const ORG = { organizationId: 'org-1', teamId: 't1' };
const HOST = 'https://bitbucket.example.test';

/** The facade, with its two implementations and the stored-auth lookup stubbed. */
const facade = (storedAuth: any, storedAuthThrows = false) => {
    const svc: any = Object.create(BitbucketService.prototype);
    svc.bitbucketCloudService = {
        createAuthIntegration: jest.fn(async () => ({
            success: true,
            impl: 'cloud',
        })),
    };
    svc.bitbucketDataCenterService = {
        createAuthIntegration: jest.fn(async () => ({
            success: true,
            impl: 'data-center',
        })),
    };
    svc.integrationService = {
        getPlatformAuthDetails: jest.fn(async () => {
            if (storedAuthThrows) throw new Error('no integration');
            return storedAuth;
        }),
    };
    return svc;
};

describe('BitbucketService.createAuthIntegration', () => {
    it.each([42, ['server'], { url: HOST }])(
        'rejects a non-string host with HTTP 400 before routing (%j)',
        async (host) => {
            const svc = facade(undefined);
            await expect(
                svc.createAuthIntegration({
                    organizationAndTeamData: ORG,
                    host,
                }),
            ).rejects.toBeInstanceOf(BadRequestException);
            expect(
                svc.bitbucketCloudService.createAuthIntegration,
            ).not.toHaveBeenCalled();
            expect(
                svc.bitbucketDataCenterService.createAuthIntegration,
            ).not.toHaveBeenCalled();
        },
    );

    it('runs a first-time Data Center setup on the Data Center implementation', async () => {
        // The reported case: nothing is stored yet, and the request carries the
        // host the user typed into the setup form.
        const svc = facade(undefined);

        const result = await svc.createAuthIntegration({
            organizationAndTeamData: ORG,
            authMode: AuthMode.BASIC,
            token: 'app-password',
            username: 'acme',
            host: HOST,
        });

        expect(
            svc.bitbucketDataCenterService.createAuthIntegration,
        ).toHaveBeenCalledWith(
            expect.objectContaining({ host: HOST, authMode: AuthMode.BASIC }),
        );
        expect(
            svc.bitbucketCloudService.createAuthIntegration,
        ).not.toHaveBeenCalled();
        expect(result).toEqual({ success: true, impl: 'data-center' });
    });

    it('does not need the stored-auth lookup when the request names a host', async () => {
        const svc = facade(undefined);

        await svc.createAuthIntegration({
            organizationAndTeamData: ORG,
            authMode: AuthMode.BASIC,
            token: 'app-password',
            host: HOST,
        });

        expect(
            svc.integrationService.getPlatformAuthDetails,
        ).not.toHaveBeenCalled();
    });

    it('keeps a Cloud setup on Cloud', async () => {
        const svc = facade({ host: '' });

        const result = await svc.createAuthIntegration({
            organizationAndTeamData: ORG,
            authMode: AuthMode.TOKEN,
            token: 'pat',
            email: 'acme@example.test',
        });

        expect(
            svc.bitbucketCloudService.createAuthIntegration,
        ).toHaveBeenCalled();
        expect(
            svc.bitbucketDataCenterService.createAuthIntegration,
        ).not.toHaveBeenCalled();
        expect(result).toEqual({ success: true, impl: 'cloud' });
    });

    it('lets a submitted host win over a stored Cloud setup', async () => {
        // The case the routing change is about: the integration row says
        // Cloud (`host: ''`) because it was saved that way, and the setup form
        // now submits a Data Center host. The request decides.
        const svc = facade({ host: '' });

        await svc.createAuthIntegration({
            organizationAndTeamData: ORG,
            authMode: AuthMode.BASIC,
            token: 'app-password',
            username: 'acme',
            host: HOST,
        });

        expect(
            svc.bitbucketDataCenterService.createAuthIntegration,
        ).toHaveBeenCalledWith(expect.objectContaining({ host: HOST }));
        expect(
            svc.bitbucketCloudService.createAuthIntegration,
        ).not.toHaveBeenCalled();
    });

    it('keeps an already connected Data Center host on Data Center', async () => {
        const svc = facade({ host: HOST });

        await svc.createAuthIntegration({
            organizationAndTeamData: ORG,
            authMode: AuthMode.TOKEN,
            token: 'pat',
        });

        expect(
            svc.bitbucketDataCenterService.createAuthIntegration,
        ).toHaveBeenCalled();
        expect(
            svc.bitbucketCloudService.createAuthIntegration,
        ).not.toHaveBeenCalled();
    });

    it('leaves a failing stored-auth lookup on Cloud, as before', async () => {
        const svc = facade(undefined, true);

        await svc.createAuthIntegration({
            organizationAndTeamData: ORG,
            authMode: AuthMode.TOKEN,
            token: 'pat',
        });

        expect(
            svc.bitbucketCloudService.createAuthIntegration,
        ).toHaveBeenCalled();
        expect(
            svc.bitbucketDataCenterService.createAuthIntegration,
        ).not.toHaveBeenCalled();
    });

    it('ignores a blank host and stays on Cloud', async () => {
        const svc = facade(undefined);

        await svc.createAuthIntegration({
            organizationAndTeamData: ORG,
            authMode: AuthMode.TOKEN,
            token: 'pat',
            host: '   ',
        });

        expect(
            svc.bitbucketCloudService.createAuthIntegration,
        ).toHaveBeenCalled();
    });
});

describe('BitbucketCloudService.createAuthIntegration', () => {
    const cloud = () => {
        const svc: any = Object.create(BitbucketCloudService.prototype);
        svc.logger = {
            error: jest.fn(),
            warn: jest.fn(),
            log: jest.fn(),
            debug: jest.fn(),
        };
        svc.authenticateWithToken = jest.fn(async () => ({ success: true }));
        svc.mcpManagerService = { createKodusMCPIntegration: jest.fn() };
        return svc;
    };

    it('refuses a Basic request instead of reporting success', async () => {
        const svc = cloud();

        await expect(
            svc.createAuthIntegration({
                organizationAndTeamData: ORG,
                authMode: AuthMode.BASIC,
                token: 'app-password',
                username: 'acme',
            }),
        ).rejects.toBeInstanceOf(BadRequestException);

        expect(svc.authenticateWithToken).not.toHaveBeenCalled();
    });

    it('still authenticates a token request', async () => {
        const svc = cloud();

        const result = await svc.createAuthIntegration({
            organizationAndTeamData: ORG,
            authMode: AuthMode.TOKEN,
            token: 'pat',
        });

        expect(svc.authenticateWithToken).toHaveBeenCalled();
        expect(result).toEqual({ success: true });
    });

    it('refuses a token request with no token instead of reporting success', async () => {
        const svc = cloud();

        await expect(
            svc.createAuthIntegration({
                organizationAndTeamData: ORG,
                authMode: AuthMode.TOKEN,
            }),
        ).rejects.toBeInstanceOf(BadRequestException);

        expect(svc.authenticateWithToken).not.toHaveBeenCalled();
    });
});

describe('BitbucketDataCenterService.createAuthIntegration', () => {
    const dataCenter = () => {
        const svc: any = Object.create(BitbucketDataCenterService.prototype);
        svc.logger = {
            error: jest.fn(),
            warn: jest.fn(),
            log: jest.fn(),
            debug: jest.fn(),
        };
        // A first-time connection: nothing to rewrite.
        svc.integrationService = {
            connectionToUpdate: jest.fn(async () => undefined),
        };
        svc.addAccessToken = jest.fn(async () => ({}));
        return svc;
    };

    afterEach(() => jest.restoreAllMocks());

    it.each([
        { status: 401, data: {} },
        { status: 200, data: '<html>Sign in</html>' },
    ])(
        'refuses an anonymous repository page when the authenticated endpoint refuses access (%j)',
        async (labels) => {
            const svc = dataCenter();
            const get = jest
                .fn()
                .mockResolvedValueOnce({
                    status: 200,
                    data: { values: [{ public: true }] },
                })
                .mockResolvedValueOnce(labels);
            jest.spyOn(axios, 'create').mockReturnValue({ get } as any);

            await expect(
                svc.createAuthIntegration({
                    organizationAndTeamData: ORG,
                    authMode: AuthMode.BASIC,
                    username: 'acme',
                    token: 'wrong',
                    host: HOST,
                }),
            ).rejects.toBeInstanceOf(BadRequestException);
            expect(get.mock.calls).toEqual([
                ['/repos?limit=1'],
                ['/labels?limit=1'],
            ]);
            expect(svc.addAccessToken).not.toHaveBeenCalled();
        },
    );

    it.each([AuthMode.BASIC, AuthMode.TOKEN])(
        'accepts a scoped %s token from its authenticated repository response',
        async (authMode) => {
            const svc = dataCenter();
            const get = jest
                .fn()
                .mockResolvedValueOnce({
                    status: 200,
                    headers: { 'x-auserid': '1007' },
                    data: { values: [] },
                })
                .mockRejectedValue(
                    new Error('No personal profile for this token'),
                );
            jest.spyOn(axios, 'create').mockReturnValue({ get } as any);

            await expect(
                svc.createAuthIntegration({
                    organizationAndTeamData: ORG,
                    host: HOST,
                    authMode,
                    username: 'x-token-auth',
                    token: 'repo-token',
                }),
            ).resolves.toEqual({
                success: true,
                status: CreateAuthIntegrationStatus.SUCCESS,
            });
            expect(get.mock.calls).toEqual([['/repos?limit=1']]);
        },
    );

    it('accepts an authenticated labels page when identity headers are stripped', async () => {
        const svc = dataCenter();
        const get = jest.fn(async (path: string) => {
            if (path === '/repos?limit=1')
                return { status: 200, data: { values: [] } };
            if (path === '/labels?limit=1')
                return { status: 201, data: { values: [] } };
            throw new Error('Resource unavailable for a repository token');
        });
        jest.spyOn(axios, 'create').mockReturnValue({ get } as any);
        await expect(
            svc.createAuthIntegration({
                organizationAndTeamData: ORG,
                host: HOST,
                authMode: AuthMode.TOKEN,
                token: 'repo-token',
            }),
        ).resolves.toEqual({
            success: true,
            status: CreateAuthIntegrationStatus.SUCCESS,
        });
        expect(get.mock.calls).toEqual([
            ['/repos?limit=1'],
            ['/labels?limit=1'],
        ]);
    });

    it.each([403, 404, 405])(
        'accepts a personal profile when the labels route is unavailable (HTTP %i)',
        async (status) => {
            const svc = dataCenter();
            const page = { status: 200, data: { values: [] } };
            const get = jest
                .fn()
                .mockResolvedValueOnce(page)
                .mockRejectedValueOnce(
                    Object.assign(new AxiosError('Labels unavailable'), {
                        response: { status },
                    }),
                )
                .mockResolvedValueOnce(page);
            jest.spyOn(axios, 'create').mockReturnValue({ get } as any);

            await expect(
                svc.createAuthIntegration({
                    organizationAndTeamData: ORG,
                    host: HOST,
                    authMode: AuthMode.BASIC,
                    username: 'reviewer',
                    token: 'personal-token',
                }),
            ).resolves.toEqual({
                success: true,
                status: CreateAuthIntegrationStatus.SUCCESS,
            });
            expect(get.mock.calls).toStrictEqual([
                ['/repos?limit=1'],
                ['/labels?limit=1'],
                ['/profile/recent/repos?limit=1'],
            ]);
        },
    );

    it('refuses an unauthenticated profile when the labels route is unavailable', async () => {
        const svc = dataCenter();
        const get = jest
            .fn()
            .mockResolvedValueOnce({ status: 200, data: { values: [] } })
            .mockRejectedValueOnce(
                Object.assign(new AxiosError('Labels unavailable'), {
                    response: { status: 404 },
                }),
            )
            .mockResolvedValueOnce({
                status: 200,
                data: '<html>Sign in</html>',
            });
        jest.spyOn(axios, 'create').mockReturnValue({ get } as any);

        await expect(
            svc.createAuthIntegration({
                organizationAndTeamData: ORG,
                host: HOST,
                authMode: AuthMode.BASIC,
                username: 'reviewer',
                token: 'wrong',
            }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(get.mock.calls).toStrictEqual([
            ['/repos?limit=1'],
            ['/labels?limit=1'],
            ['/profile/recent/repos?limit=1'],
        ]);
        expect(svc.addAccessToken).not.toHaveBeenCalled();
    });

    it('logs the tenant, the status and the host error, never the token or the response body', async () => {
        const svc = dataCenter();
        const error = Object.assign(new AxiosError('Request failed'), {
            config: { headers: { Authorization: 'Bearer test-secret' } },
            response: { status: 401, data: 'private upstream response' },
        });
        const get = jest
            .fn()
            .mockResolvedValueOnce({ status: 200, data: { values: [] } })
            .mockRejectedValueOnce(error);
        jest.spyOn(axios, 'create').mockReturnValue({ get } as any);
        await expect(
            svc.createAuthIntegration({
                organizationAndTeamData: ORG,
                host: HOST,
                authMode: AuthMode.TOKEN,
                token: 'test-secret',
            }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(svc.logger.error).not.toHaveBeenCalled();
        expect(svc.logger.warn.mock.calls).toHaveLength(1);
        const { error: logged, metadata } = svc.logger.warn.mock.calls[0][0];
        expect(logged).toBe(error);
        expect(metadata).toEqual({
            organizationAndTeamData: ORG,
            host: HOST,
            hostStatus: 401,
            reason: expect.stringContaining('(401)'),
        });
        expect(JSON.stringify(metadata)).not.toContain('test-secret');
        // What the logger writes for that error keeps the status only.
        const line = writtenError(logged);
        expect(JSON.parse(line).err.response).toEqual({ status: 401 });
        expect(line).not.toContain('test-secret');
        expect(line).not.toContain('private upstream response');
    });

    it('probes the repository list the setup reads next, not the project list', async () => {
        const svc = dataCenter();
        const get = jest.fn(async () => ({
            status: 200,
            data: { values: [] },
        }));
        const create = jest
            .spyOn(axios, 'create')
            .mockReturnValue({ get } as any);

        await svc.createAuthIntegration({
            organizationAndTeamData: ORG,
            authMode: AuthMode.TOKEN,
            token: 'pat',
            host: HOST,
        });

        expect(create).toHaveBeenCalledWith(
            expect.objectContaining({
                baseURL: `${HOST}/rest/api/1.0`,
            }),
        );
        expect(get).toHaveBeenCalledWith('/repos?limit=1');
        expect(svc.addAccessToken).toHaveBeenCalled();
    });

    it('refuses a probe that does not answer 200', async () => {
        const svc = dataCenter();
        const get = jest.fn(async () => ({ status: 401 }));
        jest.spyOn(axios, 'create').mockReturnValue({ get } as any);

        await expect(
            svc.createAuthIntegration({
                organizationAndTeamData: ORG,
                authMode: AuthMode.TOKEN,
                token: 'pat',
                host: HOST,
            }),
        ).rejects.toBeInstanceOf(BadRequestException);

        // The old probe called /projects?limit=1: the URL is what pins the fix.
        expect(get).toHaveBeenCalledWith('/repos?limit=1');
        expect(svc.addAccessToken).not.toHaveBeenCalled();
    });

    it('refuses a 200 that is a login page, not a repository page', async () => {
        const svc = dataCenter();
        // An SSO in front of Bitbucket answers the API path with its own page:
        // status 200 and HTML, no pagination envelope.
        const get = jest.fn(async () => ({
            status: 200,
            headers: { 'content-type': 'text/html' },
            data: '<!DOCTYPE html><html><body>Sign in</body></html>',
        }));
        jest.spyOn(axios, 'create').mockReturnValue({ get } as any);

        await expect(
            svc.createAuthIntegration({
                organizationAndTeamData: ORG,
                authMode: AuthMode.TOKEN,
                token: 'pat',
                host: HOST,
            }),
        ).rejects.toBeInstanceOf(BadRequestException);

        expect(svc.addAccessToken).not.toHaveBeenCalled();
    });

    it('accepts a valid page with no repositories', async () => {
        const svc = dataCenter();
        const get = jest.fn(async () => ({
            status: 200,
            data: { values: [], size: 0, isLastPage: true },
        }));
        jest.spyOn(axios, 'create').mockReturnValue({ get } as any);

        await expect(
            svc.createAuthIntegration({
                organizationAndTeamData: ORG,
                authMode: AuthMode.TOKEN,
                token: 'pat',
                host: HOST,
            }),
        ).resolves.toMatchObject({ success: true });

        // The pre-fix probe called /projects?limit=1: the URL is what pins
        // the fix, the empty page alone is accepted by both revisions.
        expect(get).toHaveBeenCalledWith('/repos?limit=1');
        expect(svc.addAccessToken).toHaveBeenCalled();
    });

    it('keeps the Basic request the setup form sends for a first-time connection', async () => {
        const svc = dataCenter();
        const get = jest.fn(async () => ({
            status: 200,
            data: { values: [] },
        }));
        const create = jest
            .spyOn(axios, 'create')
            .mockReturnValue({ get } as any);

        await svc.createAuthIntegration({
            organizationAndTeamData: ORG,
            authMode: AuthMode.BASIC,
            token: 'app-password',
            username: 'acme',
            host: HOST,
        });

        const basic = Buffer.from('acme:app-password').toString('base64');
        expect(create).toHaveBeenCalledWith(
            expect.objectContaining({
                baseURL: `${HOST}/rest/api/1.0`,
                headers: expect.objectContaining({
                    Authorization: `Basic ${basic}`,
                }),
            }),
        );
        expect(get).toHaveBeenCalledWith('/repos?limit=1');
        expect(svc.addAccessToken).toHaveBeenCalledWith(
            ORG,
            expect.objectContaining({ authMode: AuthMode.BASIC }),
            { newConnection: undefined },
        );
    });
});

describe('BitbucketDataCenterService.verifyConnection', () => {
    it.each([
        { repositories: [{ id: '7', name: 'api' }], ready: true },
        { repositories: [], ready: false },
        { repositories: null, ready: false },
    ])(
        'reports the persisted repository selection to the review guard (%j)',
        async ({ repositories, ready }) => {
            const integrationService = {
                findOne: jest.fn().mockResolvedValue({
                    uuid: 'integration',
                    authIntegration: {
                        authDetails: { appPassword: 'encrypted' },
                    },
                }),
            };
            const integrationConfigService = {
                findOne: jest
                    .fn()
                    .mockResolvedValue(
                        repositories && { configValue: repositories },
                    ),
            };
            const dc = new BitbucketDataCenterService(
                integrationService as any,
                integrationConfigService as any,
                {} as any,
                {} as any,
            );

            await expect(
                dc.verifyConnection({ organizationAndTeamData: ORG }),
            ).resolves.toStrictEqual({
                platformName: PlatformType.BITBUCKET,
                category: IntegrationCategory.CODE_MANAGEMENT,
                hasConnection: true,
                isSetupComplete: ready,
                config: {
                    hasRepositories: ready,
                    status: undefined,
                    host: '',
                    authMode: AuthMode.TOKEN,
                },
            });
            expect(integrationConfigService.findOne).toHaveBeenCalledWith({
                integration: { uuid: 'integration' },
                team: { uuid: ORG.teamId },
                configKey: IntegrationConfigKey.REPOSITORIES,
            });
        },
    );
});
