import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import axios from 'axios';
import { QueryFailedError } from 'typeorm';
import { KodusDataSource } from '@libs/core/infrastructure/database/typeorm/kodus-data-source';

import { decrypt, encrypt } from '@libs/common/utils/crypto';
import { IntegrationConfigKey } from '@libs/core/domain/enums';
import { AmbiguousConnectionException } from '@libs/integrations/domain/integrations/errors/ambiguous-connection.exception';
import { ENTITIES } from '@libs/core/infrastructure/database/typeorm/entities';
import { AuthIntegrationRepository } from '@libs/integrations/infrastructure/adapters/repositories/authIntegration.repository';
import { IntegrationRepository } from '@libs/integrations/infrastructure/adapters/repositories/integration.repository';
import { IntegrationConfigRepository } from '@libs/integrations/infrastructure/adapters/repositories/integrationConfig.repository';
import { AuthIntegrationModel } from '@libs/integrations/infrastructure/adapters/repositories/schemas/authIntegration.model';
import { IntegrationModel } from '@libs/integrations/infrastructure/adapters/repositories/schemas/integration.model';
import { IntegrationConfigModel } from '@libs/integrations/infrastructure/adapters/repositories/schemas/integrationConfig.model';
import { AuthIntegrationService } from '@libs/integrations/infrastructure/adapters/services/authIntegration.service';
import { IntegrationService } from '@libs/integrations/infrastructure/adapters/services/integration.service';
import { IntegrationConfigService } from '@libs/integrations/infrastructure/adapters/services/integrationConfig.service';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';
import { BitbucketService } from '@libs/platform/infrastructure/adapters/services/bitbucket.service';
import { BitbucketCloudService } from '@libs/platform/infrastructure/adapters/services/bitbucket/bitbucket-cloud.service';
import { BitbucketDataCenterService } from '@libs/platform/infrastructure/adapters/services/bitbucket/bitbucket-data-center.service';

const describePostgres =
    process.env.SKIP_INTEGRATION === 'true' ? describe.skip : describe;

