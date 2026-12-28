import { createLogger } from '@libs/core/log/logger';
import type { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';

import type { CodeManagementPort, PublishRepository } from '../domain/runtime-publish.ports';

/**
 * The org and team pinned to the Git connection that serves the repository, so a team with two connections of one platform
 * still publishes through the right one. Unpinned when the port cannot tell or no single connection lists it: the calls then
 * resolve by org and team as before.
 */
export async function withConnectionOf(
    codeManagement: Pick<CodeManagementPort, 'connectionIdFor'>,
    team: { organizationId: string; teamId: string },
    repository: Pick<PublishRepository, 'id' | 'name' | 'fullName'>,
): Promise<OrganizationAndTeamData> {
    const integrationId = await codeManagement.connectionIdFor?.(team, { id: repository.id, fullName: repository.fullName, name: repository.name }).catch((e: unknown) => {
        // Unpinned on a failed lookup: the calls resolve by org and team, as when the port cannot tell.
        createLogger('RuntimePublish').warn({ message: 'connectionIdFor failed: publishing unpinned to a Git connection', context: 'withConnectionOf', error: e as Error });
        return undefined;
    });
    return integrationId ? { ...team, integrationId } : team;
}
