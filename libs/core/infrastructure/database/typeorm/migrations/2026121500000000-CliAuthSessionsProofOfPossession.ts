import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Browser login proof columns. `code_challenge` is the S256 hash of a
 * verifier only the CLI holds, sent when the session opens. `auth_code_hash`
 * is the hash of a one-time code minted when the user authorizes, handed to
 * the CLI through the loopback redirect. Releasing the tokens needs both.
 */
export class CliAuthSessionsProofOfPossession2026121500000000 implements MigrationInterface {
    name = 'CliAuthSessionsProofOfPossession2026121500000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `ALTER TABLE "cli_auth_sessions" ADD COLUMN IF NOT EXISTS "code_challenge" varchar(64)`,
        );
        await queryRunner.query(
            `ALTER TABLE "cli_auth_sessions" ADD COLUMN IF NOT EXISTS "auth_code_hash" varchar(64)`,
        );
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `ALTER TABLE "cli_auth_sessions" DROP COLUMN IF EXISTS "auth_code_hash"`,
        );
        await queryRunner.query(
            `ALTER TABLE "cli_auth_sessions" DROP COLUMN IF EXISTS "code_challenge"`,
        );
    }
}
