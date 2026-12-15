import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { Inject, Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { NEST_APP_OPTIONS } from '@libs/core/infrastructure/nest/nest-app-options';

/**
 * Builds the dependency graph of each Nest entry point in preview mode:
 * Nest resolves every constructor dependency of every provider, controller
 * and enhancer (a missing one throws "Nest can't resolve dependencies of
 * ...") but instantiates nothing, so no database, broker or HTTP server is
 * touched.
 *
 * Runs from an empty directory, so ConfigModule finds no env file, with only
 * the variables the env schema requires.
 */
describe('Nest dependency graph (preview, no infrastructure)', () => {
    const cwd = process.cwd();
    const env = { ...process.env };

    beforeAll(() => {
        process.chdir(mkdtempSync(join(tmpdir(), 'kodus-di-graph-')));
        process.env.API_PORT = '3001';
        process.env.API_WEBHOOKS_PORT = '3332';
        process.env.API_RABBITMQ_ENABLED = 'false';
    });

    afterAll(() => {
        process.chdir(cwd);
        process.env = env;
    });

    const resolves = async (load: () => Promise<unknown>) => {
        const module = await load();
        const app = await NestFactory.createApplicationContext(
            module as never,
            {
                ...NEST_APP_OPTIONS,
                preview: true,
                abortOnError: false,
                logger: ['error'],
            },
        );
        await app.close();
    };

    it('resolves the API graph', async () => {
        await resolves(async () => (await import('./api.module')).ApiModule);
    }, 600_000);

    it('resolves the webhooks graph', async () => {
        await resolves(
            async () =>
                (
                    await import('../../webhooks/src/modules/webhook-handler.module')
                ).WebhookHandlerModule,
        );
    }, 600_000);

    it.each(['code-review', 'analytics', 'security-scan'])(
        'resolves the worker graph for WORKER_ROLE=%s',
        async (role) => {
            process.env.WORKER_ROLE = role;
            await resolves(async () =>
                (
                    await import('../../worker/src/worker.module')
                ).WorkerModule.forRoot(),
            );
        },
        600_000,
    );

    // Preview mode must still fail on a missing dependency, or the cases
    // above prove nothing.
    it('fails on a provider whose dependency is missing', async () => {
        @Injectable()
        class NeedsMissing {
            constructor(@Inject('MISSING_TOKEN') readonly missing: unknown) {}
        }
        @Module({ providers: [NeedsMissing] })
        class BrokenModule {}

        await expect(resolves(async () => BrokenModule)).rejects.toThrow(
            /can't resolve dependencies of the NeedsMissing/,
        );
    });
});