describePostgres('Bitbucket Data Center setup on Postgres', () => {
    const organizationId = randomUUID();
    const teamId = randomUUID();
    const otherTeamId = randomUUID();
    const tenant = { organizationId, teamId };
    const applicationName = `dc-setup-${teamId}`;
    const db = new KodusDataSource({
        type: 'postgres',
        applicationName,
        host: process.env.TEST_PG_HOST ?? 'localhost',
        port: Number(
            process.env.TEST_PG_PORT ?? process.env.API_PG_DB_PORT ?? 5432,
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
            process.env.TEST_PG_DB ??
            process.env.API_PG_DB_DATABASE ??
            'kodus_db',
        entities: ENTITIES,
    });
    let dc: BitbucketDataCenterService;
    let cloud: BitbucketCloudService;
    let bitbucket: BitbucketService;

    const connect = (
        token = 'first-token',
        intent: {
            integrationId?: string;
            newConnection?: boolean;
            host?: string;
        } = {},
    ) =>
        dc.createAuthIntegration({
            organizationAndTeamData: intent.integrationId
                ? { ...tenant, integrationId: intent.integrationId }
                : tenant,
            token,
            authMode: AuthMode.TOKEN,
            host: intent.host ?? 'https://bitbucket.example.test',
            ...(intent.newConnection ? { newConnection: true } : {}),
        });
    const counts = async () => ({
        integrations: await db
            .getRepository(IntegrationModel)
            .countBy({ team: { uuid: teamId } }),
        credentials: await db
            .getRepository(AuthIntegrationModel)
            .countBy({ team: { uuid: teamId } }),
    });
    const readPair = () =>
        db.getRepository(IntegrationModel).findOneOrFail({
            where: { team: { uuid: teamId } },
            relations: { authIntegration: true },
        });

    /** A pair as the earlier race left them: raw rows, aged on purpose. */
    const seedPair = async (opts: {
        host?: string;
        token: string;
        status: boolean;
        minutesAgo: number;
        // Leading hex digit of both row ids: without an order, Postgres
        // and TypeORM hand back the lowest id or the first insert.
        rank: string;
    }) => {
        const id = (n: string) => `${opts.rank}${n}${randomUUID().slice(2)}`;
        const at = new Date(Date.now() - opts.minutesAgo * 60_000);
        const [auth] = await db.query(
            `INSERT INTO auth_integrations (uuid, "authDetails", status, organization_id, team_id, "createdAt", "updatedAt")
             VALUES ($5, $1, true, $2, $3, $4, $4) RETURNING uuid`,
            [
                {
                    host: opts.host,
                    appPassword: encrypt(opts.token),
                    authMode: AuthMode.TOKEN,
                },
                organizationId,
                teamId,
                at,
                id('a'),
            ],
        );
        const [integration] = await db.query(
            `INSERT INTO integrations (uuid, platform, "integrationCategory", status, organization_id, team_id, auth_integration_id, "createdAt", "updatedAt")
             VALUES ($6, 'BITBUCKET', 'CODE_MANAGEMENT', $1, $2, $3, $4, $5, $5) RETURNING uuid`,
            [opts.status, organizationId, teamId, auth.uuid, at, id('b')],
        );
        return { integration: integration.uuid, auth: auth.uuid };
    };
    const tokenOf = async (authUuid: string) =>
        decrypt(
            (
                await db
                    .getRepository(AuthIntegrationModel)
                    .findOneByOrFail({ uuid: authUuid })
            ).authDetails.appPassword,
        );

    beforeAll(async () => {
        await db.initialize();
        await db.query(
            'INSERT INTO organizations (uuid, name) VALUES ($1, $2)',
            [organizationId, 'DC test'],
        );
        await db.query(
            'INSERT INTO teams (uuid, name, organization_id) VALUES ($1, $2, $3), ($4, $5, $3)',
            [teamId, 'DC test', organizationId, otherTeamId, 'Other team'],
        );
        const configs = new IntegrationConfigService(
            new IntegrationConfigRepository(
                db.getRepository(IntegrationConfigModel),
            ),
        );
        dc = new BitbucketDataCenterService(
            new IntegrationService(
                new IntegrationRepository(db.getRepository(IntegrationModel)),
                configs,
            ),
            configs,
            new AuthIntegrationService(
                new AuthIntegrationRepository(
                    db.getRepository(AuthIntegrationModel),
                ),
            ),
            undefined,
        );
        const integrations = new IntegrationService(
            new IntegrationRepository(db.getRepository(IntegrationModel)),
            configs,
        );
        cloud = new BitbucketCloudService(
            integrations,
            configs,
            new AuthIntegrationService(
                new AuthIntegrationRepository(
                    db.getRepository(AuthIntegrationModel),
                ),
            ),
            undefined,
            undefined,
        );
        bitbucket = new BitbucketService(
            cloud,
            dc,
            integrations,
            configs,
            undefined,
        );
    });

    beforeEach(() => {
        jest.spyOn(axios, 'create').mockReturnValue({
            get: jest
                .fn()
                .mockResolvedValue({ status: 200, data: { values: [] } }),
        } as any);
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        db.subscribers.length = 0;
        if (!db.isInitialized) return;
        await db.query('DELETE FROM integration_configs WHERE team_id = $1', [
            teamId,
        ]);
        await db.query('DELETE FROM integrations WHERE team_id = $1', [teamId]);
        await db.query('DELETE FROM auth_integrations WHERE team_id = $1', [
            teamId,
        ]);
    });

    afterAll(async () => {
        if (!db.isInitialized) return;
        await db.query('DELETE FROM teams WHERE uuid = ANY($1)', [
            [teamId, otherTeamId],
        ]);
        await db.query('DELETE FROM organizations WHERE uuid = $1', [
            organizationId,
        ]);
        await db.destroy();
    });

    it.each(['auth_integrations', 'integrations'])(
        'rolls back both writes when Postgres rejects the %s insert',
        async (table) => {
            // Violate the real NOT NULL constraint on this connection only.
            db.subscribers.push({
                beforeInsert(event) {
                    if (event.metadata.tableName === table)
                        event.entity.status = null;
                },
            });
            const submission = await Promise.allSettled([connect()]);
            expect({
                result: submission[0].status,
                ...(await counts()),
            }).toEqual({
                result: 'rejected',
                integrations: 0,
                credentials: 0,
            });
            db.subscribers.length = 0;
            await expect(connect()).resolves.toMatchObject({ success: true });
            expect(await counts()).toEqual({ integrations: 1, credentials: 1 });
        },
    );

    it('reuses one pair for concurrent first-time setups and rotates its credentials in place', async () => {
        // Both sessions must be waiting in Postgres before either can finish.
        // Without the setup lock they reach the FK insert after both read "no pair".
        const gate = db.createQueryRunner();
        await gate.startTransaction();
        let waiting = 0;
        let submissions: Promise<PromiseSettledResult<unknown>[]> =
            Promise.resolve([]);
        try {
            await gate.query('SELECT 1 FROM teams WHERE uuid = $1 FOR UPDATE', [
                teamId,
            ]);
            submissions = Promise.allSettled([connect(), connect()]);
            const deadline = Date.now() + 5000;
            while (Date.now() < deadline) {
                const [row] = await db.query(
                    `SELECT count(*)::int AS waiting FROM pg_stat_activity
                     WHERE application_name = $1 AND wait_event_type = 'Lock'`,
                    [applicationName],
                );
                waiting = row.waiting;
                if (waiting === 2) break;
                await delay(20);
            }
        } finally {
            await gate.rollbackTransaction();
            await gate.release();
            await submissions;
        }
        expect(waiting).toBe(2);
        const results = await submissions;
        const first = await readPair();
        const connected = {
            status: 'fulfilled',
            value: {
                success: true,
                status: 'SUCCESS',
                integrationId: first.uuid,
            },
        };
        expect(results).toEqual([connected, connected]);
        expect(await counts()).toEqual({ integrations: 1, credentials: 1 });
        await connect('rotated-token');
        const rotated = await readPair();
        expect(rotated.uuid).toBe(first.uuid);
        expect(rotated.authIntegration.uuid).toBe(first.authIntegration.uuid);
        expect(decrypt(rotated.authIntegration.authDetails.appPassword)).toBe(
            'rotated-token',
        );
    }, 15000);

    it('keeps the previous credentials when reactivation fails', async () => {
        await connect();
        const first = await readPair();
        await db
            .getRepository(IntegrationModel)
            .update(first.uuid, { status: false });
        db.subscribers.push({
            beforeUpdate(event) {
                if (event.metadata.target === IntegrationModel)
                    event.entity.status = null;
            },
        });
        // A database fault is not a refusal: it reaches the exception filter
        // as it is (a 500), like on every other provider.
        await expect(connect('replacement')).rejects.toBeInstanceOf(
            QueryFailedError,
        );
        const stored = await readPair();
        expect(stored.status).toBe(false);
        expect(decrypt(stored.authIntegration.authDetails.appPassword)).toBe(
            'first-token',
        );
    });

    it('repairs an existing integration without a credential on retry', async () => {
        const id = randomUUID();
        await db.query(
            `INSERT INTO integrations (uuid, platform, "integrationCategory", status, organization_id, team_id)
                        VALUES ($1, 'BITBUCKET', 'CODE_MANAGEMENT', true, $2, $3)`,
            [id, organizationId, teamId],
        );
        await connect();
        const repaired = await readPair();
        expect(repaired.uuid).toBe(id);
        expect(repaired.authIntegration?.authDetails.host).toBe(
            'https://bitbucket.example.test',
        );
        expect(await counts()).toEqual({ integrations: 1, credentials: 1 });
    });

    it('treats the pairs an earlier race left as connections of their own: reads and connects name the one they mean', async () => {
        // The team's selection was saved against one of them. Each pair is a
        // connection now, so a call names it, as review calls do from the
        // repository they are about.
        const disabled = await seedPair({
            host: 'https://disabled.example.test',
            token: 'disabled-token',
            status: false,
            minutesAgo: 1,
            rank: '0',
        });
        const kept = await seedPair({
            host: 'https://bitbucket.example.test',
            token: 'kept-token',
            status: true,
            minutesAgo: 60,
            rank: '3',
        });
        const newer = await seedPair({
            host: 'https://newer.example.test',
            token: 'newer-token',
            status: true,
            minutesAgo: 30,
            rank: 'f',
        });
        await db.query(
            `INSERT INTO integration_configs ("configKey", "configValue", integration_id, team_id)
             VALUES ($1, $2, $3, $4)`,
            [
                IntegrationConfigKey.REPOSITORIES,
                JSON.stringify([{ id: '7', name: 'api' }]),
                kept.integration,
                teamId,
            ],
        );

        const keptConnection = { ...tenant, integrationId: kept.integration };
        await expect(dc.getAuthDetails(keptConnection)).resolves.toMatchObject({
            integrationId: kept.integration,
            host: 'https://bitbucket.example.test',
        });
        await expect(
            bitbucket.verifyConnection({
                organizationAndTeamData: keptConnection,
            }),
        ).resolves.toMatchObject({
            hasConnection: true,
            isSetupComplete: true,
        });

        const tokens = async () => ({
            disabled: await tokenOf(disabled.auth),
            kept: await tokenOf(kept.auth),
            newer: await tokenOf(newer.auth),
        });
        // Two active connections and none named: which one the user meant
        // is theirs to say, so nothing is rewritten.
        await expect(connect('rotated-token')).rejects.toBeInstanceOf(
            AmbiguousConnectionException,
        );
        expect(await tokens()).toEqual({
            disabled: 'disabled-token',
            kept: 'kept-token',
            newer: 'newer-token',
        });
        await expect(
            connect('rotated-token', { integrationId: kept.integration }),
        ).resolves.toEqual({
            success: true,
            status: 'SUCCESS',
            integrationId: kept.integration,
        });
        expect(await tokens()).toEqual({
            disabled: 'disabled-token',
            kept: 'rotated-token',
            newer: 'newer-token',
        });
        await expect(
            bitbucket.verifyConnection({
                organizationAndTeamData: keptConnection,
            }),
        ).resolves.toMatchObject({ isSetupComplete: true });
        expect(await counts()).toEqual({ integrations: 3, credentials: 3 });
    });

    it('adds a connection beside the first when asked for a new one, leaving the first as it was', async () => {
        const first = await connect();
        await selectRepositories(['7']);

        const second = await connect('second-token', {
            newConnection: true,
            host: 'https://other.example.test',
        });

        expect(second.integrationId).not.toBe(first.integrationId);
        expect(await counts()).toEqual({ integrations: 2, credentials: 2 });
        const firstPair = await db
            .getRepository(IntegrationModel)
            .findOneOrFail({
                where: { uuid: first.integrationId },
                relations: { authIntegration: true },
            });
        expect(decrypt(firstPair.authIntegration.authDetails.appPassword)).toBe(
            'first-token',
        );
        expect(await selection()).toEqual([['7']]);
    });

    it("drops only the switched connection's repository selection, not another connection's", async () => {
        const cloudPair = await seedPair({
            token: 'cloud-token',
            status: true,
            minutesAgo: 10,
            rank: '1',
        });
        const otherServer = await seedPair({
            host: 'https://other.example.test',
            token: 'other-token',
            status: true,
            minutesAgo: 5,
            rank: '2',
        });
        for (const [integration, ids] of [
            [cloudPair.integration, ['{cloud-uuid}']],
            [otherServer.integration, ['9']],
        ] as const) {
            await db.query(
                `INSERT INTO integration_configs ("configKey", "configValue", integration_id, team_id)
                 VALUES ($1, $2, $3, $4)`,
                [
                    IntegrationConfigKey.REPOSITORIES,
                    JSON.stringify(ids.map((id) => ({ id, name: id }))),
                    integration,
                    teamId,
                ],
            );
        }

        await connect('dc-token', { integrationId: cloudPair.integration });

        expect(await selectionOf(cloudPair.integration)).toEqual([]);
        expect(await selectionOf(otherServer.integration)).toEqual(['9']);
    });

    it('shows the connection only to the team that made it', async () => {
        await connect();
        await dc.createOrUpdateIntegrationConfig({
            organizationAndTeamData: tenant,
            configKey: IntegrationConfigKey.REPOSITORIES,
            configValue: [{ id: '7', name: 'api' }],
            deferWebhooks: true,
        });
        const other = { organizationId, teamId: otherTeamId };

        await expect(
            bitbucket.verifyConnection({ organizationAndTeamData: other }),
        ).resolves.toEqual({
            platformName: 'BITBUCKET',
            isSetupComplete: false,
            hasConnection: false,
            config: { hasRepositories: false, status: undefined },
            category: 'CODE_MANAGEMENT',
        });
        // Either implementation may answer for a team: neither reads another
        // team's pair.
        for (const impl of [dc, cloud]) {
            await expect(
                impl.verifyConnection({ organizationAndTeamData: other }),
            ).resolves.toMatchObject({
                hasConnection: false,
                isSetupComplete: false,
            });
        }
        await expect(
            bitbucket.verifyConnection({ organizationAndTeamData: tenant }),
        ).resolves.toMatchObject({
            hasConnection: true,
            isSetupComplete: true,
        });
    });

    const selectRepositories = (ids: string[]) =>
        dc.createOrUpdateIntegrationConfig({
            organizationAndTeamData: tenant,
            configKey: IntegrationConfigKey.REPOSITORIES,
            configValue: ids.map((id) => ({ id, name: `repo-${id}` })),
            deferWebhooks: true,
        });
    const selectionOf = async (integrationId: string) =>
        (
            await db.query(
                `SELECT "configValue" FROM integration_configs
                 WHERE integration_id = $1 AND "configKey" = $2`,
                [integrationId, IntegrationConfigKey.REPOSITORIES],
            )
        ).flatMap((row: { configValue: { id: string }[] }) =>
            row.configValue.map((repo) => repo.id),
        );
    const selection = async () =>
        (
            await db.query(
                `SELECT "configValue" FROM integration_configs
                 WHERE team_id = $1 AND "configKey" = $2`,
                [teamId, IntegrationConfigKey.REPOSITORIES],
            )
        ).map((row: { configValue: { id: string }[] }) =>
            row.configValue.map((repo) => repo.id),
        );

    it('drops the Cloud repository selection when the team switches to Data Center', async () => {
        await seedPair({
            token: 'cloud-token',
            status: true,
            minutesAgo: 5,
            rank: '1',
        });
        await selectRepositories(['{cloud-uuid}']);

        await connect();

        expect(await selection()).toEqual([]);
        await expect(
            bitbucket.verifyConnection({ organizationAndTeamData: tenant }),
        ).resolves.toMatchObject({
            hasConnection: true,
            isSetupComplete: false,
        });
        expect(await counts()).toEqual({ integrations: 1, credentials: 1 });
    });

    it('drops the Data Center repository selection when the team switches to Cloud', async () => {
        await connect();
        await selectRepositories(['7']);

        await cloud.handleIntegration(
            {
                username: 'dev',
                appPassword: encrypt('cloud-token'),
                authMode: AuthMode.TOKEN,
                email: 'dev@example.test',
            },
            tenant,
        );

        expect(await selection()).toEqual([]);
        const pair = await readPair();
        expect(pair.authIntegration.authDetails.host).toBeUndefined();
        expect(await counts()).toEqual({ integrations: 1, credentials: 1 });
    });

    it('keeps the repository selection when the token rotates on the same server', async () => {
        await connect();
        await selectRepositories(['7']);

        await connect('rotated-token');

        expect(await selection()).toEqual([['7']]);
    });

    it('stores the host trimmed, keeping its context path', async () => {
        await dc.createAuthIntegration({
            organizationAndTeamData: tenant,
            token: 'first-token',
            authMode: AuthMode.TOKEN,
            host: '  https://bitbucket.example.test/bitbucket/  ',
        });

        const pair = await readPair();
        expect(pair.authIntegration.authDetails.host).toBe(
            'https://bitbucket.example.test/bitbucket/',
        );
        await expect(
            bitbucket.verifyConnection({ organizationAndTeamData: tenant }),
        ).resolves.toMatchObject({
            config: { host: 'https://bitbucket.example.test/bitbucket/' },
        });
    });

    it('makes the team ready for reviews after it saves its first repository', async () => {
        await connect();
        await expect(
            dc.verifyConnection({ organizationAndTeamData: tenant }),
        ).resolves.toMatchObject({ isSetupComplete: false });
        await dc.createOrUpdateIntegrationConfig({
            organizationAndTeamData: tenant,
            configKey: IntegrationConfigKey.REPOSITORIES,
            configValue: [{ id: '7', name: 'api' }],
            deferWebhooks: true,
        });
        await expect(
            dc.verifyConnection({ organizationAndTeamData: tenant }),
        ).resolves.toMatchObject({
            isSetupComplete: true,
            config: { hasRepositories: true },
        });
    });
});
