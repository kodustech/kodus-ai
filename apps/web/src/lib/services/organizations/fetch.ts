import { authorizedFetch } from '@services/fetch';

import { ORGANIZATIONS_PATHS } from '.';

export const getOrganizationId = async () => {
    const { auth } = await import('src/core/config/auth');
    const session = await auth();
    return session?.user?.organizationId!;
};

export const getOrganizationName = () =>
    authorizedFetch<string>(ORGANIZATIONS_PATHS.ORGANIZATION_NAME);

export const getOrganizationLanguage = (teamId: string) =>
    authorizedFetch<{ language: string }>(
        ORGANIZATIONS_PATHS.ORGANIZATION_LANGUAGE,
        {
            params: { teamId },
        },
    );
