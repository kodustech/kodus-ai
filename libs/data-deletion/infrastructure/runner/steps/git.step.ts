import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { GitConnectionCleanupService } from '@libs/platform/application/services/git-cleanup/git-connection-cleanup.service';
import {
    WebhookCleanupResult,
    isFinalCleanupOutcome,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/webhook-cleanup.type';

import {
    DeletionStep,
    DeletionStepContext,
    DeletionStepOutcome,
} from '../deletion-step';

const RETRY_BASE_MS = 5 * 60_000;
const RETRY_CAP_MS = 3_600_000;

interface ConnectionRow {
    uuid: string;
    platform: PlatformType;
    teamId: string;
}

type ConnectionState = { platform: string; results: WebhookCleanupResult[] };

/**
 * Removes Kodus from every Git connection's provider: the GitHub App is
 * uninstalled unless another active credential uses the installation, and
 * repository hooks are removed unless another organization's active
 * connection lists the repository. Connections the fence switched off are
 * included. A connection with a transient failure is retried with growing
 * delays until it resolves; revoked access is final and goes to the
 * customer as something to remove by hand.
 */
@Injectable()
export class GitStep implements DeletionStep {
    readonly name = 'git';

    constructor(
        @InjectDataSource()
        private readonly dataSource: DataSource,
        private readonly cleanup: GitConnectionCleanupService,
    ) {}

    async run(context: DeletionStepContext): Promise<DeletionStepOutcome> {
        const previous =
            (context.state?.data?.connections as Record<
                string,
                ConnectionState
            >) ?? {};
        const retries = Number(context.state?.data?.retries ?? 0);

        const rows: ConnectionRow[] = await this.dataSource.query(
            `SELECT uuid, platform::text AS platform, team_id AS "teamId"
               FROM integrations
              WHERE organization_id = $1 AND "integrationCategory" = 'CODE_MANAGEMENT'
              ORDER BY "createdAt"`,
            [context.organizationId],
        );

        const connections: Record<string, ConnectionState> = { ...previous };
        for (const row of rows) {
            const done = previous[row.uuid]?.results?.every((r) =>
                isFinalCleanupOutcome(r.outcome),
            );
            if (done) continue;
            connections[row.uuid] = {
                platform: row.platform,
                results: await this.cleanup.cleanup({
                    organizationId: context.organizationId,
                    teamId: row.teamId,
                    integrationId: row.uuid,
                    platform: row.platform,
                }),
            };
            await context.checkpoint({ connections, retries });
        }

        context.report.git = connections;
        context.report.manualCleanup = Object.values(connections).flatMap(
            (connection) =>
                connection.results
                    .filter((r) => r.outcome === 'auth_revoked')
                    .map((r) => ({
                        provider: connection.platform,
                        target: r.label ?? r.target,
                    })),
        );

        const pending = Object.entries(connections).filter(([, c]) =>
            c.results.some((r) => !isFinalCleanupOutcome(r.outcome)),
        );
        if (!pending.length) {
            return { status: 'done', data: { connections } };
        }
        const delay = Math.min(RETRY_BASE_MS * 2 ** retries, RETRY_CAP_MS);
        return {
            status: 'wait',
            until: new Date(Date.now() + delay),
            reason: `${pending.length} connection(s) with transient provider errors`,
            data: { connections, retries: retries + 1 },
        };
    }
}
