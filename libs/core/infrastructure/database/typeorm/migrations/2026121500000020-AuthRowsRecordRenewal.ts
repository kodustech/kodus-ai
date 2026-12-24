import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `rotatedAt` is when a renewal exchanged the refresh token for its
 * successor. A session that was ended (sign-out, password change) keeps it
 * null, so the two are told apart. `authDetails` held a copy of the token
 * the sign-in provider issued, which nothing reads: the stored copies go.
 */
export class AuthRowsRecordRenewal2026121500000020 implements MigrationInterface {
    name = 'AuthRowsRecordRenewal2026121500000020';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `ALTER TABLE "auth" ADD COLUMN IF NOT EXISTS "rotatedAt" TIMESTAMP WITH TIME ZONE`,
        );
        await queryRunner.query(
            `UPDATE "auth" SET "authDetails" = NULL WHERE "authDetails" IS NOT NULL`,
        );
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `ALTER TABLE "auth" DROP COLUMN IF EXISTS "rotatedAt"`,
        );
    }
}
