import { ValidateBy, ValidationOptions } from 'class-validator';

import {
    ORGANIZATION_NAME_MESSAGES,
    organizationNameProblem,
} from '../domain/organization/organization-name';

/** The rename rule (`libs/organization/domain/organization/organization-name.ts`). */
export function IsOrganizationName(
    validationOptions?: ValidationOptions,
): PropertyDecorator {
    return ValidateBy(
        {
            name: 'isOrganizationName',
            validator: {
                validate: (value): boolean =>
                    organizationNameProblem(value) === null,
                defaultMessage: (args) =>
                    ORGANIZATION_NAME_MESSAGES[
                        organizationNameProblem(args?.value) ?? 'required'
                    ],
            },
        },
        validationOptions,
    );
}
