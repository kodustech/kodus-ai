/**
 * INTEGRATION TEST: GetOrganizationDeletionPreviewUseCase against a real
 * Postgres; billing and the Mongo count are faked.
 */
import { randomUUID } from 'node:crypto';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    initOrSkip,
    makeTestDataSource,
} from '@libs/data-deletion/test/pg-test-datasource';
import { OrgFixtures } from '@libs/data-deletion/test/org-fixtures';
import { RETENTION_DISCLOSURE } from '@libs/data-deletion/domain/retention-disclosure';
import { OrganizationDeletionRepository } from '@libs/data-deletion/infrastructure/repositories/organization-deletion.repository';

import { GetOrganizationDeletionPreviewUseCase } from './get-organization-deletion-preview.use-case';

const dataSource = makeTestDataSource();
const fixtures = new OrgFixtures(dataSource);

(process.env.SKIP_INTEGRATION === 'true' ? describe.skip : describe)(
    'GetOrganizationDeletionPreviewUseCase (integration, real Postgres)',
    () => {
        let canRun = true;
        const billing = {
            preview: jest.fn().mockResolvedValue({
                applicable: true,
                trialEndsAt: null,
                subscriptions: [],
                creditBalanceUsd: 3,
            }),
        };
        const mongo = {
            collection: jest.fn(() => ({
                countDocuments: jest.fn().mockResolvedValue(42),
            })),
        };
        let useCase: GetOrganizationDeletionPreviewUseCase;

        beforeAll(async () => {
            canRun = await initOrSkip(dataSource);
            useCase = new GetOrganizationDeletionPreviewUseCase(
                dataSource,
                new OrganizationDeletionRepository(dataSource),
                billing as any,
                mongo as any,
            );
        });

        afterAll(async () => {
            if (dataSource.isInitialized) {
                await dataSource.query(
                    `DELETE FROM integrations WHERE organization_id = ANY($1)`,
                    [fixtures.organizations],
                );
                await dataSource.query(
                    `DELETE FROM auth_integrations WHERE organization_id = ANY($1)`,
                    [fixtures.organizations],
                );
                await fixtures.cleanup();
                await dataSource.destroy();
            }
        });

        const githubApp = async (
            org: { organizationId: string; teamId: string },
            installationId: number,
        ) => {
            const auth = randomUUID();
            await dataSource.query(
                `INSERT INTO auth_integrations (uuid, status, "authDetails", organization_id, team_id)
                 VALUES ($1, true, $2, $3, $4)`,
                [
                    auth,
                    JSON.stringify({ authMode: 'oauth', installationId }),
                    org.organizationId,
                    org.teamId,
                ],
            );
            const integration = randomUUID();
            await dataSource.query(
                `INSERT INTO integrations (uuid, status, platform, "integrationCategory", organization_id, team_id, auth_integration_id, "reviewEnabled", name)
                 VALUES ($1, true, 'GITHUB', 'CODE_MANAGEMENT', $2, $3, $4, true, 'gh')`,
                [integration, org.organizationId, org.teamId, auth],
            );
            return integration;
        };

        it('shows an owner what goes, what happens on each Git connection, billing and retention', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const owner = await fixtures.user(org, Role.OWNER);
            await fixtures.user(org, Role.CONTRIBUTOR);
            await fixtures.user(org, Role.CONTRIBUTOR, STATUS.PENDING);
            const installation = () => Math.floor(Math.random() * 1e9);
            const own = await githubApp(org, installation());
            const other = await fixtures.organization();
            const shared = installation();
            await githubApp(other, shared);
            const sharedHere = await githubApp(org, shared);

            const preview = await useCase.execute({
                uuid: owner.uuid,
                organization: { uuid: org.organizationId },
            });

            expect(preview).toMatchObject({
                canDelete: true,
                organizationName: expect.stringMatching(/^org-/),
                counts: {
                    activeMembers: 2,
                    pendingInvites: 1,
                    reviewedPullRequests: 42,
                },
                billing: { applicable: true, creditBalanceUsd: 3 },
                retention: RETENTION_DISCLOSURE,
                deletion: null,
            });
            expect(preview.connections).toEqual(
                expect.arrayContaining([
                    { id: own, platform: 'GITHUB', action: 'uninstall_app' },
                    {
                        id: sharedHere,
                        platform: 'GITHUB',
                        action: 'kept_shared_installation',
                    },
                ]),
            );
        });

        it('tells a non-owner why they cannot delete', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            await fixtures.user(org, Role.OWNER);
            const member = await fixtures.user(org, Role.CONTRIBUTOR);

            const preview = await useCase.execute({
                uuid: member.uuid,
                organization: { uuid: org.organizationId },
            });

            expect(preview).toMatchObject({
                canDelete: false,
                reason: 'NOT_OWNER',
            });
        });
    },
);
