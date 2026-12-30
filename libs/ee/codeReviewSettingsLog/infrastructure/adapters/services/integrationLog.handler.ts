import { Injectable } from '@nestjs/common';
import {
    UnifiedLogHandler,
    BaseLogParams,
    ChangedDataToExport,
} from './unifiedLog.handler';
import {
    ActionType,
    ConfigLevel,
} from '@libs/core/infrastructure/config/types/general/codeReviewSettingsLog.type';

/** What an edit changed, per field, so each change reaches the log once. */
export interface IntegrationLogChanges {
    name?: { previous: string | null; current: string | null };
    reviewEnabled?: { previous: boolean; current: boolean };
    access?: { previous: string[]; current: string[] };
    credentials?: boolean;
}

export interface IntegrationLogParams extends BaseLogParams {
    integration: {
        platform: string;
        integrationCategory: string;
        name?: string | null;
        reviewEnabled?: boolean;
        authIntegration?: {
            authDetails?: {
                org?: string;
                accountType?: string;
                authMode?: string;
            };
        };
    };
    changes?: IntegrationLogChanges;
}

@Injectable()
export class IntegrationLogHandler {
    constructor(private readonly unifiedLogHandler: UnifiedLogHandler) {}

    public async logIntegrationAction(
        params: IntegrationLogParams,
    ): Promise<void> {
        const { integration, actionType, changes } = params;
        const entityName = this.entityName(integration);
        const changedData = changes
            ? this.describeChanges(params, entityName)
            : [];

        if (changedData.length > 0) {
            await this.unifiedLogHandler.saveLogEntry({
                ...params,
                actionType,
                configLevel: ConfigLevel.GLOBAL,
                repository: undefined,
                changedData,
            });
            return;
        }

        const { oldData, newData } = this.prepareIntegrationData(
            integration,
            actionType,
        );

        await this.unifiedLogHandler.logAction({
            ...params,
            configLevel: ConfigLevel.GLOBAL,
            entityType: 'integration',
            entityName,
            oldData,
            newData,
        });
    }

    private entityName(
        integration: IntegrationLogParams['integration'],
    ): string {
        const platformName = this.formatPlatformName(integration.platform);
        const organization = integration.authIntegration?.authDetails?.org;
        const connectionName = integration.name?.trim();

        return (
            platformName +
            (organization ? ` (${organization})` : '') +
            (connectionName ? ` - ${connectionName}` : '')
        );
    }

    private describeChanges(
        params: IntegrationLogParams,
        entityName: string,
    ): ChangedDataToExport[] {
        const { changes, integration, userInfo } = params;
        if (!changes) return [];

        const email = userInfo.userEmail;
        const connection = integration.name?.trim() || entityName;
        const changedData: ChangedDataToExport[] = [];

        if (changes.name) {
            const { previous, current } = changes.name;
            const description =
                previous && current
                    ? `User ${email} renamed Git connection "${previous}" to "${current}"`
                    : previous
                      ? `User ${email} cleared the name of Git connection "${previous}"`
                      : `User ${email} named Git connection "${current}"`;
            changedData.push({
                actionDescription: 'Integration Renamed',
                previousValue: { name: previous },
                currentValue: { name: current },
                description,
            });
        }

        if (changes.reviewEnabled) {
            const { previous, current } = changes.reviewEnabled;
            changedData.push({
                actionDescription: 'Integration Reviews Updated',
                previousValue: { reviewEnabled: previous },
                currentValue: { reviewEnabled: current },
                description: `User ${email} ${current ? 'enabled' : 'disabled'} reviews for Git connection "${connection}"`,
            });
        }

        if (changes.access) {
            const { previous, current } = changes.access;
            const added = current.filter((id) => !previous.includes(id));
            const removed = previous.filter((id) => !current.includes(id));
            const parts: string[] = [];
            if (added.length > 0) {
                parts.push(
                    `granted access to ${added.length} member${added.length === 1 ? '' : 's'}`,
                );
            }
            if (removed.length > 0) {
                parts.push(
                    `revoked access from ${removed.length} member${removed.length === 1 ? '' : 's'}`,
                );
            }
            if (parts.length > 0) {
                changedData.push({
                    actionDescription: 'Integration Access Updated',
                    previousValue: { userIds: previous },
                    currentValue: { userIds: current },
                    description: `User ${email} ${parts.join(' and ')} for Git connection "${connection}"`,
                });
            }
        }

        if (changes.credentials) {
            changedData.push({
                actionDescription: 'Integration Credentials Updated',
                previousValue: null,
                currentValue: null,
                description: `User ${email} updated the credentials of Git connection "${connection}"`,
            });
        }

        return changedData;
    }

    private prepareIntegrationData(
        integration: IntegrationLogParams['integration'],
        actionType: ActionType,
    ): { oldData: any; newData: any } {
        const integrationData = {
            platform: integration.platform,
            integrationCategory: integration.integrationCategory,
            name: integration.name ?? null,
            organizationName: integration.authIntegration?.authDetails?.org,
            accountType: integration.authIntegration?.authDetails?.accountType,
            authMode: integration.authIntegration?.authDetails?.authMode,
        };

        return {
            oldData: actionType === ActionType.DELETE ? integrationData : null,
            newData: actionType === ActionType.CREATE ? integrationData : null,
        };
    }

    private formatPlatformName(platform: string): string {
        const platformNames = {
            GITHUB: 'GitHub',
            GITLAB: 'GitLab',
            BITBUCKET: 'Bitbucket',
            AZURE: 'Azure DevOps',
        };
        return platformNames[platform] || platform;
    }
}
