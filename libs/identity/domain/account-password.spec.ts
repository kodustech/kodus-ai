import { isAccountPassword, PASSWORD_SYMBOL } from './account-password';

describe('account password rule', () => {
    it.each([
        'Ação2026',
        'Senhaé12',
        'Ação2026!',
        'ABCDEF1!',
        'Str0ngP@ssw0rd!',
        'Ação2026\n',
        'Ação\n2026',
    ])('takes %j', (password) => {
        expect(isAccountPassword(password)).toBe(true);
    });

    it.each(['Senha123', 'Senha12 x', 'senha12!', 'Senhaaa!', 'Sen1!'])(
        'refuses %j',
        (password) => {
            expect(isAccountPassword(password)).toBe(false);
        },
    );

    it('does not count whitespace as the symbol', () => {
        expect(PASSWORD_SYMBOL.test('Senha12 x\n')).toBe(false);
    });

    it('refuses what is not a string', () => {
        expect(isAccountPassword(undefined)).toBe(false);
        expect(isAccountPassword(['Ação2026!'])).toBe(false);
    });
});
