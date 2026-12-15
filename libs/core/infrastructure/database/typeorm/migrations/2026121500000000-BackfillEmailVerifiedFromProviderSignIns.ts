import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * An account that already signed in through an OAuth provider or SSO proved
 * its address then: its first such sign-in is recorded as the proof. Without
 * it, every one of these accounts would take its next provider sign-in as a
 * first proof (password replaced, sessions ended). Accounts that only ever
 * signed in with a password keep no proof, as before.
 */
export class BackfillEmailVerifiedFromProviderSignIns2026121500000000 implements MigrationInterface {
    name = 'BackfillEmailVerifiedFromProviderSignIns2026121500000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `UPDATE "users" AS u
                SET "email_verified_at" = proven.first_at AT TIME ZONE 'UTC'
               FROM (
                    SELECT "userUuid" AS user_id, MIN("createdAt") AS first_at
                      FROM "auth"
                     WHERE "authProvider" IN ('github', 'gitlab', 'google', 'sso')
                       AND "userUuid" IS NOT NULL
                     GROUP BY "userUuid"
               ) AS proven
              WHERE u."uuid" = proven.user_id
                AND u."email_verified_at" IS NULL`,
        );
    }

    public async down(): Promise<void> {
        // Not reversible: a backfilled proof cannot be told apart from one
        // recorded at sign-in.
    }
}
