import type { MigrationInterface, QueryRunner } from 'typeorm';

export class EnvironmentConfiguration2026120500000000 implements MigrationInterface {
    async up(runner: QueryRunner) {
        await runner.query(`
            ALTER TABLE runtime_environments ADD COLUMN configuration_setup_revision text, ADD CONSTRAINT runtime_environments_organization_id_uuid_key UNIQUE (organization_id, uuid);
            CREATE TABLE runtime_environment_configuration_revisions (
                sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                organization_id varchar(128) NOT NULL, environment_id uuid NOT NULL, revision uuid NOT NULL UNIQUE,
                previous_suite_overrides jsonb NOT NULL,
                FOREIGN KEY (organization_id, environment_id) REFERENCES runtime_environments (organization_id, uuid) ON DELETE CASCADE
            );
            CREATE INDEX ON runtime_environment_configuration_revisions (organization_id, environment_id, sequence DESC);
            CREATE TABLE runtime_environment_variables (
                id uuid PRIMARY KEY, organization_id varchar(128) NOT NULL, environment_id uuid NOT NULL,
                name varchar(64) NOT NULL, kind text NOT NULL CHECK (kind IN ('plain','secret')),
                scope text NOT NULL CHECK (scope IN ('app','e2e','both')), plain_value text,
                secret_ref uuid, secret_version integer, version integer NOT NULL CHECK (version > 0),
                updated_by uuid NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
                FOREIGN KEY (organization_id, environment_id) REFERENCES runtime_environments (organization_id, uuid) ON DELETE CASCADE,
                UNIQUE (organization_id, environment_id, name), UNIQUE (organization_id, environment_id, id),
                CHECK ((kind = 'plain') = (plain_value IS NOT NULL)),
                CHECK ((kind = 'secret') = (secret_ref IS NOT NULL)),
                CHECK ((secret_ref IS NULL) = (secret_version IS NULL))
            );
            CREATE TABLE runtime_environment_auth_accounts (
                id uuid PRIMARY KEY, organization_id varchar(128) NOT NULL, environment_id uuid NOT NULL,
                role varchar(32) NOT NULL, method text NOT NULL CHECK (method IN ('email_password','header_token','login_command')),
                login_url text, email text, header text, scheme text, service text, secret_ref uuid, secret_version integer,
                variable_id uuid, email_env varchar(64), password_env varchar(64), token_env varchar(64), login_command text,
                version integer NOT NULL CHECK (version > 0), updated_by uuid NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
                FOREIGN KEY (organization_id, environment_id) REFERENCES runtime_environments (organization_id, uuid) ON DELETE CASCADE,
                FOREIGN KEY (organization_id, environment_id, variable_id) REFERENCES runtime_environment_variables (organization_id, environment_id, id),
                UNIQUE (organization_id, environment_id, role),
                CHECK ((secret_ref IS NULL) = (secret_version IS NULL)),
                CHECK (num_nonnulls(secret_ref, variable_id) = CASE WHEN method = 'login_command' THEN 0 ELSE 1 END)
            );
            CREATE TABLE runtime_environment_configuration_audit (
                revision bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, organization_id varchar(128) NOT NULL,
                environment_id uuid NOT NULL, binding_id uuid NOT NULL, action text NOT NULL, actor uuid NOT NULL,
                at timestamptz NOT NULL DEFAULT now(), version integer NOT NULL,
                FOREIGN KEY (organization_id, environment_id) REFERENCES runtime_environments (organization_id, uuid) ON DELETE CASCADE
            );
        `);
    }

    async down(runner: QueryRunner) {
        await runner.query(`
            DROP TABLE runtime_environment_configuration_revisions, runtime_environment_configuration_audit, runtime_environment_auth_accounts, runtime_environment_variables;
            ALTER TABLE runtime_environments DROP COLUMN configuration_setup_revision, DROP CONSTRAINT runtime_environments_organization_id_uuid_key;
        `);
    }
}
