import { MigrationInterface, QueryRunner } from 'typeorm';

const TAG = '[RelinkDanglingRepositoryRecords]';

/**
 * Each repository an active connection's REPOSITORIES config lists, by
 * platform and external id. Saves link only to active connections too.
 */
const LISTED = `
    SELECT ic.uuid AS config_id, ic.team_id, i.platform::text AS platform,
           e->>'id' AS external_id
      FROM integration_configs ic
      JOIN integrations i ON i.uuid = ic.integration_id
     CROSS JOIN LATERAL jsonb_array_elements(
           CASE WHEN jsonb_typeof(ic."configValue") = 'array'
                THEN ic."configValue" ELSE '[]'::jsonb END
     ) e
     WHERE ic."configKey" = 'repositories'
       AND i.status = true`;

/** Repository records whose config row does not exist. */
const DANGLING = `
    SELECT r.uuid, r.integration_config_id AS stored, r.platform, r.external_id
      FROM repositories r
     WHERE NOT EXISTS (
           SELECT 1 FROM integration_configs ic
            WHERE ic.uuid = r.integration_config_id
     )`;

/**
 * Points each repository record whose config row is gone at the REPOSITORIES
 * config of the active connection that lists it. Older versions stored the team id there, and deleting
 * or resetting a Git connection removes its config rows but not the records.
 *
 * A record holding a team id goes to that team's config. Otherwise it is
 * relinked only when exactly one config in the instance lists it; a record
 * listed by several, or by none, is left for the next save of its repository.
 * A record whose link changed while the migration ran keeps the new link.
 */
export class RelinkDanglingRepositoryRecords2026120800000000 implements MigrationInterface {
    name = 'RelinkDanglingRepositoryRecords2026120800000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        const byTeam: Array<{
            organizationId: string | null;
            teamId: string | null;
            relinked: number;
        }> = await queryRunner.query(`
            WITH listed AS (${LISTED}),
            dangling AS (${DANGLING}),
            candidates AS (
                SELECT DISTINCT d.uuid, d.stored, l.config_id,
                       COALESCE(l.team_id = d.stored, false) AS same_team
                  FROM dangling d
                  JOIN listed l
                    ON l.platform = d.platform AND l.external_id = d.external_id
            ),
            ranked AS (
                SELECT uuid, stored, config_id, same_team,
                       bool_or(same_team) OVER (PARTITION BY uuid) AS any_same_team,
                       count(*) OVER (PARTITION BY uuid, same_team) AS n
                  FROM candidates
            ),
            chosen AS (
                SELECT uuid, stored, config_id
                  FROM ranked
                 WHERE same_team = any_same_team AND n = 1
            ),
            relinked AS (
                UPDATE repositories r
                   SET integration_config_id = c.config_id, "updatedAt" = NOW()
                  FROM chosen c
                 WHERE r.uuid = c.uuid
                   -- Rechecked on the latest row version after a lock wait.
                   AND r.integration_config_id IS NOT DISTINCT FROM c.stored
             RETURNING r.integration_config_id
            )
            SELECT i.organization_id AS "organizationId",
                   ic.team_id AS "teamId",
                   count(*)::int AS relinked
              FROM relinked
              JOIN integration_configs ic ON ic.uuid = relinked.integration_config_id
              JOIN integrations i ON i.uuid = ic.integration_id
             GROUP BY i.organization_id, ic.team_id
             ORDER BY i.organization_id, ic.team_id
        `);

        for (const team of byTeam) {
            console.log(
                `${TAG} org ${team.organizationId} team ${team.teamId}: relinked ${team.relinked}`,
            );
        }

        const [left]: Array<{ unlinked: number; ambiguous: number }> =
            await queryRunner.query(`
                WITH listed AS (${LISTED}),
                dangling AS (${DANGLING})
                SELECT count(DISTINCT d.uuid)::int AS unlinked,
                       count(DISTINCT d.uuid) FILTER (
                           WHERE l.config_id IS NOT NULL
                       )::int AS ambiguous
                  FROM dangling d
                  LEFT JOIN listed l
                    ON l.platform = d.platform AND l.external_id = d.external_id
            `);

        const relinked = byTeam.reduce((sum, team) => sum + team.relinked, 0);
        console.log(
            `${TAG} relinked ${relinked} record(s); still unlinked ${left.unlinked}: ${left.ambiguous} listed by more than one active connection, ${left.unlinked - left.ambiguous} by no active connection`,
        );
    }

    public async down(): Promise<void> {
        // Not reversible on purpose: the previous values pointed at no config,
        // so restoring them would only unlink the records again.
    }
}
