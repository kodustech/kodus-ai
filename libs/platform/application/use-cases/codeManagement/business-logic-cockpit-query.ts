import { BadRequestException } from '@nestjs/common';

import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';

/** What the Cockpit's "Delivered as asked" reads take: its period and pickers. */
export interface CockpitQuery {
    startDate?: string;
    endDate?: string;
    teamId?: string;
    /** The Cockpit's repository picker: `owner/name`. */
    repository?: string;
}

export interface CockpitScope {
    organizationId: string;
    startDate: Date;
    endDate: Date;
    teamId?: string;
    /** Only these repositories; every one when absent. */
    repositoryIds?: string[];
    repositoryName?: string;
}

/**
 * The period and repositories one Cockpit read covers, for the caller: every
 * repository for an org-wide role, its own for a repository admin. `null`
 * when the caller may read none, so there is nothing to count.
 */
export async function cockpitScope(
    authorization: AuthorizationService,
    request: UserRequest,
    query: CockpitQuery,
): Promise<CockpitScope | null> {
    const organizationId = request?.user?.organization?.uuid;
    if (!organizationId) {
        throw new BadRequestException('Organization not found');
    }
    const startDate = new Date(query.startDate ?? '');
    const endDate = new Date(query.endDate ?? '');
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
        throw new BadRequestException('startDate and endDate must be dates');
    }
    // The end date names a whole day.
    endDate.setUTCHours(23, 59, 59, 999);

    const readable = await authorization.getRepositoryScope({
        user: request.user,
        action: Action.Read,
        resource: ResourceType.Cockpit,
    });
    if (readable !== null && !readable.length) {
        return null;
    }
    return {
        organizationId,
        startDate,
        endDate,
        teamId: query.teamId,
        ...(readable ? { repositoryIds: readable } : {}),
        ...(query.repository?.trim()
            ? { repositoryName: query.repository.trim() }
            : {}),
    };
}
