import { ValidateBy, ValidationOptions, buildMessage } from 'class-validator';

/**
 * The password rule every account screen shows (sign-up, invitation,
 * email confirmation, reset): 8 or more characters, an uppercase letter, a
 * number and a symbol. A symbol is any character other than an ASCII letter,
 * a digit or whitespace, so an accented letter counts as one, as it does on
 * the screens.
 */
export function isAccountPassword(value: unknown): boolean {
    return (
        typeof value === 'string' &&
        value.length >= 8 &&
        /[A-Z]/.test(value) &&
        /\d/.test(value) &&
        /[^a-zA-Z0-9\s]/.test(value)
    );
}

export function IsAccountPassword(
    validationOptions?: ValidationOptions,
): PropertyDecorator {
    return ValidateBy(
        {
            name: 'isAccountPassword',
            validator: {
                validate: (value): boolean => isAccountPassword(value),
                defaultMessage: buildMessage(
                    (eachPrefix) =>
                        eachPrefix + '$property is not strong enough',
                    validationOptions,
                ),
            },
        },
        validationOptions,
    );
}
