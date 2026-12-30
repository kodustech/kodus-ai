import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';

import { ActionType } from '@libs/core/infrastructure/config/types/general/codeReviewSettingsLog.type';
import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import { createLogger } from '@libs/core/log/logger';
import { AuditLogEvents } from '@libs/ee/codeReviewSettingsLog/events/audit-log.events';
import { ConnectionAccessService } from '@libs/identity/infrastructure/adapters/services/permissions/connection-access.service';

/** Owners decide which members read each Git connection. */
@Injectable()
export class ConnectionAccessUseCase {
    private readonly logger = createLogger(ConnectionAccessUseCase.name);

    constructor(
        private readonly connectionAccessService: ConnectionAccessService,

        private readonly eventEmitter: EventEmitter2,

        // HTTP-only: called from /integration/connections/:connectionId/access.
        @Inject(REQUEST)
        private readonly request: UserRequest,
    ) {}

    async list(params: {
        teamId: string;
        connectionId: string;
    }): Promise<{ userIds: string[] }> {
        await this.assertInWorkspace(params);
        return {
            userIds: await this.connectionAccessService.listGrants(
                params.connectionId,
            ),
        };
    }

    async replace(params: {
        teamId: string;
        connectionId: string;
        userIds: string[];
    }): Promise<{ userIds: string[] }> {
        const organizationId = await this.assertInWorkspace(params);

        const wanted = await this.connectionAccessService.membersOfOrganization(
            organizationId,
            [...new Set(params.userIds ?? [])],
        );

        // Read the connection for the audit entry before writing the grants,
        // so a lookup failure cannot leave a committed change unaudited.
        const connection =
            await this.connectionAccessService.connectionAuditInfo(
                organizationId,
                params.teamId,
                params.connectionId,
            );

        const { granted: added, revoked: removed } =
            await this.connectionAccessService.replaceGrants(
                params.connectionId,
                wanted,
            );

        this.logger.log({
            message: 'connection_access_changed',
            context: ConnectionAccessUseCase.name,
            metadata: {
                organizationId,
                teamId: params.teamId,
                integrationId: params.connectionId,
                granted: added,
                revoked: removed,
                actorUserId: this.request.user.uuid,
            },
        });

        if (added.length > 0 || removed.length > 0) {
            if (connection) {
                const addedIds = new Set(added);
                const currentUserIds = [...wanted].sort();
                const previousUserIds = [
                    ...wanted.filter((id) => !addedIds.has(id)),
                    ...removed,
                ].sort();
                this.eventEmitter.emit(AuditLogEvents.INTEGRATION, {
                    organizationAndTeamData: {
                        organizationId,
                        teamId: params.teamId,
                    },
                    userInfo: {
                        userId: this.request.user.uuid,
                        userEmail: this.request.user.email,
                    },
                    integration: {
                        platform: connection.platform,
                        integrationCategory:
                            connection.integrationCategory ?? 'CODE_MANAGEMENT',
                        name: connection.name,
                        authIntegration: connection.authIntegration,
                    },
                    changes: {
                        access: {
                            previous: previousUserIds,
                            current: currentUserIds,
                        },
                    },
                    actionType: ActionType.EDIT,
                });
            }
        }

        return { userIds: wanted };
    }

    private async assertInWorkspace(params: {
        teamId: string;
        connectionId: string;
    }): Promise<string> {
        const organizationId = this.request.user.organization.uuid;
        const found = await this.connectionAccessService.connectionInWorkspace(
            organizationId,
            params.teamId,
            params.connectionId,
        );
        if (!found) {
            throw new NotFoundException('Git connection not found.');
        }
        return organizationId;
    }
}
