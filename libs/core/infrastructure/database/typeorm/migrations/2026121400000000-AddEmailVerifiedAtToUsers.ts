import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * When a user's email address was shown to be theirs (confirmation link, or a
 * sign-in through a provider or SSO that vouched for it). Joining an
 * organization by email domain requires it. Existing accounts start
 * unverified: their next provider sign-in or confirmation sets it.
 */
export class AddEmailVerifiedAtToUsers2026121400000000 implements MigrationInterface {
    name = 'AddEmailVerifiedAtToUsers2026121400000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            ALTER TABLE "users"
            ADD COLUMN IF NOT EXISTS "email_verified_at" timestamptz
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            ALTER TABLE "users"
            DROP COLUMN IF EXISTS "email_verified_at"
        `);
    }
}
