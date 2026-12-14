/**
 * INTEGRATION TEST — UserDatabaseRepository.update and .delete against a
 * real Postgres.
 * Skips automatically if Postgres isn't reachable, like
 * message-claim.service.integration.spec.ts.
 */
require('dotenv').config();

import { randomUUID } from 'node:crypto';
import { KodusDataSource } from '@libs/core/infrastructure/database/typeorm/kodus-data-source';

import { UserDatabaseRepository } from './user.repository';
import { UserModel } from './schemas/user.model';

import { ENTITIES } from '@libs/core/infrastructure/database/typeorm/entities';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import { OrganizationDatabaseRepository } from '@libs/organization/infrastructure/adapters/repositories/organization.repository';
import { OrganizationModel } from '@libs/organization/infrastructure/adapters/repositories/schemas/organization.model';

const dataSource = new KodusDataSource({
    type: 'postgres',
    host: process.env.TEST_PG_HOST ?? 'localhost',
    port: parseInt(
        process.env.TEST_PG_PORT ?? process.env.API_PG_DB_PORT ?? '5432',
        10,
    ),
    username:
        process.env.TEST_PG_USER ??
        process.env.API_PG_DB_USERNAME ??
        'kodusdev',
    password:
        process.env.TEST_PG_PASSWORD ??
        process.env.API_PG_DB_PASSWORD ??
        'kodusdev',
    database:
        process.env.TEST_PG_DB ?? process.env.API_PG_DB_DATABASE ?? 'kodus_db',
    logging: false,
    synchronize: false,
    // UserModel's relations name other models by string, so the app's whole
    // entity list has to be registered for the metadata to build.
    entities: ENTITIES,
});

/** Postgres not running or not reachable: skip. Anything else must fail. */
const UNREACHABLE = new Set([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ETIMEDOUT',
]);

const skipIntegration = process.env.SKIP_INTEGRATION === 'true';

