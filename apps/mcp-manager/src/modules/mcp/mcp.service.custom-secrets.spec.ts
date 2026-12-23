import { McpService } from './mcp.service';

/**
 * Whoever can manage the organization's integrations reads them through
 * these endpoints; the credentials they were saved with never come back.
 */
describe('McpService custom integrations: stored credentials', () => {
    const stored = {
        id: 'int-1',
        name: 'Internal docs',
        baseUrl: 'https://mcp.example.com',
        authType: 'bearer_token',
        headers: { 'X-Tenant': 'acme', Authorization: 'Bearer header-secret' },
        apiKeyHeader: 'X-Api-Key',
        basicUser: 'svc',
        clientId: 'client-1',
        bearerToken: 'bearer-secret',
        apiKey: 'api-secret',
        basicPassword: 'password-secret',
        clientSecret: 'client-secret',
        tokens: { access_token: 'access-secret' },
        codeVerifier: 'verifier-secret',
        codeChallenge: 'challenge-secret',
        state: 'state-secret',
    };
    const SECRETS = [
        'bearerToken',
        'apiKey',
        'basicPassword',
        'clientSecret',
        'tokens',
        'codeVerifier',
        'codeChallenge',
        'state',
    ];

    const serviceWith = (integrationsService: object) => {
        const service = Object.create(McpService.prototype);
        Object.assign(service, { integrationsService });
        return service as McpService;
    };

    it('lists integrations without their credentials', async () => {
        const service = serviceWith({
            find: jest.fn().mockResolvedValue([stored]),
        });

        const [listed] = await service.getCustomIntegrations('org-1');

        for (const key of SECRETS) {
            expect(listed).not.toHaveProperty(key);
        }
        expect(JSON.stringify(listed)).not.toMatch(/secret|acme/);
        expect(listed).toMatchObject({
            id: 'int-1',
            headers: { 'X-Tenant': '', Authorization: '' },
            apiKeyHeader: 'X-Api-Key',
            basicUser: 'svc',
            clientId: 'client-1',
        });
    });

    it('returns one integration without its credentials', async () => {
        const service = serviceWith({
            findOne: jest.fn().mockResolvedValue(stored),
        });

        const one = await service.getCustomIntegration('org-1', 'int-1');

        for (const key of SECRETS) {
            expect(one).not.toHaveProperty(key);
        }
        expect(JSON.stringify(one)).not.toMatch(/secret|acme/);
        expect(one).toMatchObject({
            headers: { 'X-Tenant': '', Authorization: '' },
        });
    });

    describe('connection config of the service caller', () => {
        const FLOW_VALUES = ['codeVerifier', 'codeChallenge', 'state'];

        const oauthIntegration = {
            id: 'int-2',
            name: 'Tracker',
            baseUrl: 'https://mcp.example.com',
            protocol: 'http',
            authType: 'oauth2',
            headers: { 'X-Tenant': 'acme' },
            clientId: 'client-1',
            oauthScopes: ['read'],
            tokens: {
                accessToken: 'access-1',
                refreshToken: 'refresh-1',
                expiresAt: 1234,
            },
            codeVerifier: 'verifier-secret',
            codeChallenge: 'challenge-secret',
            state: 'state-secret',
        };

        it('carries what a call to the server needs, without the values of the authorization step', async () => {
            const service = serviceWith({
                getValidAccessToken: jest.fn().mockResolvedValue({
                    accessToken: 'access-1',
                    integration: oauthIntegration,
                }),
            });

            const config = await service.getCustomIntegrationConnectionConfig(
                'org-1',
                'int-2',
            );

            for (const key of FLOW_VALUES) {
                expect(config).not.toHaveProperty(key);
            }
            expect(JSON.stringify(config)).not.toMatch(/-secret/);
            expect(config).toMatchObject({
                id: 'int-2',
                baseUrl: 'https://mcp.example.com',
                protocol: 'http',
                authType: 'oauth2',
                headers: { 'X-Tenant': 'acme' },
                scopes: ['read'],
                accessToken: 'access-1',
                refreshToken: 'refresh-1',
                tokenExpiry: 1234,
            });
        });

        it('keeps the credential of an integration that is not OAuth', async () => {
            const service = serviceWith({
                getValidAccessToken: jest.fn().mockResolvedValue({
                    accessToken: '',
                    integration: stored,
                }),
            });

            const config = await service.getCustomIntegrationConnectionConfig(
                'org-1',
                'int-1',
            );

            expect(config).toMatchObject({
                bearerToken: 'bearer-secret',
                headers: {
                    'X-Tenant': 'acme',
                    Authorization: 'Bearer header-secret',
                },
            });
        });
    });

    describe('create and edit responses', () => {
        const savedRow = {
            id: 'int-1',
            organizationId: 'org-1',
            name: 'Internal docs',
            baseUrl: 'https://mcp.example.com',
            authType: 'bearer_token',
            auth: 'encrypted-auth',
            headers: 'encrypted-headers',
        };
        const dto = {
            name: 'Internal docs',
            baseUrl: 'https://mcp.example.com',
            authType: 'bearer_token',
            protocol: 'http',
        } as any;

        it('leave out the stored credential and header columns on create', async () => {
            const service = serviceWith({
                createIntegration: jest.fn().mockResolvedValue(savedRow),
            });

            const created = await service.createIntegration('org-1', 'custom', dto);

            expect(created).not.toHaveProperty('auth');
            expect(created).not.toHaveProperty('headers');
            expect(created).toMatchObject({ id: 'int-1', name: 'Internal docs' });
        });

        it('leave out the stored credential and header columns on edit', async () => {
            const service = serviceWith({
                editIntegration: jest.fn().mockResolvedValue(savedRow),
            });

            const edited = await service.editIntegration(
                'org-1',
                'custom',
                'int-1',
                dto,
            );

            expect(edited).not.toHaveProperty('auth');
            expect(edited).not.toHaveProperty('headers');
            expect(edited).toMatchObject({ id: 'int-1' });
        });
    });

    it('returns null for an integration that does not exist', async () => {
        const service = serviceWith({
            findOne: jest.fn().mockResolvedValue(null),
        });

        expect(await service.getCustomIntegration('org-1', 'x')).toBeNull();
    });
});
