import * as Joi from 'joi';

import { configSchema } from '@libs/core/infrastructure/config/schemas/config.schema';
import { databaseSchema } from '@libs/core/infrastructure/config/schemas/database.schema';

/**
 * How the environment is validated. @nestjs/config 12 validates through
 * Standard Schema: Joi's own options go under `libraryOptions`, and options
 * left at the top level are ignored without a warning.
 *
 * `abortEarly: false` lists every missing or invalid variable at once, so a
 * self-hosted install is fixed in one pass instead of one restart per
 * variable. Values are left out of the messages by @nestjs/config.
 */
export const SHARED_CONFIG_VALIDATION = {
    validationSchema: Joi.object({})
        .concat(configSchema)
        .concat(databaseSchema),
    validationOptions: {
        libraryOptions: {
            allowUnknown: true,
            abortEarly: false,
        },
    },
};
