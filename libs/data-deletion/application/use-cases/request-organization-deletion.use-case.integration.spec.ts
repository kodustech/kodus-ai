/**
 * INTEGRATION TEST: RequestOrganizationDeletionUseCase against a real
 * Postgres, with billing and the after-fence effects faked. Skips when
 * Postgres is unreachable or the deletion migration has not run.
 */
import { ForbiddenException } from '@nestjs/common';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    initOrSkip,
    makeTestDataSource,
} from '@libs/data-deletion/test/pg-test-datasource';
import { OrgFixtures } from '@libs/data-deletion/test/org-fixtures';
import { OrganizationDeletionRepository } from '@libs/data-deletion/infrastructure/repositories/organization-deletion.repository';
import { OrganizationFenceService } from '@libs/data-deletion/infrastructure/fence/organization-fence.service';

import { RequestOrganizationDeletionUseCase } from './request-organization-deletion.use-case';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
    }),
}));

/** Billing that applies a freeze once per deletion id, like the real one. */
class FakeBilling {
    readonly frozen = new Map<string, number>();
    mode: 'ok' | 'down' | 'lost_response' = 'ok';
    freeze = jest.fn(async (organizationId: string, deletionId: string) => {
        if (this.mode === 'down') throw new Error('billing down');
        if (!this.frozen.has(deletionId)) {
            this.frozen.set(deletionId, this.frozen.size + 1);
        }
        if (this.mode === 'lost_response') throw new Error('socket hang up');
    });
    preview = jest.fn();
    close = jest.fn();
    purge = jest.fn();
}

const dataSource = makeTestDataSource();
const fixtures = new OrgFixtures(dataSource);

