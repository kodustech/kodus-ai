import { firstNameOf, mayBeSamePerson } from './same-person';

const gabriel = {
    name: 'Gabriel Malinosqui',
    email: 'gabriel.malinosqui@acme.test',
};

describe('mayBeSamePerson', () => {
    it.each([
        ['the whole name', { name: 'Gabriel Malinosqui' }],
        ['the handle', { name: 'gabs', handle: 'gabrielmalinosqui' }],
        ['a telling last name', { name: 'malinosqui' }],
        ['both names around something', { name: 'gabriel-malinosqui-dev' }],
    ])('sees them in %s', (_, account) => {
        expect(mayBeSamePerson(gabriel, account)).toBe(true);
    });

    it('reads names without their accents', () => {
        expect(
            mayBeSamePerson(
                { name: 'João Conceição', email: 'jc@acme.test' },
                { name: 'joao.conceicao' },
            ),
        ).toBe(true);
    });

    it('is not fooled by a first name or a short last name', () => {
        expect(mayBeSamePerson(gabriel, { name: 'gabriel' })).toBe(false);
        expect(
            mayBeSamePerson(
                { name: 'Ana Lima', email: 'ana@acme.test' },
                { name: 'lima' },
            ),
        ).toBe(false);
    });
});

describe('firstNameOf', () => {
    it('comes from the email when the name is one', () => {
        expect(firstNameOf(gabriel)).toBe('gabriel');
        expect(
            firstNameOf({ name: 'bob.k@acme.test', email: 'bob.k@acme.test' }),
        ).toBe('bob');
    });
});
