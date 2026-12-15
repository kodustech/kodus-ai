/**
 * INTEGRATION TEST: PostgresStep on a real Postgres. A full organization is
 * seeded across every table it owns, next to a second organization that
 * lists one of the same repositories. Also the completeness check: every
 * table in the database is either deleted by the plan or declared global.
 */
import { randomUUID } from 'node:crypto';

import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    initOrSkip,
    makeTestDataSource,
} from '@libs/data-deletion/test/pg-test-datasource';
import { OrgFixtures } from '@libs/data-deletion/test/org-fixtures';
import {
    POSTGRES_DELETION_AFTER_USERS,
    POSTGRES_DELETION_BEFORE_USERS,
    POSTGRES_GLOBAL_TABLES,
    POSTGRES_RUNTIME_TABLES,
    POSTGRES_USER_TABLES,
} from '@libs/data-deletion/infrastructure/registry/postgres-deletion.plan';

import { PostgresStep } from './postgres.step';

const dataSource = makeTestDataSource();
const fixtures = new OrgFixtures(dataSource);

(process.env.SKIP_INTEGRATION === 'true' ? describe.skip : describe)(
    'PostgresStep (integration, real Postgres)',
    () => {
        let canRun = true;

        beforeAll(async () => {
            canRun = await initOrSkip(dataSource);
        });

        afterAll(async () => {
            if (dataSource.isInitialized) {
                await fixtures.cleanup().catch(() => undefined);
                await dataSource.destroy();
            }
        });

        const q = (sql: string, params: unknown[] = []) =>
            dataSource.query(sql, params);

        /** Every table this organization can have rows in. */
        async function seedFullOrganization(sharedRepositoryId: string) {
            const org = await fixtures.organization();
            const owner = await fixtures.user(org, Role.OWNER);
            await fixtures.switchables(org);
            const ownRepositoryId = randomUUID();
            const connection = await fixtures.gitConnection(org, {
                platform: 'GITHUB',
                repositoryIds: [sharedRepositoryId, ownRepositoryId],
            });
            const [{ uuid: configId }] = await q(
                `SELECT uuid FROM integration_configs WHERE integration_id = $1`,
                [connection],
            );
            for (const externalId of [sharedRepositoryId, ownRepositoryId]) {
                const [existing] = await q(
                    `SELECT uuid FROM repositories WHERE platform = 'GITHUB' AND external_id = $1`,
                    [externalId],
                );
                const repo = existing?.uuid ?? randomUUID();
                if (!existing) {
                    await q(
                        `INSERT INTO repositories (uuid, integration_config_id, external_id, name, full_name, platform)
                         VALUES ($1, $2, $3, 'r', 'acme/r', 'GITHUB')`,
                        [repo, configId, externalId],
                    );
                    await q(
                        `INSERT INTO ast_nodes (repo_id, kind, name, qualified_name, file_path) VALUES ($1, 'fn', 'f', 'm.f', 'a.ts')`,
                        [repo],
                    );
                }
            }
            // The automation catalog is global: one row per type.
            await q(
                `INSERT INTO automation (name, description, tags, "antiPatterns", "automationType")
                 VALUES ('cr', 'cr', '', '', 'AutomationCodeReview')
                 ON CONFLICT ("automationType") DO NOTHING`,
            );
            const [{ uuid: automation }] = await q(
                `SELECT uuid FROM automation WHERE "automationType" = 'AutomationCodeReview'`,
            );
            const [{ uuid: teamAutomation }] = await q(
                `INSERT INTO team_automations ("teamUuid", "automationUuid", status) VALUES ($1, $2, true) RETURNING uuid`,
                [org.teamId, automation],
            );
            const [{ uuid: execution }] = await q(
                `INSERT INTO automation_execution (team_automation_id) VALUES ($1) RETURNING uuid`,
                [teamAutomation],
            );
            await q(
                `INSERT INTO code_review_execution (automation_execution_id) VALUES ($1)`,
                [execution],
            );
            const [{ uuid: job }] = await q(
                `SELECT uuid FROM kodus_workflow.workflow_jobs WHERE "organizationId" = $1 LIMIT 1`,
                [org.organizationId],
            );
            await q(
                `INSERT INTO kodus_workflow.inbox_messages ("messageId", job_id) VALUES ($1, $2)`,
                [randomUUID(), job],
            );
            await q(
                `INSERT INTO kodus_workflow.outbox_messages (exchange, "routingKey", payload, job_id) VALUES ('x', 'y', '{}', $1)`,
                [job],
            );
            const [{ uuid: parameter }] = await q(
                `INSERT INTO parameters ("configKey", "configValue", team_id) VALUES ('code_review_config', '{}', $1) RETURNING uuid`,
                [org.teamId],
            );
            await q(
                `INSERT INTO parameters_writing_guidelines_backup (uuid, original, migrated) VALUES ($1, '{}', '{}')`,
                [parameter],
            );
            await fixtures.notification(org.organizationId, 'hello', owner);
            await q(
                `INSERT INTO notification_routing_rules (event, role, organization_id) VALUES ('e', 'owner', $1)`,
                [org.organizationId],
            );
            await q(
                `INSERT INTO sso_test_session (session_id, protocol, config_fingerprint, provider_config, expires_at, organization_id)
                 VALUES ($1, 'saml', 'f', '{}', now(), $2)`,
                [randomUUID(), org.organizationId],
            );
            await q(
                `INSERT INTO cli_devices ("deviceId", "deviceTokenHash", organization_id, user_id) VALUES ($1, 'h', $2, $3)`,
                [randomUUID(), org.organizationId, owner.uuid],
            );
            await q(
                `INSERT INTO suggestion_embedded ("suggestionEmbed", "pullRequestNumber", "repositoryId", "repositoryFullName", "suggestionId", label, severity, "feedbackType", "improvedCode", "suggestionContent", organization_id)
                 VALUES ('[1,2,3]', 1, 'r', 'acme/r', 's', 'l', 'high', 'f', 'c', 's', $1)`,
                [org.organizationId],
            );
            await q(
                `INSERT INTO session_events (organization_id, team_id, session_id, type, branch, event_timestamp, payload)
                 VALUES ($1, $2, 's', 't', 'main', now(), '{}')`,
                [org.organizationId, org.teamId],
            );
            await q(
                `INSERT INTO context_references (scope, "entityType", "entityId") VALUES ($1, 'kodyRule', 'k')`,
                [
                    JSON.stringify({
                        identifiers: { organizationId: org.organizationId },
                    }),
                ],
            );
            await q(
                // Never due, so no reconciliation in a shared database picks it up.
                `INSERT INTO kodus_workflow.human_review_labels (key, target, next_check) VALUES ($1, $2, 'infinity')`,
                [
                    randomUUID(),
                    JSON.stringify({
                        organizationAndTeamData: {
                            organizationId: org.organizationId,
                            teamId: org.teamId,
                        },
                        repository: {
                            id: '17',
                            name: 'sample',
                            fullName: 'acme/sample',
                        },
                        prNumber: 1,
                        providerHost: 'github.com',
                    }),
                ],
            );
            return { org, owner };
        }

        it('deletes every row of the organization and keeps a repository another organization lists', async () => {
            if (!canRun) return;
            const shared = randomUUID();
            const other = await seedFullOrganization(shared);
            const { org } = await seedFullOrganization(shared);
            const checkpoint = jest.fn().mockResolvedValue(true);

            const outcome = await new PostgresStep(dataSource).run({
                deletionId: 'del-1',
                organizationId: org.organizationId,
                state: undefined,
                steps: {},
                report: {},
                checkpoint,
            } as any);

            expect(outcome).toMatchObject({ status: 'done' });
            const remaining = await q(
                `SELECT
                   (SELECT count(*) FROM organizations WHERE uuid = $1)::int AS orgs,
                   (SELECT count(*) FROM users WHERE organization_id = $1)::int AS users,
                   (SELECT count(*) FROM teams WHERE organization_id = $1)::int AS teams,
                   (SELECT count(*) FROM integrations WHERE organization_id = $1)::int AS integrations,
                   (SELECT count(*) FROM kodus_workflow.workflow_jobs WHERE "organizationId" = $1::text)::int AS jobs,
                   (SELECT count(*) FROM suggestion_embedded WHERE organization_id = $1)::int AS embeds,
                   (SELECT count(*) FROM context_references WHERE scope->'identifiers'->>'organizationId' = $1::text)::int AS contexts,
                   (SELECT count(*) FROM kodus_workflow.human_review_labels WHERE target->'organizationAndTeamData'->>'organizationId' = $1::text)::int AS labels`,
                [org.organizationId],
            );
            expect(remaining).toEqual([
                {
                    orgs: 0,
                    users: 0,
                    teams: 0,
                    integrations: 0,
                    jobs: 0,
                    embeds: 0,
                    contexts: 0,
                    labels: 0,
                },
            ]);

            // The other organization keeps everything, its repositories included.
            const [{ n: otherRows }] = await q(
                `SELECT count(*)::int AS n FROM users WHERE organization_id = $1`,
                [other.org.organizationId],
            );
            expect(otherRows).toBe(1);
            const [{ n: otherLabels }] = await q(
                `SELECT count(*)::int AS n FROM kodus_workflow.human_review_labels WHERE target->'organizationAndTeamData'->>'organizationId' = $1::text`,
                [other.org.organizationId],
            );
            expect(otherLabels).toBe(1);
            const [{ n: sharedRows }] = await q(
                `SELECT count(*)::int AS n FROM repositories r JOIN ast_nodes a ON a.repo_id = r.uuid WHERE r.external_id = $1`,
                [shared],
            );
            expect(sharedRows).toBe(1);
            expect((outcome as any).data.deleted).toMatchObject({
                organizations: 1,
                users: 1,
                repositories: 1,
            });
            expect(checkpoint).toHaveBeenCalled();
        });

        it('covers every table in the database: deleted by the plan, erased with users, or declared global', async () => {
            if (!canRun) return;
            const tables: { name: string }[] = await q(
                `SELECT CASE WHEN table_schema = 'public' THEN table_name ELSE table_schema || '.' || table_name END AS name
                   FROM information_schema.tables
                  WHERE table_schema IN ('public', 'kodus_workflow') AND table_type = 'BASE TABLE'`,
            );
            const covered = new Set([
                ...POSTGRES_DELETION_BEFORE_USERS.map((s) => s.table),
                ...POSTGRES_DELETION_AFTER_USERS.map((s) => s.table),
                ...POSTGRES_GLOBAL_TABLES,
                ...POSTGRES_USER_TABLES,
                ...POSTGRES_RUNTIME_TABLES.map((t) => t.table),
            ]);

            expect(
                tables.map((t) => t.name).filter((t) => !covered.has(t)),
            ).toEqual([]);
        });
    },
);
