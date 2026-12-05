/**
 * INTEGRATION TEST: EraseUserUseCase against a real Postgres. The owner
 * rules are enforced under row locks, so the concurrent case needs a real
 * database. Skips when Postgres is unreachable or the deletion migration has
 * not run.
 */
import { ConflictException, NotFoundException } from '@nestjs/common';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    makeTestDataSource,
    initOrSkip,
} from '@libs/data-deletion/test/pg-test-datasource';
import { OrgFixtures } from '@libs/data-deletion/test/org-fixtures';

import { EraseUserUseCase } from './erase-user.use-case';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
    }),
}));

const dataSource = makeTestDataSource();
const fixtures = new OrgFixtures(dataSource);
const scrubber = { scrubUser: jest.fn().mockResolvedValue(undefined) };

const conflictCode = async (promise: Promise<unknown>) => {
    try {
        await promise;
    } catch (error) {
        expect(error).toBeInstanceOf(ConflictException);
        return (error as ConflictException).getResponse()['code'];
    }
    throw new Error('expected a conflict');
};

(process.env.SKIP_INTEGRATION === 'true' ? describe.skip : describe)(
    'EraseUserUseCase (integration, real Postgres)',
    () => {
        let canRun = true;
        let useCase: EraseUserUseCase;

        beforeAll(async () => {
            canRun = await initOrSkip(dataSource);
            useCase = new EraseUserUseCase(dataSource, scrubber as any, {
                retryDelayMs: 0,
            });
        });

        afterAll(async () => {
            if (dataSource.isInitialized) {
                await fixtures.cleanup();
                await dataSource.destroy();
            }
        });

        beforeEach(() => scrubber.scrubUser.mockClear());

        it('erases a member who deletes their own account, and every row tied to them', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const owner = await fixtures.user(org, Role.OWNER);
            const member = await fixtures.user(org, Role.CONTRIBUTOR);

            await useCase.execute({
                userId: member.uuid,
                organizationId: org.organizationId,
                reason: 'self',
            });

            expect(await fixtures.userExists(member.uuid)).toBe(false);
            for (const [table, column] of [
                ['team_member', 'user_id'],
                ['profiles', 'user_id'],
                ['auth', '"userUuid"'],
                ['permissions', 'user_id'],
                ['cli_auth_sessions', 'user_id'],
            ]) {
                expect(await fixtures.count(table, column, member.uuid)).toBe(
                    0,
                );
            }
            expect(await fixtures.userExists(owner.uuid)).toBe(true);
            expect(
                await fixtures.count(
                    'cli_auth_sessions',
                    'user_id',
                    owner.uuid,
                ),
            ).toBe(1);
            expect(scrubber.scrubUser).toHaveBeenCalledWith({
                userId: member.uuid,
                email: member.email,
                organizationId: org.organizationId,
            });
        });

        it('still succeeds when the scrub after the erasure keeps failing: the account is gone', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            await fixtures.user(org, Role.OWNER);
            const member = await fixtures.user(org, Role.CONTRIBUTOR);
            scrubber.scrubUser.mockRejectedValue(new Error('mongo down'));

            await useCase.execute({
                userId: member.uuid,
                organizationId: org.organizationId,
                reason: 'self',
            });

            expect(await fixtures.userExists(member.uuid)).toBe(false);
            expect(scrubber.scrubUser).toHaveBeenCalledTimes(3);
            scrubber.scrubUser.mockResolvedValue(undefined);
        });

        it("removes the user's email from the notifications the organization keeps", async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const owner = await fixtures.user(org, Role.OWNER);
            const member = await fixtures.user(org, Role.CONTRIBUTOR);
            const toOwner = await fixtures.notification(
                org.organizationId,
                `${member.email.toUpperCase()} was removed by ${owner.email}`,
                owner,
            );
            const toMember = await fixtures.notification(
                org.organizationId,
                'You were removed',
                member,
            );

            await useCase.execute({
                userId: member.uuid,
                organizationId: org.organizationId,
                reason: 'self',
            });

            const ownerCopy = await fixtures.notificationRow(toOwner);
            expect(ownerCopy.body).toBe(
                `deleted user was removed by ${owner.email}`,
            );
            expect(ownerCopy.title).toBe(ownerCopy.body);
            expect(ownerCopy.recipientEmail).toBe(owner.email);
            expect(
                (await fixtures.notificationRow(toMember)).recipientEmail,
            ).toBeNull();
        });

        it('refuses the last active member: they delete the workspace instead', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const owner = await fixtures.user(org, Role.OWNER);
            await fixtures.user(org, Role.CONTRIBUTOR, STATUS.PENDING);

            expect(
                await conflictCode(
                    useCase.execute({
                        userId: owner.uuid,
                        organizationId: org.organizationId,
                        reason: 'self',
                    }),
                ),
            ).toBe('LAST_MEMBER');
            expect(await fixtures.userExists(owner.uuid)).toBe(true);
            expect(scrubber.scrubUser).not.toHaveBeenCalled();
        });

        it('refuses the only active owner while other active members remain', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const owner = await fixtures.user(org, Role.OWNER);
            await fixtures.user(org, Role.CONTRIBUTOR);
            await fixtures.user(org, Role.OWNER, STATUS.INACTIVE);

            expect(
                await conflictCode(
                    useCase.execute({
                        userId: owner.uuid,
                        organizationId: org.organizationId,
                        reason: 'self',
                    }),
                ),
            ).toBe('SOLE_OWNER');
            expect(await fixtures.userExists(owner.uuid)).toBe(true);
        });

        it('lets an owner go when another active owner remains', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const first = await fixtures.user(org, Role.OWNER);
            const second = await fixtures.user(org, Role.OWNER);
            await fixtures.user(org, Role.CONTRIBUTOR);

            await useCase.execute({
                userId: first.uuid,
                organizationId: org.organizationId,
                reason: 'self',
            });

            expect(await fixtures.userExists(first.uuid)).toBe(false);
            expect(await fixtures.userExists(second.uuid)).toBe(true);
        });

        it('lets exactly one of two owners go when both delete themselves at once', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const first = await fixtures.user(org, Role.OWNER);
            const second = await fixtures.user(org, Role.OWNER);
            await fixtures.user(org, Role.CONTRIBUTOR);

            const results = await Promise.allSettled([
                useCase.execute({
                    userId: first.uuid,
                    organizationId: org.organizationId,
                    reason: 'self',
                }),
                useCase.execute({
                    userId: second.uuid,
                    organizationId: org.organizationId,
                    reason: 'self',
                }),
            ]);

            const fulfilled = results.filter((r) => r.status === 'fulfilled');
            const rejected = results.filter(
                (r): r is PromiseRejectedResult => r.status === 'rejected',
            );
            expect(fulfilled).toHaveLength(1);
            expect(rejected).toHaveLength(1);
            expect(rejected[0].reason.getResponse().code).toBe('SOLE_OWNER');
            const remaining = [
                await fixtures.userExists(first.uuid),
                await fixtures.userExists(second.uuid),
            ];
            expect(remaining.filter(Boolean)).toHaveLength(1);
        });

        it('refuses to remove the only active owner on behalf of another member', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const owner = await fixtures.user(org, Role.OWNER);
            await fixtures.user(org, Role.REPO_ADMIN);

            expect(
                await conflictCode(
                    useCase.execute({
                        userId: owner.uuid,
                        organizationId: org.organizationId,
                        reason: 'member_removal',
                    }),
                ),
            ).toBe('SOLE_OWNER');
        });

        it('removes a member on behalf of an owner, as member removal did', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            await fixtures.user(org, Role.OWNER);
            const member = await fixtures.user(org, Role.CONTRIBUTOR);

            await useCase.execute({
                userId: member.uuid,
                organizationId: org.organizationId,
                reason: 'member_removal',
            });

            expect(await fixtures.userExists(member.uuid)).toBe(false);
        });

        it('does not touch a user of another organization', async () => {
            if (!canRun) return;
            const org = await fixtures.organization();
            const other = await fixtures.organization();
            await fixtures.user(org, Role.OWNER);
            const stranger = await fixtures.user(other, Role.CONTRIBUTOR);
            await fixtures.user(other, Role.OWNER);

            await expect(
                useCase.execute({
                    userId: stranger.uuid,
                    organizationId: org.organizationId,
                    reason: 'member_removal',
                }),
            ).rejects.toBeInstanceOf(NotFoundException);
            expect(await fixtures.userExists(stranger.uuid)).toBe(true);
        });
    },
);
