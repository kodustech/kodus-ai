import { ConfigService } from '@nestjs/config';
import { userGetCurrent } from '@llamaduck/forgejo-ts';

import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';
import { BitbucketDataCenterService } from './bitbucket/bitbucket-data-center.service';
import { ForgejoService } from './forgejo.service';
import { GithubService } from './github/github.service';
import { GitlabService, deriveGitlabAuthMode } from './gitlab.service';

jest.mock('@libs/mcp-server/services/mcp-manager.service', () => ({
    MCPManagerService: jest.fn(),
}));

jest.mock('@llamaduck/forgejo-ts', () => ({
    userGetCurrent: jest.fn(),
}));

const organizationAndTeamData = {
    organizationId: 'org-1',
    teamId: 'team-1',
};

const configService = { get: jest.fn() } as unknown as ConfigService;

describe('self-hosted connection status', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('exposes the stored GitLab host without exposing the token', async () => {
        const integrationService = {
            findOne: jest.fn().mockResolvedValue({
                authIntegration: {
                    authDetails: {
                        accessToken: 'secret-token',
                        authMode: AuthMode.TOKEN,
                        host: 'https://gitlab.example.com',
                    },
                },
            }),
        };
        const service = new GitlabService(
            integrationService as any,
            {} as any,
            {} as any,
            configService,
            {} as any,
        );
        jest.spyOn(
            service as any,
            'findOneByOrganizationAndTeamDataAndConfigKey',
        ).mockResolvedValue([]);

        const status = await service.verifyConnection({
            organizationAndTeamData,
        });

        expect(status.config).toMatchObject({
            host: 'https://gitlab.example.com',
        });
        expect(status.config).not.toHaveProperty('accessToken');
    });

    it('exposes the stored Bitbucket Data Center host without credentials', async () => {
        const integrationService = {
            findOne: jest.fn().mockResolvedValue({
                authIntegration: {
                    authDetails: {
                        appPassword: 'secret-token',
                        host: 'https://bitbucket.example.com',
                    },
                },
            }),
        };
        const service = new BitbucketDataCenterService(
            integrationService as any,
            {} as any,
            {} as any,
            configService,
        );
        jest.spyOn(
            service as any,
            'findOneByOrganizationAndTeamDataAndConfigKey',
        ).mockResolvedValue({ configValue: [] });

        const status = await service.verifyConnection({
            organizationAndTeamData,
        });

        expect(status.config).toMatchObject({
            host: 'https://bitbucket.example.com',
        });
        expect(status.config).not.toHaveProperty('appPassword');
    });

    // The settings card offers a credential update only on a token
    // connection, and a Data Center update must keep its sign-in mode.
    it.each([
        [AuthMode.BASIC, AuthMode.BASIC],
        [AuthMode.TOKEN, AuthMode.TOKEN],
        [undefined, AuthMode.TOKEN],
    ])(
        'exposes the Bitbucket Data Center sign-in mode %s as %s',
        async (stored, exposed) => {
            const integrationService = {
                findOne: jest.fn().mockResolvedValue({
                    authIntegration: {
                        authDetails: {
                            appPassword: 'secret-token',
                            host: 'https://bitbucket.example.com',
                            ...(stored ? { authMode: stored } : {}),
                        },
                    },
                }),
            };
            const service = new BitbucketDataCenterService(
                integrationService as any,
                {} as any,
                {} as any,
                configService,
            );
            jest.spyOn(
                service as any,
                'findOneByOrganizationAndTeamDataAndConfigKey',
            ).mockResolvedValue({ configValue: [] });

            const status = await service.verifyConnection({
                organizationAndTeamData,
            });

            expect(status.config).toMatchObject({ authMode: exposed });
        },
    );

    it.each([
        [AuthMode.TOKEN, AuthMode.TOKEN],
        [AuthMode.OAUTH, AuthMode.OAUTH],
        // A GitHub record with no mode is the GitHub App.
        [undefined, AuthMode.OAUTH],
    ])(
        'exposes the GitHub auth mode %s as %s without the token',
        async (stored, exposed) => {
            const integrationService = {
                findOne: jest.fn().mockResolvedValue({
                    authIntegration: {
                        authDetails: {
                            authToken: 'secret-token',
                            ...(stored ? { authMode: stored } : {}),
                        },
                    },
                }),
            };
            const service = new GithubService(
                integrationService as any,
                {} as any,
                {} as any,
                {} as any,
                configService,
            );
            jest.spyOn(
                service as any,
                'findOneByOrganizationAndTeamDataAndConfigKey',
            ).mockResolvedValue([]);

            const status = await service.verifyConnection({
                organizationAndTeamData,
            });

            expect(status.config).toMatchObject({ authMode: exposed });
            expect(JSON.stringify(status.config)).not.toContain('secret-token');
        },
    );

    it('exposes the verified Forgejo host without exposing the token', async () => {
        const service = new ForgejoService(
            {} as any,
            {} as any,
            {} as any,
            configService,
        );
        jest.spyOn(service as any, 'getAuthDetails').mockResolvedValue({
            accessToken: 'secret-token',
            host: 'https://forgejo.example.com',
        });
        jest.spyOn(service, 'createForgejoClient').mockReturnValue({} as any);
        jest.spyOn(
            service as any,
            'findOneByOrganizationAndTeamDataAndConfigKey',
        ).mockResolvedValue([]);
        (userGetCurrent as jest.Mock).mockResolvedValue({ data: {} });

        const status = await service.verifyConnection({
            organizationAndTeamData,
        });

        expect(status.config).toMatchObject({
            host: 'https://forgejo.example.com',
        });
        expect(status.config).not.toHaveProperty('accessToken');
    });
});

// A stored GitLab record as the API saves it: the credentials come along.
const storedAuth = (record: {
    authMode?: AuthMode;
    accessToken: string;
    refreshToken?: string;
}) => record;

describe('gitlab auth mode derivation (#1926 review)', () => {
    it('reads a record that predates the field from its credentials', () => {
        // A PAT never carries a refresh token, an OAuth record always does.
        expect(deriveGitlabAuthMode(storedAuth({ accessToken: 'raw' }))).toBe(
            AuthMode.TOKEN,
        );
        expect(
            deriveGitlabAuthMode(
                storedAuth({ accessToken: 'raw', refreshToken: 'r' }),
            ),
        ).toBe(AuthMode.OAUTH);
    });

    it('keeps a stored mode over the shape of the credentials', () => {
        expect(
            deriveGitlabAuthMode(
                storedAuth({ authMode: AuthMode.OAUTH, accessToken: 'x' }),
            ),
        ).toBe(AuthMode.OAUTH);
        expect(
            deriveGitlabAuthMode(
                storedAuth({
                    authMode: AuthMode.TOKEN,
                    accessToken: 'x',
                    refreshToken: 'r',
                }),
            ),
        ).toBe(AuthMode.TOKEN);
    });

    it('reads a record that is not there as a token connection', () => {
        expect(deriveGitlabAuthMode(undefined)).toBe(AuthMode.TOKEN);
    });
});
