import { pathToApiUrl } from "src/core/utils/helpers";

export const DATA_DELETION_PATHS = {
    ORGANIZATION_PREVIEW: pathToApiUrl("/organization/deletion/preview"),
    ORGANIZATION: pathToApiUrl("/organization/deletion"),
    OWN_ACCOUNT: pathToApiUrl("/user/me"),
} as const;
