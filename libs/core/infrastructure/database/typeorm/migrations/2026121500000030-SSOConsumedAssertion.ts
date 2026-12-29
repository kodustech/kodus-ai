import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Each SAML assertion an organization signed in with, until it expires: an
 * assertion is accepted once.
 */
export class SSOConsumedAssertion2026121500000030 implements MigrationInterface {
    name = 'SSOConsumedAssertion2026121500000030';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS "sso_consumed_assertion" (
                "organization_id" uuid NOT NULL,
                "assertion_id" text NOT NULL,
                "expires_at" TIMESTAMP WITH TIME ZONE NOT NULL,
                "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
                CONSTRAINT "PK_sso_consumed_assertion" PRIMARY KEY ("organization_id", "assertion_id"),
                CONSTRAINT "FK_sso_consumed_assertion_organization" FOREIGN KEY ("organization_id")
                    REFERENCES "organizations"("uuid") ON DELETE CASCADE ON UPDATE NO ACTION
            )
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `DROP TABLE IF EXISTS "sso_consumed_assertion"`,
        );
    }
}
