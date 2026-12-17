import { axiosAuthorized } from "src/core/utils/axios";

import { USER_LOGS_PATHS } from ".";
import type { UserLogsResponse } from "./types";

type Params = {
    page?: number;
    limit?: number;
    teamId?: string;
    action?: "add" | "create" | "edit" | "delete" | "clone";
    configLevel?: "main" | "global" | "repository";
    userId?: string;
    userEmail?: string;
    repositoryId?: string;
    startDate?: string;
    endDate?: string;
    search?: string;
};

// A POST so the search text stays out of the URL, where the cloud WAF refuses
// text such as `docs/*`.
export const getUserLogs = (params: Params = {}) => {
    return axiosAuthorized
        .post<{ data: UserLogsResponse }>(USER_LOGS_PATHS.SEARCH_LOGS, params)
        .then((r) => r.data);
};
