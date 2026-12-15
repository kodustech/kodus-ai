import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * When an account proved it owns its email. Null for every existing row: the
 * status column does not tell (self-hosted activates password sign-ups
 * without any email), so no row is assumed proven. Sign-ins through SSO or an
 * OAuth provider fill it on the next login; anyone else proves it the first
 * time it matters (joining an organization by email domain).
 */
export class AddUserEmailVerifiedAt2026121400000000 implements MigrationInterface {
    name = 'AddUserEmailVerifiedAt2026121400000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "email_verified_at" TIMESTAMP WITH TIME ZONE`,
        );
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `ALTER TABLE "users" DROP COLUMN IF EXISTS "email_verified_at"`,
        );
    }
}
