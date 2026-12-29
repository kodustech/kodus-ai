import { ValidateBy, ValidationOptions, buildMessage } from 'class-validator';

import { isSimpleEmailFormat } from '../domain/email-address';

/**
 * Standard email format rule (`libs/identity/domain/email-address.ts`):
 * rejects addresses with quotes, whitespace, or multiple `@` signs.
 */
export function IsSimpleEmailFormat(
    validationOptions?: ValidationOptions,
): PropertyDecorator {
    return ValidateBy(
        {
            name: 'isSimpleEmailFormat',
            validator: {
                validate: (value): boolean =>
                    typeof value === 'string' &&
                    value === value.trim() &&
                    isSimpleEmailFormat(value),
                defaultMessage: buildMessage(
                    (eachPrefix) =>
                        eachPrefix + '$property must be a valid email address',
                    validationOptions,
                ),
            },
        },
        validationOptions,
    );
}
