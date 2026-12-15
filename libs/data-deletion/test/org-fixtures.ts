import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';

export interface SeededUser {
    uuid: string;
    email: string;
}

/**
 * Seeds an organization with one team, and users with the Postgres rows a
 * real account has (team member, profile, auth, permissions, a CLI auth
 * session). Every value is synthetic.
 */
export class OrgFixtures {
    readonly organizations: string[] = [];

    constructor(private readonly db: DataSource) {}

    async organization(): Promise<{ organizationId: string; teamId: string }> {
        const organizationId = randomUUID();
        const teamId = randomUUID();
        await this.db.query(
            `INSERT INTO organizations (uuid, name, status) VALUES ($1, $2, true)`,
            [organizationId, `org-${organizationId.slice(0, 8)}`],
        );
        await this.db.query(
            `INSERT INTO teams (uuid, name, organization_id, status) VALUES ($1, $2, $3, 'active')`,
            [teamId, `team-${teamId.slice(0, 8)}`, organizationId],
        );
        this.organizations.push(organizationId);
        return { organizationId, teamId };
    }

    async user(
        org: { organizationId: string; teamId: string },
        role: Role,
        status: STATUS = STATUS.ACTIVE,
    ): Promise<SeededUser> {
        const uuid = randomUUID();
        const email = `user-${uuid}@example.com`;
        await this.db.query(
            `INSERT INTO users (uuid, email, password, role, status, organization_id)
             VALUES ($1, $2, 'not-a-real-hash', $3, $4, $5)`,
            [uuid, email, role, status, org.organizationId],
        );
        await this.db.query(
            `INSERT INTO team_member (uuid, name, user_id, team_id, organization_id, status, "teamRole")
             VALUES ($1, 'member', $2, $3, $4, true, 'team_member')`,
            [randomUUID(), uuid, org.teamId, org.organizationId],
        );
        await this.db.query(
            `INSERT INTO profiles (uuid, name, user_id) VALUES ($1, 'profile', $2)`,
            [randomUUID(), uuid],
        );
        await this.db.query(
            `INSERT INTO auth (uuid, "refreshToken", "userUuid", used, "authProvider")
             VALUES ($1, $2, $3, false, 'credentials')`,
            [randomUUID(), `refresh-${uuid}`, uuid],
        );
        await this.db.query(
            `INSERT INTO permissions (uuid, permissions, user_id) VALUES ($1, '{}', $2)`,
            [randomUUID(), uuid],
        );
        await this.db.query(
            `INSERT INTO cli_auth_sessions (uuid, state, mode, status, access_token, refresh_token, user_id, user_email, expires_at)
             VALUES ($1, $2, 'loopback', 'completed', 'cli-access', 'cli-refresh', $3, $4, now() + interval '1 day')`,
            [randomUUID(), `state-${uuid.slice(0, 8)}`, uuid, email],
        );
        return { uuid, email };
    }

    /** A notification delivery of the organization, optionally addressed to a user. */
    async notification(
        organizationId: string,
        text: string,
        recipient?: SeededUser,
    ): Promise<string> {
        const uuid = randomUUID();
        await this.db.query(
            `INSERT INTO notification_deliveries
                (uuid, event, criticality, channel, title, body, category, "correlationId", organization_id, recipient_user_id, "recipientEmail")
             VALUES ($1, 'org.member_removed', 'informational', 'in_app', $2, $2, 'members', $6, $3, $4, $5)`,
            [
                uuid,
                text,
                organizationId,
                recipient?.uuid ?? null,
                recipient?.email ?? null,
                `corr-${uuid}`,
            ],
        );
        return uuid;
    }

    async notificationRow(
        uuid: string,
    ): Promise<{ title: string; body: string; recipientEmail: string | null }> {
        const [row] = await this.db.query(
            `SELECT title, body, "recipientEmail" FROM notification_deliveries WHERE uuid = $1`,
            [uuid],
        );
        return row;
    }

    /**
     * The rows the fence switches off: a Git integration, a team CLI key,
     * an SSO config, the auto-join parameter, and one PENDING and one
     * PROCESSING workflow job.
     */
    async switchables(org: {
        organizationId: string;
        teamId: string;
    }): Promise<{ pendingJob: string; processingJob: string }> {
        await this.db.query(
            `INSERT INTO integrations (uuid, status, platform, "integrationCategory", organization_id, team_id, "reviewEnabled")
             VALUES ($1, true, 'GITHUB', 'CODE_MANAGEMENT', $2, $3, true)`,
            [randomUUID(), org.organizationId, org.teamId],
        );
        await this.db.query(
            `INSERT INTO team_cli_key (uuid, name, "keyHash", active, team_id)
             VALUES ($1, 'ci', $2, true, $3)`,
            [randomUUID(), `hash-${randomUUID()}`, org.teamId],
        );
        await this.db.query(
            `INSERT INTO sso_config (uuid, protocol, active, domains, provider_config, organization_id)
             VALUES ($1, 'saml', true, '{example.com}', '{}', $2)`,
            [randomUUID(), org.organizationId],
        );
        await this.db.query(
            `INSERT INTO organization_parameters (uuid, "configKey", "configValue", organization_id)
             VALUES ($1, 'auto_join_config', '{"enabled": true}', $2)`,
            [randomUUID(), org.organizationId],
        );
        const job = async (status: string) => {
            const uuid = randomUUID();
            await this.db.query(
                `INSERT INTO kodus_workflow.workflow_jobs
                    (uuid, "correlationId", "workflowType", "handlerType", status, "organizationId", "teamId")
                 VALUES ($1, $5, 'CODE_REVIEW', 'PIPELINE_ASYNC', $2, $3, $4)`,
                [uuid, status, org.organizationId, org.teamId, `corr-${uuid}`],
            );
            return uuid;
        };
        return {
            pendingJob: await job('PENDING'),
            processingJob: await job('PROCESSING'),
        };
    }

