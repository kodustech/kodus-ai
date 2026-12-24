import { createHmac } from 'crypto';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import {
    AZURE_TOKEN_NOT_ISSUED,
    azureWebhookToken,
    deriveWebhookSecret,
    readAzureWebhookSignature,
    readWebhookSignature,
    verifyWebhookSignature,
    webhookSecretUpgradePolicy,
    webhookSignaturePolicy,
    webhookVersionOf,
} from './webhookSignature';

/**
 * Each provider is simulated the way its documentation says it signs: the
 * secret we registered on the hook, over the exact bytes it sends.
 */
describe('webhook signatures', () => {
    const ROOT = 'root-webhook-token';
    const previous = process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN;
    const body = Buffer.from('{"action":"opened","número":1}');

    beforeAll(() => {
        process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN = ROOT;
    });
    afterAll(() => {
        process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN = previous;
    });

    const sign = (secret: string, bytes: Buffer = body) =>
        createHmac('sha256', secret).update(bytes).digest('hex');

    // The same repository id on two servers is two repositories.
    const repoA = { platformType: PlatformType.GITLAB, repositoryId: '5' };
    const repoB = {
        platformType: PlatformType.GITLAB,
        host: 'https://gitlab.example.com',
        repositoryId: '5',
    };

    it('makes repository secrets and Azure tokens with a key other than the GitHub App one', () => {
        const secret = deriveWebhookSecret(repoB);
        const message = Buffer.from('webhook:GITLAB:gitlab.example.com:5');
        expect(
            readWebhookSignature(
                PlatformType.GITHUB,
                { 'x-hub-signature-256': `sha256=${secret}` },
                message,
            ),
        ).not.toEqual({ kind: 'github-app' });

        const token = azureWebhookToken({
            organizationName: 'acme',
            repositoryId: '7',
        });
        const [, azureSecret, tag] = token.match(/^v2\.([0-9a-f]+)\.([0-9a-f]+)$/)!;
        expect(
            readWebhookSignature(
                PlatformType.GITHUB,
                { 'x-hub-signature-256': `sha256=${tag}` },
                Buffer.from(`webhook:azure-token:${azureSecret}`),
            ),
        ).not.toEqual({ kind: 'github-app' });
    });

    it('derives one secret per repository and server, none equal to the root', () => {
        const a = deriveWebhookSecret(repoA);

        expect(a).not.toEqual(ROOT);
        expect(a).not.toEqual(deriveWebhookSecret(repoB));
        expect(a).not.toEqual(
            deriveWebhookSecret({ ...repoA, repositoryId: '6' }),
        );
        // Every integration connecting the repository shares its one webhook,
        // so they all get the same secret for it.
        expect(deriveWebhookSecret({ ...repoA })).toEqual(a);
    });

    it('treats the ways a server is written, and no host, as the same server', () => {
        const self = deriveWebhookSecret(repoB);

        expect(
            deriveWebhookSecret({ ...repoB, host: 'gitlab.example.com/' }),
        ).toEqual(self);
        expect(
            deriveWebhookSecret({
                ...repoB,
                host: 'HTTPS://GitLab.Example.com',
            }),
        ).toEqual(self);
        expect(
            deriveWebhookSecret({ ...repoA, host: 'https://gitlab.com' }),
        ).toEqual(deriveWebhookSecret(repoA));
    });

    it.each([
        [PlatformType.GITHUB, 'x-hub-signature-256', 'sha256='],
        [PlatformType.BITBUCKET, 'x-hub-signature', 'sha256='],
        [PlatformType.FORGEJO, 'x-forgejo-signature', ''],
        [PlatformType.FORGEJO, 'x-gitea-signature', ''],
        [PlatformType.FORGEJO, 'x-hub-signature-256', 'sha256='],
    ])(
        '%s: accepts a delivery signed with the repository secret (%s)',
        (platform, headerName, prefix) => {
            const scope = { platformType: platform, repositoryId: '5' };
            const secret = deriveWebhookSecret(scope);
            const signature = readWebhookSignature(
                platform,
                { [headerName]: `${prefix}${sign(secret)}` },
                body,
            );

            expect(verifyWebhookSignature(signature, scope)).toBe('valid');
            // The same repository id on another server does not open it.
            expect(
                verifyWebhookSignature(signature, {
                    ...scope,
                    host: 'https://git.other.example',
                }),
            ).toBe('invalid');
        },
    );

    it('rejects a delivery whose body was changed after signing', () => {
        const secret = deriveWebhookSecret(repoA);
        const signature = readWebhookSignature(
            PlatformType.GITHUB,
            { 'x-hub-signature-256': `sha256=${sign(secret)}` },
            Buffer.from('{"action":"opened","número":2}'),
        );

        expect(verifyWebhookSignature(signature, repoA)).toBe('invalid');
    });

    it('gitlab: accepts the repository token and nothing else', () => {
        const token = deriveWebhookSecret(repoA);

        expect(
            verifyWebhookSignature(
                readWebhookSignature(
                    PlatformType.GITLAB,
                    { 'x-gitlab-token': token },
                    body,
                ),
                repoA,
            ),
        ).toBe('valid');
        expect(
            verifyWebhookSignature(
                readWebhookSignature(
                    PlatformType.GITLAB,
                    { 'x-gitlab-token': ROOT },
                    body,
                ),
                repoA,
            ),
        ).toBe('invalid');
    });

    it('github app: a delivery signed with the app secret is valid for any repository', () => {
        const signature = readWebhookSignature(
            PlatformType.GITHUB,
            { 'x-hub-signature-256': `sha256=${sign(ROOT)}` },
            body,
        );

        expect(signature).toEqual({ kind: 'github-app' });
        expect(verifyWebhookSignature(signature, repoB)).toBe('valid');
    });

    it('a delivery without a signature is missing, not invalid', () => {
        for (const platform of [
            PlatformType.GITHUB,
            PlatformType.GITLAB,
            PlatformType.BITBUCKET,
            PlatformType.FORGEJO,
        ]) {
            const signature = readWebhookSignature(platform, {}, body);
            expect(signature).toBeNull();
            expect(verifyWebhookSignature(signature, repoA)).toBe('missing');
        }
    });

    it('a malformed signature header is invalid, never missing', () => {
        const signature = readWebhookSignature(
            PlatformType.BITBUCKET,
            { 'x-hub-signature': 'sha256=not-hex' },
            body,
        );

        expect(verifyWebhookSignature(signature, repoA)).toBe('invalid');
    });

    it('reads the integration version, defaulting to 1', () => {
        expect(webhookVersionOf(undefined)).toBe(1);
        expect(webhookVersionOf({ authToken: 'x' })).toBe(1);
        expect(webhookVersionOf({ webhookVersion: 2 })).toBe(2);
        expect(webhookVersionOf({ webhookVersion: '2' })).toBe(2);
        for (const unreadable of [0, -2, 'abc', null, Infinity]) {
            expect(webhookVersionOf({ webhookVersion: unreadable })).toBe(1);
        }
    });

    it('needs the root secret: without it nothing is derived', () => {
        delete process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN;
        try {
            expect(() => deriveWebhookSecret(repoA)).toThrow(
                'CODE_MANAGEMENT_WEBHOOK_TOKEN is required.',
            );
        } finally {
            process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN = ROOT;
        }
    });

    it('reads a server written with http, spaces or an unparseable host the same way every time', () => {
        const self = deriveWebhookSecret(repoB);

        expect(
            deriveWebhookSecret({
                ...repoB,
                host: 'http://gitlab.example.com',
            }),
        ).toEqual(self);
        expect(
            deriveWebhookSecret({ ...repoB, host: '  gitlab.example.com  ' }),
        ).toEqual(self);
        expect(deriveWebhookSecret({ ...repoB, host: 'Git Lab' })).toEqual(
            deriveWebhookSecret({ ...repoB, host: 'git lab' }),
        );
        expect(deriveWebhookSecret({ ...repoB, host: 'Git Lab' })).not.toEqual(
            self,
        );
    });

    it('reads the digest whatever its case or padding', () => {
        const scope = {
            platformType: PlatformType.BITBUCKET,
            repositoryId: '5',
        };
        const digest = sign(deriveWebhookSecret(scope));

        const signature = readWebhookSignature(
            PlatformType.BITBUCKET,
            { 'x-hub-signature': `  SHA256=${digest.toUpperCase()} ` },
            body,
        );

        expect(signature).toEqual({
            kind: 'hmac',
            digest,
            rawBody: body.toString('base64'),
        });
        expect(verifyWebhookSignature(signature, scope)).toBe('valid');
    });

    it.each([
        ['not hex', 'sha256=not-hex'],
        ['too short', `sha256=${'a'.repeat(63)}`],
        ['too long', `sha256=${'a'.repeat(65)}`],
        ['junk before', `xx${'a'.repeat(64)}`],
        ['junk after', `${'a'.repeat(64)}xx`],
    ])('keeps no digest from a header that is %s', (_label, value) => {
        expect(
            readWebhookSignature(
                PlatformType.BITBUCKET,
                { 'x-hub-signature': value },
                body,
            ),
        ).toEqual({
            kind: 'hmac',
            digest: '',
            rawBody: body.toString('base64'),
        });
    });

    it('only GitHub deliveries can be the GitHub App', () => {
        // A Bitbucket or Forgejo hook is never set with the root secret, so
        // one signed with it is not trusted for every repository.
        for (const [platform, headerName] of [
            [PlatformType.BITBUCKET, 'x-hub-signature'],
            [PlatformType.FORGEJO, 'x-forgejo-signature'],
        ] as const) {
            const signature = readWebhookSignature(
                platform,
                { [headerName]: `sha256=${sign(ROOT)}` },
                body,
            );

            expect(signature).toMatchObject({ kind: 'hmac' });
            expect(
                verifyWebhookSignature(signature, {
                    platformType: platform,
                    repositoryId: '5',
                }),
            ).toBe('invalid');
        }
    });

    it('a signature it cannot use is invalid, without throwing', () => {
        expect(
            verifyWebhookSignature(
                { kind: 'hmac', digest: 'a'.repeat(64) } as any,
                repoA,
            ),
        ).toBe('invalid');
        expect(verifyWebhookSignature({ kind: 'unknown' } as any, repoA)).toBe(
            'invalid',
        );
        expect(
            readWebhookSignature(
                PlatformType.AZURE_REPOS,
                { 'x-hub-signature': 'x' },
                body,
            ),
        ).toBeNull();
    });

    it.each([
        ['CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED', () => webhookSignaturePolicy.enforced],
        ['CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE', () => webhookSecretUpgradePolicy.enabled],
    ])(
        '%s is on unless it says false, read on every delivery',
        (name, read) => {
            const previous = process.env[name];
            try {
                delete process.env[name];
                expect(read()).toBe(true);
                for (const on of ['', 'true', ' True ', '1', 'yes']) {
                    process.env[name] = on;
                    expect({ value: on, on: read() }).toEqual({ value: on, on: true });
                }
                for (const off of ['false', ' False ', 'FALSE']) {
                    process.env[name] = off;
                    expect({ value: off, on: read() }).toEqual({ value: off, on: false });
                }
            } finally {
                if (previous === undefined) {
                    delete process.env[name];
                } else {
                    process.env[name] = previous;
                }
            }
        },
    );

    describe('the Azure DevOps subscription token', () => {
        const scope = { organizationName: 'acme', repositoryId: 'repo-1' };

        it("reads the repository's secret from a token issued here", () => {
            const read = readAzureWebhookSignature(azureWebhookToken(scope));

            expect(read).toEqual({
                kind: 'token',
                token: deriveWebhookSecret({
                    platformType: PlatformType.AZURE_REPOS,
                    host: 'acme',
                    repositoryId: 'repo-1',
                }),
            });
            expect(
                verifyWebhookSignature(read as any, {
                    platformType: PlatformType.AZURE_REPOS,
                    host: 'acme',
                    repositoryId: 'repo-1',
                }),
            ).toBe('valid');
        });

        it('reads the token used before as carrying no proof of its own', () => {
            expect(readAzureWebhookSignature('a1b2:c3d4')).toBeNull();
            expect(readAzureWebhookSignature(undefined)).toBeNull();
            expect(readAzureWebhookSignature('')).toBeNull();
        });

        it.each([
            ['a made-up value', 'v2.abc123'],
            ['the prefix alone', 'v2.'],
            [
                'a made-up value with a made-up tag',
                `v2.${'a'.repeat(64)}.${'b'.repeat(64)}`,
            ],
            [
                'a secret without its tag',
                () => azureWebhookToken(scope).split('.').slice(0, 2).join('.'),
            ],
            [
                'a tag moved to another secret',
                () =>
                    `v2.${'a'.repeat(64)}.${azureWebhookToken(scope).split('.')[2]}`,
            ],
            [
                'an issued token with something appended',
                () => `${azureWebhookToken(scope)}.x`,
            ],
        ])('refuses %s with the prefix', (_name, token) => {
            expect(
                readAzureWebhookSignature(
                    typeof token === 'function' ? token() : token,
                ),
            ).toBe(AZURE_TOKEN_NOT_ISSUED);
        });

        it('scopes the secret by the organization name as written, not read as an address', () => {
            const secretOf = (organizationName: string) =>
                deriveWebhookSecret({
                    platformType: PlatformType.AZURE_REPOS,
                    host: organizationName,
                    repositoryId: 'repo-1',
                });

            for (const name of [
                'acme/../other',
                'acme/other',
                'acme?x',
                'acme#x',
                'acme:443',
                'user@acme',
            ]) {
                expect(secretOf(name)).not.toBe(secretOf('acme'));
            }
            expect(secretOf('ACME')).toBe(secretOf('acme'));
        });

        it('does not accept a token issued under another root secret', () => {
            const issuedElsewhere = (() => {
                process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN = 'another-root';
                try {
                    return azureWebhookToken(scope);
                } finally {
                    process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN = ROOT;
                }
            })();

            expect(readAzureWebhookSignature(issuedElsewhere)).toBe(
                AZURE_TOKEN_NOT_ISSUED,
            );
        });
    });
});
