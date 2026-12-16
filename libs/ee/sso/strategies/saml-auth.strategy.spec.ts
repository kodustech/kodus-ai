import { inflateRawSync } from 'zlib';

import { SAML } from '@node-saml/node-saml';

import {
    SSOConnectionTestSessionStatus,
    SSOProtocol,
} from '@libs/ee/sso/domain/interfaces/ssoConfig.interface';

import { SamlStrategy } from './saml-auth.strategy';

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

const providerConfig = {
    entryPoint: 'https://idp.example.com/saml2',
    idpIssuer: 'https://idp.example.com/',
    cert: 'MIIBdummycertificate',
    identifierFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
};

/** Resolves the options the strategy hands node-saml for one request. */
function resolveSamlOptions(
    strategy: SamlStrategy,
    req: unknown,
): Promise<Record<string, unknown>> {
    const options = (strategy as any)._options;
    return new Promise((resolve, reject) =>
        options.getSamlOptions(req, (err: Error | null, samlOptions: any) =>
            err ? reject(err) : resolve({ ...options, ...samlOptions }),
        ),
    );
}

/** The AuthnRequest XML node-saml would redirect the browser with. */
async function authnRequestXml(samlOptions: any): Promise<string> {
    const url = await new SAML(samlOptions).getAuthorizeUrlAsync(
        '',
        undefined,
        {},
    );
    const encoded = new URL(url).searchParams.get('SAMLRequest');
    return inflateRawSync(Buffer.from(encoded, 'base64')).toString('utf8');
}

describe('SamlStrategy SAML options', () => {
    let originalApiUrl: string | undefined;
    let ssoConfigService: { findOne: jest.Mock };
    let ssoTestSessionService: { getSession: jest.Mock };
    let strategy: SamlStrategy;

    beforeEach(() => {
        originalApiUrl = process.env.API_URL;
        process.env.API_URL = 'https://api.example.com';

        ssoConfigService = {
            findOne: jest.fn().mockResolvedValue({
                active: true,
                providerConfig,
            }),
        };
        ssoTestSessionService = {
            getSession: jest.fn().mockResolvedValue({
                organizationId: ORGANIZATION_ID,
                protocol: SSOProtocol.SAML,
                status: SSOConnectionTestSessionStatus.PENDING,
                providerConfig,
            }),
        };

        strategy = new SamlStrategy(
            ssoConfigService as any,
            ssoTestSessionService as any,
        );
    });

    afterEach(() => {
        if (originalApiUrl === undefined) {
            delete process.env.API_URL;
        } else {
            process.env.API_URL = originalApiUrl;
        }
    });

    it.each([
        [
            'a sign-in with the saved config',
            {
                params: { organizationId: ORGANIZATION_ID },
                query: {},
                body: {},
            },
        ],
        [
            'a connection test',
            {
                params: { organizationId: ORGANIZATION_ID },
                query: { RelayState: 'test-session-id' },
                body: {},
            },
        ],
    ])('leaves the sign-in method to the IdP for %s', async (_label, req) => {
        const samlOptions = await resolveSamlOptions(strategy, req);

        expect(samlOptions.disableRequestedAuthnContext).toBe(true);

        const xml = await authnRequestXml(samlOptions);
        expect(xml).toContain('<samlp:AuthnRequest');
        expect(xml).not.toContain('RequestedAuthnContext');
        expect(xml).not.toContain('PasswordProtectedTransport');
    });

    it('uses the test session config only for a matching connection test', async () => {
        await resolveSamlOptions(strategy, {
            params: { organizationId: ORGANIZATION_ID },
            query: { RelayState: 'test-session-id' },
            body: {},
        });

        expect(ssoTestSessionService.getSession).toHaveBeenCalledWith(
            'test-session-id',
        );
        expect(ssoConfigService.findOne).not.toHaveBeenCalled();
    });
});
