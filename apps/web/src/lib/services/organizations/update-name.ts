import { axiosAuthorized } from "src/core/utils/axios";

import { ORGANIZATIONS_PATHS } from ".";

export const updateOrganizationName = (name: string) =>
    axiosAuthorized.patch<{ name: string }>(
        ORGANIZATIONS_PATHS.ORGANIZATION_NAME,
        { name },
    );
