import { BadRequestException } from '@nestjs/common';
import { decrypt, encrypt } from '@libs/common/utils/crypto';
import { OrganizationParametersKey } from '@libs/core/domain/enums';
import { resolveByokSlot } from './byok-credentials.util';
import { FindByKeyOrganizationParametersUseCase } from './find-by-key.use-case';
import { CreateOrUpdateOrganizationParametersUseCase } from './create-or-update.use-case';

const orgAndTeam = { organizationId: 'org-1', teamId: 'team-1' } as any;

describe('BYOK customHeaders — encryption, masking, partial edits, and decryption (issue #3266)', () => {
    it('FindByKey masks every customHeaders value and strips them on managed credentials', async () => {
        const plainSession = 'secret-session-value-12345';
        const cipherSession = encrypt(plainSession);
        const organizationParametersService = {
            findByKey: jest.fn().mockResolvedValue({
                uuid: 'param-1',
                configKey: OrganizationParametersKey.BYOK_CONFIG,
                configValue: {
                    version: 2,
                    credentials: [
                        {
                            id: 'cred-1',
                            provider: 'openai_compatible',
                            apiKey: encrypt('sk-test-123456'),
                            settings: {
                                baseURL: 'https://gw.example.com/v1',
                                customHeaders: {
                                    'CommandCode-Session-Id': cipherSession,
                                    'X-Short': encrypt('abc'),
                                },
                            },
                        },
                        {
                            id: 'cred-managed',
                            provider: 'openai',
                            managed: true,
                            settings: {
                                customHeaders: {
                                    'X-Secret': cipherSession,
                                },
                            },
                        },
                    ],
                    models: [],
                },
                organization: { uuid: 'org-1' },
            }),
        };

        const uc = new FindByKeyOrganizationParametersUseCase(
            organizationParametersService as any,
        );
        const res = await uc.execute(
            OrganizationParametersKey.BYOK_CONFIG,
            orgAndTeam,
        );
        const creds = (res?.configValue as any).credentials;

        expect(creds[0].settings.customHeaders['CommandCode-Session-Id']).toBe(
            'se...345',
        );
        expect(creds[0].settings.customHeaders['X-Short']).toBe('••••');
        expect(
            creds[0].settings.customHeaders['CommandCode-Session-Id'],
        ).not.toContain(plainSession);
        expect(creds[1].settings.customHeaders).toBeUndefined();
    });

    it('resolveByokSlot decrypts customHeaders server-side', async () => {
        const service = {
            findByKey: jest.fn().mockResolvedValue({
                configValue: {
                    version: 2,
                    credentials: [
                        {
                            id: 'cred-1',
                            provider: 'openai_compatible',
                            apiKey: encrypt('sk-test'),
                            settings: {
                                baseURL: 'https://gw.example.com/v1',
                                customHeaders: {
                                    'CommandCode-Session-Id':
                                        encrypt('{{session_id}}'),
                                    'X-Tenant': encrypt('acme'),
                                },
                            },
                        },
                    ],
                    models: [],
                },
            }),
        } as any;

        const slot = await resolveByokSlot(
            service,
            'openai_compatible',
            orgAndTeam,
            'cred-1',
        );

        expect(slot?.customHeaders).toEqual({
            'CommandCode-Session-Id': '{{session_id}}',
            'X-Tenant': 'acme',
        });
    });

    it('encryptOrKeepCustomHeaders encrypts new values, preserves ciphertext on mask/omission, deletes on removal, and rejects invalid/blocked headers', () => {
        const uc = Object.create(
            CreateOrUpdateOrganizationParametersUseCase.prototype,
        ) as any;

        const existingCipher = encrypt('stored-secret-token');

        // Encrypt new headers
        const encrypted = uc.encryptOrKeepCustomHeaders(
            {
                'CommandCode-Session-Id': '{{session_id}}',
                'X-Tenant': 'acme-corp',
            },
            undefined,
        );
        expect(decrypt(encrypted['CommandCode-Session-Id'])).toBe(
            '{{session_id}}',
        );
        expect(decrypt(encrypted['X-Tenant'])).toBe('acme-corp');

        // Preserve ciphertext on bullet mask and dotted mask
        const kept = uc.encryptOrKeepCustomHeaders(
            {
                'CommandCode-Session-Id': '••••',
                'X-New': 'fresh-value',
            },
            { 'CommandCode-Session-Id': existingCipher },
        );
        expect(kept['CommandCode-Session-Id']).toBe(existingCipher);
        expect(decrypt(kept['X-New'])).toBe('fresh-value');

        const keptDotted = uc.encryptOrKeepCustomHeaders(
            { 'CommandCode-Session-Id': 'st...ken' },
            { 'CommandCode-Session-Id': existingCipher },
        );
        expect(keptDotted['CommandCode-Session-Id']).toBe(existingCipher);

        // Omit field => preserve entire map
        expect(
            uc.encryptOrKeepCustomHeaders(undefined, {
                'CommandCode-Session-Id': existingCipher,
            }),
        ).toEqual({ 'CommandCode-Session-Id': existingCipher });

        // Explicitly deleted header => removed; null or {} clears all
        expect(
            uc.encryptOrKeepCustomHeaders(
                { 'X-Only': 'one' },
                {
                    'CommandCode-Session-Id': existingCipher,
                    'X-Only': encrypt('old'),
                },
            ),
        ).not.toHaveProperty('CommandCode-Session-Id');
        expect(
            uc.encryptOrKeepCustomHeaders(null, {
                'CommandCode-Session-Id': existingCipher,
            }),
        ).toBeUndefined();
        expect(
            uc.encryptOrKeepCustomHeaders(
                {},
                { 'CommandCode-Session-Id': existingCipher },
            ),
        ).toBeUndefined();

        // Reject blocked header & CRLF without echoing secret value
        expect(() =>
            uc.encryptOrKeepCustomHeaders(
                { Authorization: 'Bearer super-secret' },
                undefined,
            ),
        ).toThrow(BadRequestException);
        expect(() =>
            uc.encryptOrKeepCustomHeaders(
                { 'X-Test': 'val\r\nInjected: 1' },
                undefined,
            ),
        ).toThrow(BadRequestException);

        // Enforce 4096-byte combined limit across preserved encrypted + new values
        const bigExisting = encrypt('a'.repeat(1000));
        expect(() =>
            uc.encryptOrKeepCustomHeaders(
                {
                    'X-1': '••••',
                    'X-2': '••••',
                    'X-3': '••••',
                    'X-4': '••••',
                    'X-5': 'b'.repeat(200),
                },
                {
                    'X-1': bigExisting,
                    'X-2': bigExisting,
                    'X-3': bigExisting,
                    'X-4': bigExisting,
                },
            ),
        ).toThrow(BadRequestException);
    });
});
