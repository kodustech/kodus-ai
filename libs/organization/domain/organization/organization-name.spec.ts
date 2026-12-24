import {
    normalizeOrganizationName,
    organizationNameProblem,
} from './organization-name';

describe('organizationNameProblem', () => {
    it.each(['R10', 'Acme', 'Acme Inc.', '3M', 'Société Générale', '株式会社'])(
        'accepts %j',
        (name) => {
            expect(organizationNameProblem(name)).toBeNull();
        },
    );

    it.each([
        ['', 'required'],
        ['   ', 'required'],
        [undefined, 'required'],
        [42, 'required'],
        ['123456', 'no_letter'],
        [' 123 456 ', 'no_letter'],
        ['a'.repeat(101), 'too_long'],
    ])('rejects %j as %s', (name, problem) => {
        expect(organizationNameProblem(name)).toBe(problem);
    });

    it('measures the length after trimming', () => {
        expect(organizationNameProblem(` ${'a'.repeat(100)} `)).toBeNull();
    });

    it('trims the name it saves', () => {
        expect(normalizeOrganizationName('  R10 ')).toBe('R10');
    });
});
