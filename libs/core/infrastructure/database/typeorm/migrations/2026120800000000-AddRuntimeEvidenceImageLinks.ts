import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Kody Runtime: public links to the screenshots of browser probes, for the
 * PR comment (docs/runtime/evidence-images.md). In the product Postgres, next
 * to `runtime_publications`: the product worker writes a row when it publishes
 * the report, and the API reads it to serve the image. The Runtime never reads
 * or writes it. One row per link: the SHA-256 of its token (never the token),
 * the exact evidence key, the content type and the expiry (the evidence
 * retention). The Runtime product retention cron deletes a row past
 * expires_at; the organization purge deletes an org's rows.
 */
export class AddRuntimeEvidenceImageLinks2026120800000000 implements MigrationInterface {
    name = 'AddRuntimeEvidenceImageLinks2026120800000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS "runtime_evidence_links" (
                "token_hash" text NOT NULL,
                "organization_id" text NOT NULL,
                "run_id" text NOT NULL,
                "evidence_key" text NOT NULL,
                "content_type" text NOT NULL,
                "expires_at" timestamptz NOT NULL,
                "created_at" timestamptz NOT NULL,
                CONSTRAINT "PK_runtime_evidence_links" PRIMARY KEY ("token_hash")
            )
        `);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_runtime_evidence_links_expires_at" ON "runtime_evidence_links" ("expires_at")`);
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_runtime_evidence_links_organization" ON "runtime_evidence_links" ("organization_id")`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP TABLE IF EXISTS "runtime_evidence_links"`);
    }
}
