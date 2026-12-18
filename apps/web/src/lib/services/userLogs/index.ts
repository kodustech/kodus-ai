import { pathToApiUrl } from "src/core/utils/helpers";

export const USER_LOGS_PATHS = {
    SEARCH_LOGS: pathToApiUrl("/user-log/code-review-settings/search"),
} as const;
