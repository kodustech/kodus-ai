import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';

import { SHARED_CONFIG_VALIDATION } from './shared-config.validation';

/**
 * @nestjs/config 12 validates the environment through Standard Schema. Joi's
 * options moved under `validationOptions.libraryOptions`; left at the top
 * level they are ignored without a warning. These boot ConfigModule with the
 * app's schema and options, with no env file, and read what it serves.
 */
describe('SharedConfigModule validation', () => {
    const saved = { ...process.env };

    afterEach(() => {
        process.env = { ...saved };
    });

    const boot = async (env: Record<string, string | undefined>) => {
        for (const [key, value] of Object.entries(env)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        const moduleRef = await Test.createTestingModule({
            imports: [
                ConfigModule.forRoot({
                    ignoreEnvFile: true,
                    ...SHARED_CONFIG_VALIDATION,
                }),
            ],
        }).compile();
        return moduleRef.get(ConfigService);
    };

    it('serves the converted values and the schema defaults', async () => {
        const config = await boot({
            API_PORT: '3001',
            API_HOST: undefined,
            API_RATE_MAX_REQUEST: undefined,
        });

        expect(config.get('API_PORT')).toBe(3001);
        expect(config.get('API_HOST')).toBe('localhost');
        expect(config.get('API_RATE_MAX_REQUEST')).toBe(100);
    });

    it('keeps variables the schema does not declare', async () => {
        const config = await boot({
            API_PORT: '3001',
            SOME_UNDECLARED_FLAG: 'on',
        });

        expect(config.get('SOME_UNDECLARED_FLAG')).toBe('on');
    });

    it('lists every invalid variable in one error, without its value', async () => {
        await expect(
            boot({
                API_PORT: undefined,
                API_RATE_MAX_REQUEST: 'not-a-number-secret',
            }),
        ).rejects.toThrow(
            expect.objectContaining({
                message: expect.stringMatching(
                    /Config validation error:[\s\S]*API_PORT[\s\S]*API_RATE_MAX_REQUEST/,
                ),
            }),
        );
        await expect(
            boot({
                API_PORT: undefined,
                API_RATE_MAX_REQUEST: 'not-a-number-secret',
            }),
        ).rejects.toThrow(
            expect.not.objectContaining({
                message: expect.stringContaining('not-a-number-secret'),
            }),
        );
    });

    it('passes Joi its own options under libraryOptions', () => {
        expect(SHARED_CONFIG_VALIDATION.validationOptions).toEqual({
            libraryOptions: { allowUnknown: true, abortEarly: false },
        });
    });
});
