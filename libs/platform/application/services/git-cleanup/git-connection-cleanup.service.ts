import { Injectable } from '@nestjs/common';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { createLogger } from '@libs/core/log/logger';
import {
    WebhookCleanupResult,
    classifyCleanupError,
    cleanupResult,
} from '@libs/platform/domain/platformIntegrations/types/codeManagement/webhook-cleanup.type';
import { PlatformIntegrationFactory } from '@libs/platform/infrastructure/adapters/services/platformIntegration.factory';

export interface GitConnectionRef {
    organizationId: string;
    teamId: string;
    integrationId: string;
    platform: PlatformType;
}

/**
 * Removes Kodus from one Git connection's provider without a request
 * context. It names the connection, so a connection the deletion fence
 * already switched off still authenticates, and it never throws: whatever
 * happened comes back as results.
 */
@Injectable()
export class GitConnectionCleanupService {
    private readonly logger = createLogger(GitConnectionCleanupService.name);

    constructor(private readonly factory: PlatformIntegrationFactory) {}

    async cleanup(
        connection: GitConnectionRef,
    ): Promise<WebhookCleanupResult[]> {
        const organizationAndTeamData = {
            organizationId: connection.organizationId,
            teamId: connection.teamId,
            integrationId: connection.integrationId,
        };
        try {
            const provider = this.factory.getCodeManagementService(
                connection.platform,
            );
            return (
                (await provider.deleteWebhook({ organizationAndTeamData })) ??
                []
            );
        } catch (error) {
            const outcome = classifyCleanupError(error);
            this.logger.error({
                message: 'Git connection cleanup failed',
                context: GitConnectionCleanupService.name,
                error,
                metadata: {
                    ...organizationAndTeamData,
                    platform: connection.platform,
                    outcome,
                },
            });
            return [
                cleanupResult('connection', connection.integrationId, outcome, {
                    detail: (error as Error)?.message,
                }),
            ];
        }
    }
}
