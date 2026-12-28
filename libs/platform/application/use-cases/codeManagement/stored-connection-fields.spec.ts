import { storedConnectionFields } from './stored-connection-fields';

describe('storedConnectionFields', () => {
    const azure = {
        platform: 'AZURE_REPOS',
        authIntegration: {
            authDetails: {
                orgName: 'acme',
                orgUrl: 'https://dev.azure.com/acme',
                token: 'stored-canary-secret',
                authMode: 'token',
            },
        },
    };

    it('returns only the bound fields it fills from the stored credential', () => {
        expect(
            storedConnectionFields(
                {
                    integrationType: 'AZURE_REPOS',
                    authMode: 'token',
                    orgName: '',
                },
                azure,
            ),
        ).toEqual({
            orgName: 'acme',
            orgUrl: 'https://dev.azure.com/acme',
        });
    });

    it('fills nothing a request gives, nor for OAuth or another platform', () => {
        expect(
            storedConnectionFields(
                {
                    integrationType: 'AZURE_REPOS',
                    authMode: 'token',
                    orgName: 'other',
                    orgUrl: 'https://dev.azure.com/other',
                },
                azure,
            ),
        ).toEqual({});
        expect(
            storedConnectionFields(
                { integrationType: 'AZURE_REPOS', authMode: 'oauth' },
                azure,
            ),
        ).toEqual({});
        expect(
            storedConnectionFields(
                { integrationType: 'BITBUCKET', authMode: 'token' },
                azure,
            ),
        ).toEqual({});
    });
});
