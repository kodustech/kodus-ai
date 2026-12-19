import { authorizedFetch } from "@services/fetch";
import { IntegrationCategory } from "src/core/types";

import { INTEGRATION_CONFIG } from ".";
import type { IntegrationConfig } from "./types";
import { selectedRepositoriesFrom } from "./utils";

const readConfig = ({
    view,
    teamId,
    integrationCategory = IntegrationCategory.CODE_MANAGEMENT,
    connectionId,
}: {
    view?: "repository-list";
    teamId: string;
    integrationCategory?: IntegrationCategory;
    /** A Git connection of the workspace; every connection when absent. */
    connectionId?: string;
}) => {
    return authorizedFetch<Array<IntegrationConfig>>(
        INTEGRATION_CONFIG.GET_INTEGRATION_CONFIG_BY_CATEGORY,
        {
            params: {
                ...(view ? { view } : {}),
                teamId,
                integrationCategory,
                ...(connectionId ? { connectionId } : {}),
            },
        },
    ).then(selectedRepositoriesFrom);
};

export const getIntegrationConfig = (
    options: Omit<Parameters<typeof readConfig>[0], "view">,
) => readConfig(options);
export type RepositoryRow = Pick<
    import("@services/codeManagement/types").Repository,
    "id" | "organizationName" | "name"
> & { connectionId?: string };
export const getRepositoryRows = (teamId: string): Promise<RepositoryRow[]> =>
    readConfig({ teamId, view: "repository-list" });
