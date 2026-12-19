import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds `git_connection_plan_reservation` to the `parameters_configkey_enum`
 * Postgres enum: where a workspace plan goes after the Git connection
 * holding it was reset (the next connection added, or a remaining one).
 * No row is written; a workspace without one has no plan reserved.
 */
export class AddGitConnectionPlanReservationParamEnum2026120700000000 implements MigrationInterface {
    name = 'AddGitConnectionPlanReservationParamEnum2026120700000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            DO $$ BEGIN
                IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'parameters_configkey_enum') THEN
                    IF NOT EXISTS (
                        SELECT 1 FROM pg_enum
                        WHERE enumlabel = 'git_connection_plan_reservation'
                        AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'parameters_configkey_enum')
                    ) THEN
                        ALTER TYPE "public"."parameters_configkey_enum"
                        ADD VALUE 'git_connection_plan_reservation';
                    END IF;
                END IF;
            END $$;
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            DO $$ BEGIN
                IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'parameters_configkey_enum') THEN
                    IF EXISTS (
                        SELECT 1 FROM pg_enum
                        WHERE enumlabel = 'git_connection_plan_reservation'
                        AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'parameters_configkey_enum')
                    ) THEN
                        DELETE FROM "parameters" WHERE "configKey" = 'git_connection_plan_reservation';

                        ALTER TYPE "public"."parameters_configkey_enum" RENAME TO "parameters_configkey_enum_old";

                        EXECUTE (
                            SELECT 'CREATE TYPE "public"."parameters_configkey_enum" AS ENUM (' ||
                            string_agg(quote_literal(enumlabel), ', ' ORDER BY enumsortorder) ||
                            ')'
                            FROM pg_enum
                            WHERE enumtypid = (SELECT oid FROM pg_type WHERE typname = 'parameters_configkey_enum_old')
                            AND enumlabel <> 'git_connection_plan_reservation'
                        );

                        ALTER TABLE "parameters"
                        ALTER COLUMN "configKey" TYPE "public"."parameters_configkey_enum"
                        USING "configKey"::"text"::"public"."parameters_configkey_enum";

                        DROP TYPE "public"."parameters_configkey_enum_old";
                    END IF;
                END IF;
            END $$;
        `);
    }
}
