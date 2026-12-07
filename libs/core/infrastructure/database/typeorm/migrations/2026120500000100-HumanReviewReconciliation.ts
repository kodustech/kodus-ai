import { MigrationInterface, QueryRunner } from 'typeorm';
export class HumanReviewReconciliation2026120500000100 implements MigrationInterface {
    async up(runner: QueryRunner) {
        await runner.query(
            `ALTER TABLE kodus_workflow.human_review_labels ADD COLUMN IF NOT EXISTS managed_head text, ADD COLUMN IF NOT EXISTS pending_checks integer NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS verify_lifecycle boolean NOT NULL DEFAULT false`,
        );
        // An existing owned label can survive the first unchanged-head review after upgrade.
        // Unknown or failed intervening runs leave the SHA unverified.
        const [relation] = await runner.query(
            "SELECT to_regclass('automation_execution') AS executions",
        );
        if (relation.executions)
            await runner.query(`
            UPDATE kodus_workflow.human_review_labels AS work
               SET managed_head = (
                 SELECT CASE WHEN execution.status='success'
                            AND execution."dataExecution"->>'platformType'='GITHUB'
                            AND execution."dataExecution"->>'providerHost'=work.target->>'providerHost'
                       THEN execution."dataExecution"#>>'{humanReview,headSha}' END
                   FROM automation_execution AS execution
                  WHERE execution.team_automation_id=(work.target->>'teamAutomationId')::uuid
                    AND execution."repositoryId"=work.target#>>'{repository,id}'
                    AND execution."pullRequestNumber"=(work.target->>'prNumber')::integer
                    AND (execution."dataExecution"->>'providerHost' IS NULL OR
                        (execution."dataExecution"->>'platformType'='GITHUB' AND execution."dataExecution"->>'providerHost'=work.target->>'providerHost'))
                    AND NOT (execution.status='skipped' AND COALESCE(execution."dataExecution"->>'unchangedReviewedHead','false')='true')
                  ORDER BY execution."createdAt" DESC LIMIT 1
               )
             WHERE managed IS NOT NULL AND managed_head IS NULL
        `);
    }
    async down(runner: QueryRunner) {
        await runner.query(
            `ALTER TABLE kodus_workflow.human_review_labels DROP COLUMN IF EXISTS managed_head, DROP COLUMN IF EXISTS pending_checks, DROP COLUMN IF EXISTS verify_lifecycle`,
        );
    }
}
