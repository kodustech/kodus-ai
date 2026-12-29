import { CustomProvider } from '../providers/custom/custom.provider';
import { keepStoredHeaderValues, withoutHeaderValues } from './header-values';
import { IntegrationsService } from './integrations.service';

/**
 * A custom integration's header values are credentials like its token: the
 * screens get the header names only, and saving the edit form, which sends
 * those names back with empty values, keeps what was stored.
 */
describe('custom integration header values', () => {
    const storedHeaders = {
        'X-Tenant': 'acme',
        Authorization: 'Bearer header-secret',
    };

    describe('withoutHeaderValues', () => {
        it('keeps the names and drops every value', () => {
            expect(withoutHeaderValues(storedHeaders)).toEqual({
                'X-Tenant': '',
                Authorization: '',
            });
        });

        it.each([undefined, null])('leaves %p headers absent', (value) => {
            expect(withoutHeaderValues(value)).toBeUndefined();
        });
    });

    describe('keepStoredHeaderValues', () => {
        it('keeps the stored value of a header sent back empty', () => {
            expect(
                keepStoredHeaderValues(
                    [
                        { key: 'X-Tenant', value: '' },
                        { key: 'Authorization', value: '' },
                    ],
                    storedHeaders,
                ),
            ).toEqual([
                { key: 'X-Tenant', value: 'acme' },
                { key: 'Authorization', value: 'Bearer header-secret' },
            ]);
        });

        it('replaces a value that was typed, drops a header left out, and adds a new one as sent', () => {
            expect(
                keepStoredHeaderValues(
                    [
                        { key: 'Authorization', value: 'Bearer new' },
                        { key: 'X-New', value: '' },
                    ],
                    storedHeaders,
                ),
            ).toEqual([
                { key: 'Authorization', value: 'Bearer new' },
                { key: 'X-New', value: '' },
            ]);
        });

        it('takes no stored value from a name that differs, even only in case', () => {
            expect(
                keepStoredHeaderValues(
                    [{ key: 'authorization', value: '' }],
                    storedHeaders,
                ),
            ).toEqual([{ key: 'authorization', value: '' }]);
        });

        it('never reads an inherited property as a stored header', () => {
            expect(
                keepStoredHeaderValues([{ key: 'toString', value: '' }], {}),
            ).toEqual([{ key: 'toString', value: '' }]);
        });
    });

    describe('saving the edit form', () => {
        // Encryption is the identity here, so what is written is readable.
        const encryptionUtils = {
            encrypt: (value: string) => value,
            decrypt: (value: string) => value,
        };

        const setup = () => {
            const repository = {
                findOne: jest.fn().mockResolvedValue({
                    id: 'int-1',
                    organizationId: 'org-1',
                    baseUrl: 'https://mcp.example.com/v1',
                    headers: JSON.stringify(storedHeaders),
                }),
                update: jest.fn().mockResolvedValue(undefined),
            };
            const service = new IntegrationsService(
                repository as any,
                encryptionUtils as any,
                { deleteOAuthState: jest.fn() } as any,
            );
            jest.spyOn(service as any, 'assertServerUrl').mockResolvedValue(
                undefined,
            );
            return { service, repository };
        };

        const writtenHeaders = (repository: { update: jest.Mock }) =>
            JSON.parse(repository.update.mock.calls[0][1].headers);

        it('keeps the stored values of the headers the form sent back empty', async () => {
            const { service, repository } = setup();

            await service.editIntegration('org-1', 'int-1', {
                name: 'Internal docs',
                baseUrl: 'https://mcp.example.com',
                authType: 'none',
                headers: [
                    { key: 'X-Tenant', value: '' },
                    { key: 'Authorization', value: '' },
                ],
            } as any);

            expect(repository.update).toHaveBeenCalledWith(
                { id: 'int-1', organizationId: 'org-1' },
                expect.anything(),
            );
            expect(writtenHeaders(repository)).toEqual(storedHeaders);
        });

        it('keeps no stored value when the edit points at another server', async () => {
            const { service, repository } = setup();

            await service.editIntegration('org-1', 'int-1', {
                name: 'Internal docs',
                baseUrl: 'https://other.example.net',
                authType: 'none',
                headers: [
                    { key: 'X-Tenant', value: '' },
                    { key: 'Authorization', value: '' },
                ],
            } as any);

            expect(writtenHeaders(repository)).toEqual({
                'X-Tenant': '',
                Authorization: '',
            });
        });

        it('writes a value that was typed and drops a header that was removed', async () => {
            const { service, repository } = setup();

            await service.editIntegration('org-1', 'int-1', {
                name: 'Internal docs',
                baseUrl: 'https://mcp.example.com',
                authType: 'none',
                headers: [{ key: 'X-Tenant', value: 'globex' }],
            } as any);

            expect(writtenHeaders(repository)).toEqual({ 'X-Tenant': 'globex' });
        });
    });

    describe('the provider screens', () => {
        const integration = {
            id: 'int-1',
            name: 'Internal docs',
            authType: 'none',
            baseUrl: 'https://mcp.example.com',
            headers: storedHeaders,
            active: true,
        };

        const provider = () => {
            const instance = Object.create(CustomProvider.prototype);
            Object.assign(instance, {
                integrationsService: {
                    find: jest.fn().mockResolvedValue([integration]),
                    getIntegrationById: jest.fn().mockResolvedValue(integration),
                },
                integrationOAuthService: { getOAuthStatus: jest.fn() },
            });
            return instance as CustomProvider;
        };

        it('list the integrations with header names only', async () => {
            const [listed] = await provider().getIntegrations(undefined, undefined, {
                organizationId: 'org-1',
            });

            expect(listed.headers).toEqual({ 'X-Tenant': '', Authorization: '' });
            expect(JSON.stringify(listed)).not.toMatch(/secret|acme/);
        });

        it('return one integration with header names only', async () => {
            const one = await provider().getIntegration('int-1', 'org-1');

            expect(one.headers).toEqual({ 'X-Tenant': '', Authorization: '' });
            expect(JSON.stringify(one)).not.toMatch(/secret|acme/);
        });
    });
});
