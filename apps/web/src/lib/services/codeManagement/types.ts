import { pathToApiUrl } from "src/core/utils/helpers";

export interface IGetWorkflowsResponseData {
    repo: string;
    productionWorkflows: Array<{ id: string; name: string }>;
}

export type Repository = {
    avatar_url: string;
    default_branch: string;
    http_url: string;
    id: string;
    name: string;
    full_name: string;
    language: string;
    organizationName: string;
    visibility: string;
    workspaceId?: string;
    project?: {
        id?: string;
        name?: string;
    };
    selected?: boolean;
    lastActivityAt?: string;
};

export type RepositoryMinimal = {
    id: string;
    name: string;
    full_name: string;
    organizationName: string;
};

export type GitFileOrFolder = {
    name: string;
    path: string;
    files?: GitFileOrFolder[];
    subdirectories?: GitFileOrFolder[];
};

export const CODE_MANAGEMENT_API_PATHS = {
    GET_ONBOARDING_PULL_REQUESTS: pathToApiUrl("/code-management/get-prs"),
    GET_AREA_RISK_MAP: pathToApiUrl("/code-management/area-risk-map"),

    GET_REPOSITORIES_ORG: pathToApiUrl("/code-management/repositories/org"),
    GET_SELECTED_REPOSITORIES: pathToApiUrl(
        "/code-management/repositories/selected",
    ),
    REMOVE_REPOSITORY: pathToApiUrl("/code-management/repositories/remove"),
    CREATE_OR_UPDATE_REPOSITORIES_CONFIG: pathToApiUrl(
        "/code-management/repositories",
    ),
    CREATE_AUTH_INTEGRATION: pathToApiUrl("/code-management/auth-integration"),

    FINISH_ONBOARDING: pathToApiUrl("/code-management/finish-onboarding"),
    DELETE_INTEGRATION: pathToApiUrl("/code-management/delete-integration"),
    DELETE_INTEGRATION_AND_REPOSITORIES: pathToApiUrl(
        "/code-management/delete-integration-and-repositories",
    ),

    GET_PULL_REQUESTS: pathToApiUrl("/code-management/get-prs-repo"),

    GET_WEBHOOK_CREATION_FAILURES: pathToApiUrl(
        "/code-management/hook-failures",
    ),

    CONNECTION: (connectionId: string) =>
        pathToApiUrl(`/integration/connections/${connectionId}`),
    CONNECTION_ACCESS: (connectionId: string) =>
        pathToApiUrl(`/integration/connections/${connectionId}/access`),

    REPOSITORY_SELECTION: pathToApiUrl("/code-management/repository-selection"),
    REPOSITORY_SELECTION_PREVIEW: pathToApiUrl(
        "/code-management/repository-selection/preview",
    ),
} as const;

export type RepositoryUploadResult = {
    success: number;
    failed: number;
    errors: string[];
    /** The API's reasons for refusing a chunk; retrying cannot change them. */
    refusals: string[];
};

export const AZURE_REPOS_API_PATHS = {} as const;