(skipIntegration ? describe.skip : describe)(
    'UserDatabaseRepository (integration, real Postgres)',
    () => {
        let canRun = true;
        let repository: UserDatabaseRepository;
        const created: string[] = [];
        const createdOrganizations: string[] = [];

        const insertUser = async (status: STATUS) => {
            const uuid = randomUUID();
            await dataSource.getRepository(UserModel).insert({
                uuid,
                email: `user-repo-it-${uuid}@example.com`,
                password: 'not-a-real-hash',
                status,
            });
            created.push(uuid);
            return uuid;
        };

        beforeAll(async () => {
            try {
                await dataSource.initialize();
            } catch (error) {
                if (!UNREACHABLE.has((error as { code?: string })?.code)) {
                    throw error;
                }
                canRun = false;
                return;
            }
            repository = new UserDatabaseRepository(
                dataSource.getRepository(UserModel),
                dataSource,
            );
        });

        afterAll(async () => {
            if (dataSource.isInitialized) {
                // Rows a failing delete test may leave pointing at its user.
                if (created.length) {
                    for (const table of [
                        'DELETE FROM user_notifications WHERE user_id = ANY($1)',
                        'DELETE FROM cli_devices WHERE user_id = ANY($1)',
                    ]) {
                        await dataSource.query(table, [created]);
                    }
                }
                if (createdOrganizations.length) {
                    for (const table of [
                        'DELETE FROM team_cli_key WHERE team_id IN (SELECT uuid FROM teams WHERE organization_id = ANY($1))',
                        'DELETE FROM team_member WHERE organization_id = ANY($1)',
                        'DELETE FROM notification_deliveries WHERE organization_id = ANY($1)',
                        'DELETE FROM cli_devices WHERE organization_id = ANY($1)',
                        'DELETE FROM teams WHERE organization_id = ANY($1)',
                    ]) {
                        await dataSource.query(table, [createdOrganizations]);
                    }
                }
                if (created.length) {
                    await dataSource.query(
                        'DELETE FROM users WHERE uuid = ANY($1)',
                        [created],
                    );
                }
                if (createdOrganizations.length) {
                    await dataSource.query(
                        'DELETE FROM organizations WHERE uuid = ANY($1)',
                        [createdOrganizations],
                    );
                }
                await dataSource.destroy();
            }
        });

        // AcceptUserInvitationUseCase: the filter names the status it changes.
        it('returns the updated user when the filter matches a column the update changes', async () => {
            if (!canRun) return;
            const uuid = await insertUser(STATUS.PENDING);

            const updated = await repository.update(
                { uuid, status: STATUS.PENDING },
                { status: STATUS.ACTIVE, password: 'new-hash' },
            );

            expect(updated?.uuid).toBe(uuid);
            expect(updated?.status).toBe(STATUS.ACTIVE);
            expect(updated?.email).toBe(`user-repo-it-${uuid}@example.com`);
            const row = await dataSource
                .getRepository(UserModel)
                .findOneBy({ uuid });
            expect(row?.password).toBe('new-hash');
        });

        // SsoLoginUseCase, ConfirmEmailUseCase, ResetPasswordUseCase.
        it('returns the updated user when filtering by email', async () => {
            if (!canRun) return;
            const uuid = await insertUser(STATUS.PENDING_EMAIL);

            const updated = await repository.update(
                { email: `user-repo-it-${uuid}@example.com` },
                { status: STATUS.ACTIVE },
            );

            expect(updated?.uuid).toBe(uuid);
            expect(updated?.status).toBe(STATUS.ACTIVE);
        });

        // JoinOrganizationUseCase: sets the organization relation.
        // ConfirmEmailUseCase, SsoLoginUseCase, OAuthLoginUseCase: the proof is
        // stored and an ACTIVE account keeps its status.
        it('stores when an account proved its email', async () => {
            if (!canRun) return;
            const uuid = await insertUser(STATUS.ACTIVE);
            const provenAt = new Date('2026-12-14T12:00:00.000Z');

            await repository.update(
                {
                    email: `user-repo-it-${uuid}@example.com`,
                    status: STATUS.ACTIVE,
                },
                { status: STATUS.ACTIVE, emailVerifiedAt: provenAt },
            );

            const row = await dataSource
                .getRepository(UserModel)
                .findOneBy({ uuid });
            expect(row?.status).toBe(STATUS.ACTIVE);
            expect(row?.emailVerifiedAt).toEqual(provenAt);
        });

        it('leaves a new account without the proof', async () => {
            if (!canRun) return;
            const uuid = await insertUser(STATUS.ACTIVE);

            const row = await dataSource
                .getRepository(UserModel)
                .findOneBy({ uuid });
            expect(row?.emailVerifiedAt).toBeNull();
        });

        it('persists a relation set by the update', async () => {
            if (!canRun) return;
            const uuid = await insertUser(STATUS.ACTIVE);
            const organizationId = randomUUID();
            await dataSource.query(
                'INSERT INTO organizations (uuid, name) VALUES ($1, $2)',
                [organizationId, `user-repo-it-${organizationId}`],
            );
            createdOrganizations.push(organizationId);

            const updated = await repository.update(
                { uuid },
                { organization: { uuid: organizationId } as any },
            );

            expect(updated?.uuid).toBe(uuid);
            const [row] = await dataSource.query(
                'SELECT organization_id FROM users WHERE uuid = $1',
                [uuid],
            );
            expect(row.organization_id).toBe(organizationId);
        });

        // SignUpUseCase and the invitation path: letter case does not make a
        // second address.
        describe('case-insensitive email lookups', () => {
            const insertOrganization = async () => {
                const organizationId = randomUUID();
                await dataSource.query(
                    'INSERT INTO organizations (uuid, name) VALUES ($1, $2)',
                    [organizationId, `user-repo-it-${organizationId}`],
                );
                createdOrganizations.push(organizationId);
                return organizationId;
            };

            const insertMixedCaseUser = async (
                email = `Mixed.Case-${randomUUID()}@Example.com`,
                organizationId?: string,
                status = STATUS.ACTIVE,
            ) => {
                const uuid = randomUUID();
                organizationId ??= await insertOrganization();
                await dataSource.getRepository(UserModel).insert({
                    uuid,
                    email,
                    password: 'not-a-real-hash',
                    status,
                    organization: { uuid: organizationId },
                });
                created.push(uuid);
                return { uuid, email, organizationId };
            };

            it('finds the stored account when the address is typed in another case', async () => {
                if (!canRun) return;
                const { uuid, email, organizationId } =
                    await insertMixedCaseUser();

                const found = await repository.getLoginData(
                    email.toLowerCase(),
                );

                expect(found?.uuid).toBe(uuid);
                expect(found?.organization?.uuid).toBe(organizationId);
            });

            it('tells sign-up an address exists whatever its letter case', async () => {
                if (!canRun) return;
                const { email } = await insertMixedCaseUser();

                await expect(
                    repository.existsByEmailIgnoringCase(email.toUpperCase()),
                ).resolves.toBe(true);
                await expect(
                    repository.existsByEmailIgnoringCase(
                        `nobody-${randomUUID()}@example.com`,
                    ),
                ).resolves.toBe(false);
            });

            it('reports a member of another organization whatever the case of the invited address', async () => {
                if (!canRun) return;
                const { uuid, email } = await insertMixedCaseUser();

                const found =
                    await repository.findUsersWithEmailsInDifferentOrganizations(
                        [email.toUpperCase()],
                        randomUUID(),
                    );

                expect(found.map((user) => user.uuid)).toEqual([uuid]);
            });

            it('does not report an address this organization already has, even with a case variant elsewhere', async () => {
                if (!canRun) return;
                const local = `bob-${randomUUID()}@acme.dev`;
                const { organizationId } = await insertMixedCaseUser(local);
                await insertMixedCaseUser(
                    local.replace(/^bob/, 'Bob'),
                    await insertOrganization(),
                );

                const found =
                    await repository.findUsersWithEmailsInDifferentOrganizations(
                        [local],
                        organizationId,
                    );

                expect(found).toEqual([]);
            });

            it('still reports the other organization when this one only has the address on a removed user', async () => {
                if (!canRun) return;
                const local = `bob-${randomUUID()}@acme.dev`;
                const { organizationId } = await insertMixedCaseUser(
                    local.toUpperCase(),
                    undefined,
                    STATUS.REMOVED,
                );
                const { uuid: elsewhere } = await insertMixedCaseUser(
                    local,
                    await insertOrganization(),
                );

                const found =
                    await repository.findUsersWithEmailsInDifferentOrganizations(
                        [local],
                        organizationId,
                    );

                expect(found.map((user) => user.uuid)).toEqual([elsewhere]);
            });

            const addToTeam = async (
                userId: string,
                organizationId: string,
                teamStatus: STATUS,
            ) => {
                const teamId = randomUUID();
                await dataSource.query(
                    'INSERT INTO teams (uuid, name, organization_id, status) VALUES ($1, $2, $3, $4)',
                    [
                        teamId,
                        `user-repo-it-${teamId}`,
                        organizationId,
                        teamStatus,
                    ],
                );
                await dataSource.query(
                    'INSERT INTO team_member (name, user_id, organization_id, team_id) VALUES ($1, $2, $3, $4)',
                    ['Bob', userId, organizationId, teamId],
                );
            };

            // The invitation's member lookup goes by team, so it reuses such
            // a user whatever the user's own status.
            it.each([STATUS.PENDING_EMAIL, STATUS.INACTIVE])(
                'does not report an address this organization has on a %s user of an active team',
                async (status) => {
                    if (!canRun) return;
                    const local = `bob-${randomUUID()}@acme.dev`;
                    const { organizationId, uuid } = await insertMixedCaseUser(
                        local,
                        undefined,
                        status,
                    );
                    await addToTeam(uuid, organizationId, STATUS.ACTIVE);
                    await insertMixedCaseUser(
                        local.replace(/^bob/, 'Bob'),
                        await insertOrganization(),
                    );

                    const found =
                        await repository.findUsersWithEmailsInDifferentOrganizations(
                            [local],
                            organizationId,
                        );

                    expect(found).toEqual([]);
                },
            );

            it('still reports the other organization when this one has the address only on an inactive user of an inactive team', async () => {
                if (!canRun) return;
                const local = `bob-${randomUUID()}@acme.dev`;
                const { organizationId, uuid } = await insertMixedCaseUser(
                    local,
                    undefined,
                    STATUS.INACTIVE,
                );
                await addToTeam(uuid, organizationId, STATUS.INACTIVE);
                const { uuid: elsewhere } = await insertMixedCaseUser(
                    local.replace(/^bob/, 'Bob'),
                    await insertOrganization(),
                );

                const found =
                    await repository.findUsersWithEmailsInDifferentOrganizations(
                        [local],
                        organizationId,
                    );

                expect(found.map((user) => user.uuid)).toEqual([elsewhere]);
            });

            it("finds the organization's own user in any case, exact spelling first, only in the given statuses", async () => {
                if (!canRun) return;
                const local = `bob-${randomUUID()}@acme.dev`;
                const { organizationId, uuid: upper } =
                    await insertMixedCaseUser(local.toUpperCase());
                const { uuid: exact } = await insertMixedCaseUser(
                    local,
                    organizationId,
                );
                const removed = `carol-${randomUUID()}@acme.dev`;
                await insertMixedCaseUser(
                    removed,
                    organizationId,
                    STATUS.REMOVED,
                );
                const reusable = [STATUS.ACTIVE, STATUS.PENDING];

                await expect(
                    repository.findInOrganizationByEmailIgnoringCase(
                        local,
                        organizationId,
                        reusable,
                    ),
                ).resolves.toMatchObject({ uuid: exact });
                await expect(
                    repository.findInOrganizationByEmailIgnoringCase(
                        local.replace(/^bob/, 'Bob'),
                        organizationId,
                        reusable,
                    ),
                ).resolves.toMatchObject({ uuid: upper });
                await expect(
                    repository.findInOrganizationByEmailIgnoringCase(
                        removed,
                        organizationId,
                        reusable,
                    ),
                ).resolves.toBeUndefined();
                await expect(
                    repository.findInOrganizationByEmailIgnoringCase(
                        local,
                        randomUUID(),
                        reusable,
                    ),
                ).resolves.toBeUndefined();
            });
        });

        it('returns undefined and changes nothing when the filter matches no row', async () => {
            if (!canRun) return;
            const uuid = await insertUser(STATUS.ACTIVE);

            const updated = await repository.update(
                { uuid, status: STATUS.PENDING },
                { status: STATUS.INACTIVE },
            );

            expect(updated).toBeUndefined();
            const row = await dataSource
                .getRepository(UserModel)
                .findOneBy({ uuid });
            expect(row?.status).toBe(STATUS.ACTIVE);
        });

        it('wraps a database error and keeps it as the cause', async () => {
            if (!canRun) return;
            const uuid = await insertUser(STATUS.PENDING);
            jest.spyOn(console, 'error').mockImplementation(() => undefined);

            const failure = await repository
                .update({ uuid }, { status: 'not-a-status' as STATUS })
                .catch((error: Error) => error);

            expect(failure).toBeInstanceOf(Error);
            expect((failure as Error).message).toBe('Failed to update user');
            expect((failure as Error).cause).toBeInstanceOf(Error);
        });

        // The public signup returns the user it creates with its organization,
        // also when the user joins an existing one: the creator's first touch
        // is stored, but must never come back with it.
        it('stores the first touch, and creates a user whose organization leaves it out', async () => {
            if (!canRun) return;
            const firstTouch = { utm_source: 'google', gclid: 'TEST' };
            const organizationId = randomUUID();
            createdOrganizations.push(organizationId);
            await new OrganizationDatabaseRepository(
                dataSource.getRepository(OrganizationModel),
            ).create({
                uuid: organizationId,
                name: `user-repo-it-${organizationId}`,
                tenantName: 'user-repo-it',
                status: true,
                firstTouch,
            });

            const [row] = await dataSource.query(
                'SELECT first_touch FROM organizations WHERE uuid = $1',
                [organizationId],
            );
            expect(row.first_touch).toEqual(firstTouch);

            const uuid = randomUUID();
            created.push(uuid);
            const user = await repository.create({
                uuid,
                email: `user-repo-it-${uuid}@example.com`,
                password: 'not-a-real-hash',
                status: STATUS.PENDING,
                role: Role.CONTRIBUTOR,
                organization: { uuid: organizationId },
            });

            expect(user?.organization?.uuid).toBe(organizationId);
            expect(user?.toObject().organization?.firstTouch).toBeUndefined();
        });

        describe('delete', () => {
            const insertOrganization = async () => {
                const organizationId = randomUUID();
                await dataSource.query(
                    'INSERT INTO organizations (uuid, name) VALUES ($1, $2)',
                    [organizationId, `user-repo-it-${organizationId}`],
                );
                createdOrganizations.push(organizationId);
                return organizationId;
            };

            // Every invited user gets a team.member_invited delivery, and
            // removing a single-team member deletes the user.
            it('deletes a user that other rows still point at', async () => {
                if (!canRun) return;
                const organizationId = await insertOrganization();
                const uuid = await insertUser(STATUS.PENDING);
                const teamId = randomUUID();
                await dataSource.query(
                    'INSERT INTO teams (uuid, name, organization_id) VALUES ($1, $2, $3)',
                    [teamId, 'user-repo-it', organizationId],
                );
                const [delivery] = await dataSource.query(
                    `INSERT INTO notification_deliveries
                        (event, criticality, channel, title, body, category,
                         "correlationId", organization_id, recipient_user_id,
                         "recipientEmail")
                     VALUES ('team.member_invited', 'system', 'email', 't',
                         'b', 'team', $1, $2, $3, 'invitee@example.com')
                     RETURNING uuid`,
                    [randomUUID(), organizationId, uuid],
                );
                await dataSource.query(
                    'INSERT INTO user_notifications (user_id, delivery_id) VALUES ($1, $2)',
                    [uuid, delivery.uuid],
                );
                await dataSource.query(
                    `INSERT INTO cli_devices ("deviceId", "deviceTokenHash", organization_id, user_id)
                     VALUES ($1, 'hash', $2, $3)`,
                    [randomUUID(), organizationId, uuid],
                );
                const [key] = await dataSource.query(
                    `INSERT INTO team_cli_key (name, "keyHash", team_id, created_by_user_id)
                     VALUES ('ci', $1, $2, $3) RETURNING uuid`,
                    [randomUUID(), teamId, uuid],
                );

                await repository.delete(uuid);

                const count = async (sql: string, params: unknown[]) =>
                    Number((await dataSource.query(sql, params))[0].count);
                expect(
                    await count('SELECT count(*) FROM users WHERE uuid = $1', [
                        uuid,
                    ]),
                ).toBe(0);
                // History stays, without the user.
                const [kept] = await dataSource.query(
                    'SELECT recipient_user_id, "recipientEmail" FROM notification_deliveries WHERE uuid = $1',
                    [delivery.uuid],
                );
                expect(kept).toEqual({
                    recipient_user_id: null,
                    recipientEmail: 'invitee@example.com',
                });
                // The in-app inbox and CLI device tokens go with the user.
                expect(
                    await count(
                        'SELECT count(*) FROM user_notifications WHERE user_id = $1',
                        [uuid],
                    ),
                ).toBe(0);
                expect(
                    await count(
                        'SELECT count(*) FROM cli_devices WHERE user_id = $1',
                        [uuid],
                    ),
                ).toBe(0);
                // The team key keeps working without its creator.
                const [teamKey] = await dataSource.query(
                    'SELECT created_by_user_id FROM team_cli_key WHERE uuid = $1',
                    [key.uuid],
                );
                expect(teamKey).toEqual({ created_by_user_id: null });
            });
        });
    },
);