(process.env.SKIP_INTEGRATION === 'true' ? describe.skip : describe)(
    'RequestOrganizationDeletionUseCase (integration, real Postgres)',
    () => {
        let canRun = true;
        let billing: FakeBilling;
        let effects: { afterFence: jest.Mock };
        let useCase: RequestOrganizationDeletionUseCase;

        beforeAll(async () => {
            canRun = await initOrSkip(dataSource);
        });

        afterAll(async () => {
            if (dataSource.isInitialized) {
                await fixtures.cleanup();
                await dataSource.destroy();
            }
        });

        beforeEach(() => {
            billing = new FakeBilling();
            effects = { afterFence: jest.fn().mockResolvedValue(undefined) };
            const repository = new OrganizationDeletionRepository(dataSource);
            const fence = new OrganizationFenceService(
                dataSource,
                repository,
                billing as any,
                effects as any,
            );
            useCase = new RequestOrganizationDeletionUseCase(
                dataSource,
                repository,
                fence,
            );
        });

        const orgName = async (organizationId: string) =>
            (
                await fixtures.one<{ name: string }>(
                    `SELECT name FROM organizations WHERE uuid = $1`,
                    [organizationId],
                )
            ).name;

        const sessionOf = (
            user: { uuid: string; email: string },
            organizationId: string,
        ) => ({
            uuid: user.uuid,
            email: user.email,
            organization: { uuid: organizationId },
        });

        it('fences the whole organization once billing is frozen', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const owner = await fixtures.user(org, Role.OWNER);
            const member = await fixtures.user(org, Role.CONTRIBUTOR);
            const jobs = await fixtures.switchables(org);
            await fixtures.gitConnection(org, {
                platform: 'GITHUB',
                repositoryIds: ['1'],
                authDetails: { authMode: 'oauth', installationId: 99 },
            });

            const result = await useCase.execute(
                sessionOf(owner, org.organizationId),
                { confirmationName: await orgName(org.organizationId) },
            );

            expect(result.status).toBe('pending');
            const deletion = await fixtures.one<any>(
                `SELECT * FROM organization_deletions WHERE uuid = $1`,
                [result.deletionId],
            );
            expect(deletion).toMatchObject({
                organizationId: org.organizationId,
                requestedByUserId: owner.uuid,
                status: 'pending',
            });
            expect(deletion.fencedAt).toBeInstanceOf(Date);
            expect(billing.freeze).toHaveBeenCalledWith(
                org.organizationId,
                result.deletionId,
            );

            const q = (sql: string) =>
                fixtures.one<any>(sql, [org.organizationId]);
            expect(
                await q(`SELECT status FROM organizations WHERE uuid = $1`),
            ).toEqual({ status: false });
            expect(
                await q(
                    `SELECT array_agg(DISTINCT status::text) AS s FROM teams WHERE organization_id = $1`,
                ),
            ).toEqual({ s: ['removed'] });
            expect(
                await q(
                    `SELECT array_agg(DISTINCT status::text) AS s FROM users WHERE organization_id = $1`,
                ),
            ).toEqual({ s: ['removed'] });
            expect(
                await q(
                    `SELECT bool_or(status) AS on FROM integrations WHERE organization_id = $1`,
                ),
            ).toEqual({ on: false });
            expect(
                await q(
                    `SELECT bool_or(active) AS on FROM team_cli_key WHERE team_id IN (SELECT uuid FROM teams WHERE organization_id = $1)`,
                ),
            ).toEqual({ on: false });
            // Its credentials too: a GitHub App installation counts as shared
            // only while another active credential uses it.
            expect(
                await q(
                    `SELECT bool_or(status) AS on FROM auth_integrations WHERE organization_id = $1`,
                ),
            ).toEqual({ on: false });
            expect(
                await q(
                    `SELECT bool_or(active) AS on FROM sso_config WHERE organization_id = $1`,
                ),
            ).toEqual({ on: false });
            expect(
                await q(
                    `SELECT count(*)::int AS n FROM organization_parameters WHERE organization_id = $1 AND "configKey" = 'auto_join_config'`,
                ),
            ).toEqual({ n: 0 });
            const status = async (uuid: string) =>
                (
                    await fixtures.one<any>(
                        `SELECT status FROM kodus_workflow.workflow_jobs WHERE uuid = $1`,
                        [uuid],
                    )
                ).status;
            expect(await status(jobs.pendingJob)).toBe('CANCELLED');
            // Left to finish: the runner drains it.
            expect(await status(jobs.processingJob)).toBe('PROCESSING');

            const recipient = await fixtures.one<any>(
                `SELECT * FROM organization_deletion_recipients WHERE "deletionId" = $1`,
                [result.deletionId],
            );
            expect(recipient.email).toBe(owner.email);
            expect(recipient.organizationName).toBe(
                await orgName(org.organizationId),
            );
            const days =
                (recipient.expiresAt.getTime() - Date.now()) / 86_400_000;
            expect(days).toBeGreaterThan(29.9);
            expect(days).toBeLessThan(30.1);

            expect(effects.afterFence).toHaveBeenCalledWith({
                deletionId: result.deletionId,
                organizationId: org.organizationId,
                organizationName: await orgName(org.organizationId),
                requesterEmail: owner.email,
                memberEmails: [member.email],
            });
        });

        it('rolls forward when billing does not answer: the request is kept and the organization stays up', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const owner = await fixtures.user(org, Role.OWNER);
            billing.mode = 'down';

            const result = await useCase.execute(
                sessionOf(owner, org.organizationId),
                { confirmationName: await orgName(org.organizationId) },
            );

            expect(result.status).toBe('requested');
            expect(
                await fixtures.one(
                    `SELECT status FROM organization_deletions WHERE uuid = $1`,
                    [result.deletionId],
                ),
            ).toEqual({ status: 'requested' });
            expect(
                await fixtures.one(
                    `SELECT status FROM organizations WHERE uuid = $1`,
                    [org.organizationId],
                ),
            ).toEqual({ status: true });
            expect(effects.afterFence).not.toHaveBeenCalled();
        });

        it('finishes a freeze whose response was lost, applying it once, when the request is retried', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const owner = await fixtures.user(org, Role.OWNER);
            const name = await orgName(org.organizationId);
            billing.mode = 'lost_response';

            const first = await useCase.execute(
                sessionOf(owner, org.organizationId),
                { confirmationName: name },
            );
            expect(first.status).toBe('requested');

            billing.mode = 'ok';
            const second = await useCase.execute(
                sessionOf(owner, org.organizationId),
                { confirmationName: name },
            );

            expect(second).toEqual({
                deletionId: first.deletionId,
                status: 'pending',
            });
            expect(billing.frozen.size).toBe(1);
            expect(billing.freeze).toHaveBeenLastCalledWith(
                org.organizationId,
                first.deletionId,
            );
        });

        it('refuses a confirmation that does not match the name, and writes nothing', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const owner = await fixtures.user(org, Role.OWNER);

            await expect(
                useCase.execute(sessionOf(owner, org.organizationId), {
                    confirmationName: 'not-the-name',
                }),
            ).rejects.toMatchObject({
                response: { code: 'CONFIRMATION_MISMATCH' },
            });
            expect(
                await fixtures.one(
                    `SELECT count(*)::int AS n FROM organization_deletions WHERE "organizationId" = $1`,
                    [org.organizationId],
                ),
            ).toEqual({ n: 0 });
            expect(billing.freeze).not.toHaveBeenCalled();
        });

        it('refuses a non-owner while an owner exists', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            await fixtures.user(org, Role.OWNER);
            const member = await fixtures.user(org, Role.REPO_ADMIN);

            await expect(
                useCase.execute(sessionOf(member, org.organizationId), {
                    confirmationName: await orgName(org.organizationId),
                }),
            ).rejects.toBeInstanceOf(ForbiddenException);
        });

        it('lets the only active member delete, whatever their role', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const member = await fixtures.user(org, Role.CONTRIBUTOR);
            await fixtures.user(org, Role.OWNER, STATUS.INACTIVE);

            const result = await useCase.execute(
                sessionOf(member, org.organizationId),
                { confirmationName: await orgName(org.organizationId) },
            );

            expect(result.status).toBe('pending');
        });

        it('refuses a second request once the organization is fenced', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const owner = await fixtures.user(org, Role.OWNER);
            const name = await orgName(org.organizationId);
            await useCase.execute(sessionOf(owner, org.organizationId), {
                confirmationName: name,
            });

            await expect(
                useCase.execute(sessionOf(owner, org.organizationId), {
                    confirmationName: name,
                }),
            ).rejects.toMatchObject({
                response: { code: 'ALREADY_REQUESTED' },
            });
        });
    },
);