    /** A Git connection with its repository list. */
    async gitConnection(
        org: { organizationId: string; teamId: string },
        input: {
            platform: string;
            repositoryIds: string[];
            status?: boolean;
            authDetails?: Record<string, unknown>;
        },
    ): Promise<string> {
        const auth = randomUUID();
        await this.db.query(
            `INSERT INTO auth_integrations (uuid, status, "authDetails", organization_id, team_id)
             VALUES ($1, true, $2, $3, $4)`,
            [
                auth,
                JSON.stringify(input.authDetails ?? { authMode: 'token' }),
                org.organizationId,
                org.teamId,
            ],
        );
        const integration = randomUUID();
        await this.db.query(
            `INSERT INTO integrations (uuid, status, platform, "integrationCategory", organization_id, team_id, auth_integration_id, "reviewEnabled")
             VALUES ($1, $2, $3, 'CODE_MANAGEMENT', $4, $5, $6, true)`,
            [
                integration,
                input.status ?? true,
                input.platform,
                org.organizationId,
                org.teamId,
                auth,
            ],
        );
        await this.db.query(
            `INSERT INTO integration_configs (uuid, "configKey", "configValue", integration_id, team_id)
             VALUES ($1, 'repositories', $2, $3, $4)`,
            [
                randomUUID(),
                JSON.stringify(
                    input.repositoryIds.map((id) => ({
                        id,
                        name: `repo-${id}`,
                    })),
                ),
                integration,
                org.teamId,
            ],
        );
        return integration;
    }

    async one<T = Record<string, unknown>>(
        sql: string,
        params: unknown[],
    ): Promise<T | undefined> {
        const [row] = await this.db.query(sql, params);
        return row;
    }

    async userExists(uuid: string): Promise<boolean> {
        const rows = await this.db.query(
            `SELECT 1 FROM users WHERE uuid = $1`,
            [uuid],
        );
        return rows.length > 0;
    }

    async count(table: string, column: string, value: string): Promise<number> {
        const [{ n }] = await this.db.query(
            `SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`,
            [value],
        );
        return n;
    }

    /** Removes everything seeded, in foreign-key order. */
    async cleanup(): Promise<void> {
        for (const organizationId of this.organizations) {
            const users = `SELECT uuid FROM users WHERE organization_id = $1`;
            const teams = `SELECT uuid FROM teams WHERE organization_id = $1`;
            await this.db.query(
                `DELETE FROM organization_deletions WHERE "organizationId" = $1`,
                [organizationId],
            );
            await this.db.query(
                `DELETE FROM kodus_workflow.human_review_labels WHERE target->'organizationAndTeamData'->>'organizationId' = $1`,
                [organizationId],
            );
            await this.db.query(
                `DELETE FROM kodus_workflow.workflow_jobs WHERE "organizationId" = $1`,
                [organizationId],
            );
            await this.db.query(
                `DELETE FROM integration_configs WHERE integration_id IN (SELECT uuid FROM integrations WHERE organization_id = $1)`,
                [organizationId],
            );
            await this.db.query(
                `DELETE FROM integrations WHERE organization_id = $1`,
                [organizationId],
            );
            await this.db.query(
                `DELETE FROM auth_integrations WHERE organization_id = $1`,
                [organizationId],
            );
            await this.db.query(
                `DELETE FROM team_cli_key WHERE team_id IN (${teams})`,
                [organizationId],
            );
            await this.db.query(
                `DELETE FROM sso_config WHERE organization_id = $1`,
                [organizationId],
            );
            await this.db.query(
                `DELETE FROM organization_parameters WHERE organization_id = $1`,
                [organizationId],
            );
            await this.db.query(
                `DELETE FROM cli_auth_sessions WHERE user_id IN (${users})`,
                [organizationId],
            );
            for (const [table, column] of [
                ['permissions', 'user_id'],
                ['profiles', 'user_id'],
                ['auth', '"userUuid"'],
            ]) {
                await this.db.query(
                    `DELETE FROM ${table} WHERE ${column} IN (${users})`,
                    [organizationId],
                );
            }
            await this.db.query(
                `DELETE FROM notification_deliveries WHERE organization_id = $1`,
                [organizationId],
            );
            await this.db.query(
                `DELETE FROM team_member WHERE organization_id = $1`,
                [organizationId],
            );
            await this.db.query(
                `DELETE FROM users WHERE organization_id = $1`,
                [organizationId],
            );
            await this.db.query(
                `DELETE FROM teams WHERE organization_id = $1`,
                [organizationId],
            );
            await this.db.query(`DELETE FROM organizations WHERE uuid = $1`, [
                organizationId,
            ]);
        }
    }
}
