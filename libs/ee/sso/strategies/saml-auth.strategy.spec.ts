import { inflateRawSync } from 'zlib';

import { SAML } from '@node-saml/node-saml';

import {
    SSOConnectionTestSessionStatus,
    SSOProtocol,
} from '@libs/ee/sso/domain/interfaces/ssoConfig.interface';

import { mapSSOError } from '../utils/sso-error.util';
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
            findOne: jest.fn().mockResolvedValue({ active: true, providerConfig }),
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
            { useOnce: jest.fn() } as any,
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

const ORG = '6f1c1d3e-2b7a-4c55-9a0e-3d2f4b5a6c7d';

const profile = (id?: string) => ({
    email: 'member@example.com',
    getAssertion: () => ({
        Assertion: {
            $: id ? { ID: id } : {},
            Conditions: [{ $: { NotOnOrAfter: '2030-01-01T10:01:00.000Z' } }],
        },
    }),
});

/** An in-memory ledger with the same contract as the Postgres one. */
const memoryLedger = () => {
    const seen = new Set<string>();
    return {
        useOnce: jest.fn(
            async (organizationId: string, use: { assertionId: string }) => {
                const key = `${organizationId}|${use.assertionId}`;
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            },
        ),
    };
};

describe('SamlStrategy.validate: an assertion signs in once', () => {
    const build = (ledger = memoryLedger()) => ({
        ledger,
        strategy: new SamlStrategy({} as any, {} as any, ledger as any),
    });
    const req = (organizationId = ORG) =>
        ({ params: { organizationId } }) as any;

    it('signs in the first time an assertion is presented', async () => {
        const { strategy, ledger } = build();

        await expect(strategy.validate(req(), profile('_a1'))).resolves.toEqual(
            {
                email: 'member@example.com',
                firstName: '',
                lastName: '',
                organizationId: ORG,
            },
        );
        expect(ledger.useOnce).toHaveBeenCalledWith(
            ORG,
            expect.objectContaining({ assertionId: '_a1' }),
        );
    });

    it('refuses the same assertion presented again, as an assertion that cannot be validated', async () => {
        const { strategy } = build();
        await strategy.validate(req(), profile('_a1'));

        const replay = strategy.validate(req(), profile('_a1'));

        await expect(replay).rejects.toThrow('SAML assertion was already used');
        expect(mapSSOError(await replay.catch((e) => e)).reasonCode).toBe(
            'sso-invalid-assertion',
        );
    });

    it('still signs in a new assertion of the same account', async () => {
        const { strategy } = build();
        await strategy.validate(req(), profile('_a1'));

        await expect(
            strategy.validate(req(), profile('_a2')),
        ).resolves.toMatchObject({ email: 'member@example.com' });
    });

    it('refuses an assertion without an ID, and records nothing', async () => {
        const { strategy, ledger } = build();

        await expect(strategy.validate(req(), profile())).rejects.toThrow(
            'SAML assertion has no ID',
        );
        expect(ledger.useOnce).not.toHaveBeenCalled();
    });

    it('refuses when the record cannot be written, instead of signing in', async () => {
        const ledger = {
            useOnce: jest.fn().mockRejectedValue(new Error('connection lost')),
        };
        const { strategy } = build(ledger as any);

        await expect(strategy.validate(req(), profile('_a1'))).rejects.toThrow(
            'connection lost',
        );
    });

    it('records nothing for an assertion without a usable email', async () => {
        const { strategy, ledger } = build();

        await expect(
            strategy.validate(req(), {
                ...profile('_a1'),
                email: 'not-an-email',
            }),
        ).rejects.toThrow('Invalid email in SAML assertion');
        expect(ledger.useOnce).not.toHaveBeenCalled();
    });
});
