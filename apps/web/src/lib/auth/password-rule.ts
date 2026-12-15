/**
 * The account password rule, the same one the API applies (sign-up,
 * invitation, email confirmation, reset): an uppercase letter, a number and
 * a symbol, 8 or more characters checked by the form. A symbol is any
 * character other than an ASCII letter, a digit or whitespace, so an
 * accented letter counts as one.
 */
export const PASSWORD_SYMBOL = /[^a-zA-Z0-9\s]/;

export const PASSWORD_PATTERN = /^(?=.*[A-Z])(?=.*\d)(?=.*[^a-zA-Z0-9\s]).+$/;
