import { ConfigModuleOptions } from '@nestjs/config/dist/interfaces';
import * as Joi from 'joi';
import { environmentConfigLoader } from './loaders/environment.loader';
import { configSchema } from './schemas/config.schema';
import { serverConfigLoader } from './loaders/server.loader';

export const configOptions: ConfigModuleOptions = {
    cache: true,
    isGlobal: true,
    load: [serverConfigLoader, environmentConfigLoader],
    validationSchema: Joi.object().keys({
        ...configSchema.keys,
    }),
    // @nestjs/config 12 validates through Standard Schema: Joi's own
    // options now go under `libraryOptions` (top-level keys are ignored).
    validationOptions: {
        libraryOptions: {
            allowUnknown: true,
            abortEarly: true,
        },
    },
};
