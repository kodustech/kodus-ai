import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { NestFactory } from '@nestjs/core';

import { NEST_APP_OPTIONS } from '@libs/core/infrastructure/nest/nest-app-options';

/**
 * #3098: UpdateOrCreateCodeReviewParameterUseCase was registered twice, and
 * the API controllers got the copy that could not reach
 * CodeManagementService, so every label or team approval policy was refused.
 * This builds the real ApiModule graph in preview mode (nothing is
 * instantiated) and reads what Nest injects into each consumer.
 */
describe('UpdateOrCreateCodeReviewParameterUseCase wiring in the API graph', () => {
    const cwd = process.cwd();
    const env = { ...process.env };

    beforeAll(() => {
        process.chdir(mkdtempSync(join(tmpdir(), 'kodus-di-graph-')));
        process.env.API_PORT = '3001';
        process.env.API_RABBITMQ_ENABLED = 'false';
    });

    afterAll(() => {
        process.chdir(cwd);
        process.env = env;
    });

    it('has one owner, and every consumer gets it with CodeManagementService', async () => {
        const { ApiModule } = await import('../../api.module');
        const { UpdateOrCreateCodeReviewParameterUseCase } =
            await import('@libs/code-review/application/use-cases/configuration/update-or-create-code-review-parameter-use-case');
        const { CodeManagementService } =
            await import('@libs/platform/infrastructure/adapters/services/codeManagement.service');
        const { ParametersController } =
            await import('../parameters.controller');

        const app = await NestFactory.createApplicationContext(ApiModule, {
            ...NEST_APP_OPTIONS,
            preview: true,
            abortOnError: false,
            logger: ['error'],
        });
        try {
            const modules = [...(app as any).container.getModules().values()];

            const owners = modules
                .filter((m) =>
                    m.providers.has(UpdateOrCreateCodeReviewParameterUseCase),
                )
                .map((m) => m.metatype.name);
            expect(owners).toEqual(['CodeReviewConfigurationModule']);

            const consumers: Array<{ name: string; codeManagement: boolean }> =
                [];
            for (const m of modules) {
                for (const wrapper of [
                    ...m.controllers.values(),
                    ...m.providers.values(),
                ]) {
                    for (const dep of wrapper.getCtorMetadata?.() ?? []) {
                        if (
                            dep?.token !==
                            UpdateOrCreateCodeReviewParameterUseCase
                        )
                            continue;
                        consumers.push({
                            name: String(wrapper.name),
                            codeManagement: (dep.getCtorMetadata() ?? []).some(
                                (d) => d?.token === CodeManagementService,
                            ),
                        });
                    }
                }
            }
            expect(consumers.map((c) => c.name)).toContain(
                ParametersController.name,
            );
            expect(consumers.filter((c) => !c.codeManagement)).toEqual([]);
        } finally {
            await app.close();
        }
    }, 600_000);
});
