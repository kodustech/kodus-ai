import type { ConfigModuleOptions } from '@nestjs/config';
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
    // @nestjs/config 12: Joi's options go under `libraryOptions`.
    validationOptions: {
        libraryOptions: {
            allowUnknown: true,
            abortEarly: true,
        },
    },
};
