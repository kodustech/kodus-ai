import { extractEmailDomain, isSimpleEmailFormat } from './email-address';

describe('email address helpers', () => {
    describe('isSimpleEmailFormat', () => {
        it.each([
            'jane@example.com',
            'jane.doe+tag@sub.corp.co.uk',
            'user_name-1@acme-labs.io',
            '  jane.doe@example.com  ',
        ])('accepts %j', (email) => {
            expect(isSimpleEmailFormat(email)).toBe(true);
        });

        it.each([
            '',
            '   ',
            'not-an-email',
            '@example.com',
            'jane@',
            'jane@localhost',
            'jane doe@example.com',
            'jane@ex ample.com',
            '"jane"@example.com',
            'a"b@example.com',
            'a@b@example.com',
            undefined,
            null,
            123,
            { email: 'jane@example.com' },
        ])('rejects %j', (email) => {
            expect(isSimpleEmailFormat(email)).toBe(false);
        });
    });

    describe('extractEmailDomain', () => {
        it.each([
            ['jane@example.com', 'example.com'],
            ['jane.doe+tag@sub.corp.co.uk', 'sub.corp.co.uk'],
            ['  Admin@ACME.IO  ', 'acme.io'],
            ['user_name-1@acme-labs.io', 'acme-labs.io'],
        ])('extracts lowercase domain from %j', (email, expected) => {
            expect(extractEmailDomain(email)).toBe(expected);
        });

        it.each([
            '',
            '   ',
            'not-an-email',
            '@example.com',
            'jane@',
            'jane doe@example.com',
            'jane@ex ample.com',
            'jane\t@example.com',
            '"jane"@example.com',
            'a"b@example.com',
            'a@b@example.com',
            undefined,
            null,
            42,
        ])('returns null for %j', (email) => {
            expect(extractEmailDomain(email)).toBeNull();
        });
    });
});
