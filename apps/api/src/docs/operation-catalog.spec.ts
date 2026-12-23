import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { NestFactory } from '@nestjs/core';

import type { Operation } from '@libs/agents/infrastructure/services/agents/operations/operation-catalog';
import { searchOperations } from '@libs/agents/infrastructure/services/agents/operations/operation-catalog';
import { NEST_APP_OPTIONS } from '@libs/core/infrastructure/nest/nest-app-options';

import { readOperationCatalog } from './operation-catalog';

/** The catalog of the real API, built in preview mode: no infrastructure. */
describe('operation catalog of the API', () => {
    const cwd = process.cwd();
    const env = { ...process.env };
    let operations: Operation[];
    const ids = () => operations.map((op) => op.id);

    beforeAll(async () => {
        process.chdir(mkdtempSync(join(tmpdir(), 'kodus-catalog-')));
        process.env.API_PORT = '3001';
        process.env.API_RABBITMQ_ENABLED = 'false';
        const { ApiModule } = await import('../api.module');
        const app = await NestFactory.create(ApiModule, {
            ...NEST_APP_OPTIONS,
            preview: true,
            abortOnError: false,
            logger: ['error'],
        });
        operations = readOperationCatalog(app);
        await app.close();
    }, 600_000);

    afterAll(() => {
        process.chdir(cwd);
        process.env = env;
    });

    it('covers what a member asks Kody for', () => {
        expect(ids()).toEqual(
            expect.arrayContaining([
                'PullRequestController_startPullRequestReview',
                'PullRequestController_getPullRequestExecutions',
            ]),
        );
        expect(operations.length).toBeGreaterThan(150);
    });

    it('has one operation per id, and never the agent itself or a sign-in', () => {
        expect(new Set(ids()).size).toBe(operations.length);
        expect(
            operations.filter((op) =>
                /^\/(agent|auth|sso-config|user|license|credits)(\/|$)/.test(
                    op.path,
                ),
            ),
        ).toEqual([]);
    });

    it('finds the review and the test environment by their plain names', () => {
        const top = (query: string) =>
            searchOperations(operations, query, 10).map((op) => op.id);
        expect(top('start review of pull request')).toContain(
            'PullRequestController_startPullRequestReview',
        );
        expect(
            searchOperations(
                operations,
                'request runtime run pull request',
                10,
            ).map((op) => op.path),
        ).toContain('/runtime/pull-request-runs/request');
    });
});
