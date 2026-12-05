import { MigrationInterface, QueryRunner } from 'typeorm';
export class HumanReviewReconciliation2026120500000100 implements MigrationInterface {
    async up(runner: QueryRunner) {
        await runner.query(
            `ALTER TABLE kodus_workflow.human_review_labels ADD COLUMN IF NOT EXISTS managed_head text, ADD COLUMN IF NOT EXISTS pending_checks integer NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS verify_lifecycle boolean NOT NULL DEFAULT false`,
        );
    }
    async down(runner: QueryRunner) {
        await runner.query(
            `ALTER TABLE kodus_workflow.human_review_labels DROP COLUMN IF EXISTS managed_head, DROP COLUMN IF EXISTS pending_checks, DROP COLUMN IF EXISTS verify_lifecycle`,
        );
    }
}
