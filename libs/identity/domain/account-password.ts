/**
 * The account password rule, shared by the API (sign-up, invitation, email
 * confirmation, reset) and the screens that set a password: 8 or more
 * characters, an uppercase letter, a number and a symbol. A symbol is any
 * character other than an ASCII letter, a digit or whitespace, so an
 * accented letter counts as one.
 *
 * The web build copies this file alone (docker/Dockerfile.web): it imports
 * nothing.
 */
export const ACCOUNT_PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_UPPERCASE = /[A-Z]/;
export const PASSWORD_NUMBER = /\d/;
export const PASSWORD_SYMBOL = /[^a-zA-Z0-9\s]/;

export function isAccountPassword(value: unknown): boolean {
    return (
        typeof value === 'string' &&
        value.length >= ACCOUNT_PASSWORD_MIN_LENGTH &&
        PASSWORD_UPPERCASE.test(value) &&
        PASSWORD_NUMBER.test(value) &&
        PASSWORD_SYMBOL.test(value)
    );
}
