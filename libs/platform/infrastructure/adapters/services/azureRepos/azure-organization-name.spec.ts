import {
    assertAzureOrganizationName,
    isAzureOrganizationName,
} from './azure-organization-name';

describe('Azure DevOps organization name', () => {
    it.each(['acme', 'Acme-Corp', 'acme_1', 'a', 'acme.dev', '9lives'])(
        'accepts %s',
        (name) => {
            expect(isAzureOrganizationName(name)).toBe(true);
            expect(assertAzureOrganizationName(name)).toBe(name);
        },
    );

    it.each([
        'acme/../other',
        'acme/other',
        'acme\\other',
        'acme?x=1',
        'acme#x',
        'user@acme',
        'acme:443',
        'acme%2f..%2fother',
        'acme..other',
        '.acme',
        '-acme',
        ' acme',
        'acme ',
        '',
        undefined,
        null,
        ['acme'],
        { name: 'acme' },
    ])('refuses %p', (name) => {
        expect(isAzureOrganizationName(name)).toBe(false);
        expect(() => assertAzureOrganizationName(name)).toThrow(
            'Not an Azure DevOps organization name.',
        );
    });
});
