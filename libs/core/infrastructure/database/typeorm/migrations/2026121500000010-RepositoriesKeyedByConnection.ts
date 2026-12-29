import { MigrationInterface, QueryRunner } from 'typeorm';

/** The server a connection points at, as one comparable string. */
const SERVER_OF = (alias: string) =>
    `COALESCE(lower(rtrim(${alias}."authDetails"->>'host', '/')), '')`;

/**
 * Repository records belong to one Git connection: the team's REPOSITORIES
 * config row. They were unique on (platform, external_id), and servers that
 * number repositories alike (self-managed GitLab, Forgejo, Bitbucket Data
 * Center) shared one record and one code graph.
 *
 * 1. Records written with the team id (before #2100) move to the team's
 *    REPOSITORIES row when the team has exactly one.
 * 2. Records whose row is gone are deleted; their graph cascades.
 * 3. A graph another connection on a different server could have built into
 *    the record is dropped, and the record goes back to pending.
 * 4. The key becomes (integration_config_id, platform, external_id).
 */
export class RepositoriesKeyedByConnection2026121500000010 implements MigrationInterface {
    name = 'RepositoriesKeyedByConnection2026121500000010';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            UPDATE "repositories" r
               SET "integration_config_id" = ic."uuid"
              FROM "integration_configs" ic
             WHERE ic."team_id" = r."integration_config_id"
               AND ic."configKey" = 'repositories'
               AND NOT EXISTS (
                   SELECT 1 FROM "integration_configs" own
                    WHERE own."uuid" = r."integration_config_id")
               AND (SELECT count(*) FROM "integration_configs" x
                     WHERE x."team_id" = r."integration_config_id"
                       AND x."configKey" = 'repositories') = 1
        `);

        await queryRunner.query(`
            DELETE FROM "repositories" r
             WHERE NOT EXISTS (
                   SELECT 1 FROM "integration_configs" ic
                    WHERE ic."uuid" = r."integration_config_id"
                      AND ic."configKey" = 'repositories')
        `);

        await queryRunner.query(`
            CREATE TEMP TABLE "repositories_shared_graph" AS
            SELECT r."uuid"
              FROM "repositories" r
              JOIN "integration_configs" own ON own."uuid" = r."integration_config_id"
              JOIN "integrations" own_i ON own_i."uuid" = own."integration_id"
              LEFT JOIN "auth_integrations" own_ai ON own_ai."uuid" = own_i."auth_integration_id"
             WHERE EXISTS (
                   SELECT 1
                     FROM "integration_configs" other
                     JOIN "integrations" other_i ON other_i."uuid" = other."integration_id"
                     LEFT JOIN "auth_integrations" other_ai ON other_ai."uuid" = other_i."auth_integration_id"
                    CROSS JOIN LATERAL jsonb_array_elements(
                          CASE WHEN jsonb_typeof(other."configValue") = 'array'
                               THEN other."configValue" ELSE '[]'::jsonb END) listed
                    WHERE other."configKey" = 'repositories'
                      AND other."uuid" <> r."integration_config_id"
                      AND other_i."platform"::text = r."platform"
                      AND listed->>'id' = r."external_id"
                      AND ${SERVER_OF('other_ai')} <> ${SERVER_OF('own_ai')})
        `);
        await queryRunner.query(`
            DELETE FROM "ast_edges"
             WHERE "repo_id" IN (SELECT "uuid" FROM "repositories_shared_graph")
        `);
        await queryRunner.query(`
            DELETE FROM "ast_nodes"
             WHERE "repo_id" IN (SELECT "uuid" FROM "repositories_shared_graph")
        `);
        await queryRunner.query(`
            UPDATE "repositories"
               SET "ast_graph_status" = 'pending',
                   "ast_graph_sha" = NULL,
                   "ast_graph_built_at" = NULL,
                   "ast_graph_merged_during_build" = NULL,
                   "ast_graph_node_count" = 0,
                   "ast_graph_edge_count" = 0
             WHERE "uuid" IN (SELECT "uuid" FROM "repositories_shared_graph")
        `);
        await queryRunner.query(`DROP TABLE "repositories_shared_graph"`);

        await queryRunner.query(
            `ALTER TABLE "repositories" DROP CONSTRAINT IF EXISTS "UQ_repositories_platform_external"`,
        );
        await queryRunner.query(
            `ALTER TABLE "repositories" ADD CONSTRAINT "UQ_repositories_connection_external" UNIQUE ("integration_config_id", "platform", "external_id")`,
        );
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        // The old key allows one record per (platform, external_id): keep the
        // oldest, as before this migration.
        await queryRunner.query(`
            DELETE FROM "repositories" r
             USING "repositories" kept
             WHERE kept."platform" = r."platform"
               AND kept."external_id" = r."external_id"
               AND (kept."createdAt", kept."uuid") < (r."createdAt", r."uuid")
        `);
        await queryRunner.query(
            `ALTER TABLE "repositories" DROP CONSTRAINT IF EXISTS "UQ_repositories_connection_external"`,
        );
        await queryRunner.query(
            `ALTER TABLE "repositories" ADD CONSTRAINT "UQ_repositories_platform_external" UNIQUE ("platform", "external_id")`,
        );
    }
}
