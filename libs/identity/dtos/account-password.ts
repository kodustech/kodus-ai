import { ValidateBy, ValidationOptions, buildMessage } from 'class-validator';

import { isAccountPassword } from '../domain/account-password';

/** The account password rule (`libs/identity/domain/account-password.ts`). */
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
