/**
 * INTEGRATION TEST: findActiveListingsOfRepositories against a real Postgres.
 */
import { randomUUID } from 'node:crypto';

import {
    initOrSkip,
    makeTestDataSource,
} from '@libs/data-deletion/test/pg-test-datasource';
import { OrgFixtures } from '@libs/data-deletion/test/org-fixtures';

import { IntegrationConfigRepository } from './integrationConfig.repository';
import { IntegrationConfigModel } from './schemas/integrationConfig.model';

const dataSource = makeTestDataSource();
const fixtures = new OrgFixtures(dataSource);

(process.env.SKIP_INTEGRATION === 'true' ? describe.skip : describe)(
    'IntegrationConfigRepository.findActiveListingsOfRepositories (integration)',
    () => {
        let canRun = true;
        let repository: IntegrationConfigRepository;

        beforeAll(async () => {
            canRun = await initOrSkip(dataSource);
            repository = new IntegrationConfigRepository(
                dataSource.getRepository(IntegrationConfigModel),
            );
        });

        afterAll(async () => {
            if (dataSource.isInitialized) {
                await fixtures.cleanup();
                await dataSource.destroy();
            }
        });

        it("finds another organization's active listing of the same repository, and nothing else", async () => {
            if (!canRun) return;
            const shared = randomUUID();
            const mine = randomUUID();
            const orgA = await fixtures.organization();
            const orgB = await fixtures.organization();
            const deleting = await fixtures.gitConnection(orgA, {
                platform: 'GITLAB',
                repositoryIds: [shared, mine],
            });
            const otherOrg = await fixtures.gitConnection(orgB, {
                platform: 'GITLAB',
                repositoryIds: [shared],
            });
            await fixtures.gitConnection(orgB, {
                platform: 'GITLAB',
                repositoryIds: [mine],
                status: false,
            });
            await fixtures.gitConnection(orgB, {
                platform: 'GITHUB',
                repositoryIds: [mine],
            });

            const listings = await repository.findActiveListingsOfRepositories({
                platform: 'GITLAB',
                repositoryIds: [shared, mine],
                excludeIntegrationId: deleting,
            });

            expect(listings).toEqual([
                expect.objectContaining({
                    integrationId: otherOrg,
                    platform: 'GITLAB',
                    repositoryId: shared,
                }),
            ]);
        });
    },
);
