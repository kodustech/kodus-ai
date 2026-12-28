import {
    AuthMode,
    OrganizationAndTeamData,
    PlatformType,
} from "src/core/types";
import { axiosAuthorized } from "src/core/utils/axios";
import { extractRejectionMessage } from "src/core/utils/extract-error-message";

import {
    clearConnectionIntent,
    readConnectionIntent,
} from "./connection-intent";
import {
    CODE_MANAGEMENT_API_PATHS,
    type Repository,
    type RepositoryUploadResult,
} from "./types";

export const getRepositories = async (
    teamId: string,
    organizationSelected?: any,
    connectionId?: string,
) => {
    const { data }: { data: any[] } = await axiosAuthorized.fetcher(
        CODE_MANAGEMENT_API_PATHS.GET_REPOSITORIES_ORG,
        {
            params: {
                teamId,
                organizationSelected,
                ...(connectionId ? { connectionId } : {}),
            },
        },
    );

    return data;
};

export const removeRepository = (
    teamId: string,
    connectionId: string,
    repositoryId: string,
) =>
    axiosAuthorized.post(CODE_MANAGEMENT_API_PATHS.REMOVE_REPOSITORY, {
        teamId,
        connectionId,
        repositoryId,
    });

export const createOrUpdateRepositories = (
    repositories: Repository[],
    teamId: string,
    type: "replace" | "append" = "replace",
    options?: {
        /**
         * Tells the backend not to set up webhooks for this request because
         * the selection it persists is not the complete one yet.
         *
         * Only the chunked save sets it. Every provider reconciles webhooks
         * against the persisted selection, so an intermediate chunk makes them
         * act on a partial one: with 200 repositories saved in chunks of 50,
         * the first chunk persists 50 and the providers that remove webhooks
         * for repositories outside the selection delete the other 150, which
         * the later chunks then recreate. Those repositories are left without
         * a webhook in between, which silently drops their PR events, and the
         * hooks never come back if the process dies mid-save.
         */
        deferWebhooks?: boolean;
        /** The Git connection the repositories belong to. */
        connectionId?: string;
    },
) => {
    return axiosAuthorized.post(
        CODE_MANAGEMENT_API_PATHS.CREATE_OR_UPDATE_REPOSITORIES_CONFIG,
        {
            repositories,
            teamId,
            type,
            ...(options?.deferWebhooks ? { deferWebhooks: true } : {}),
            ...(options?.connectionId
                ? { connectionId: options.connectionId }
                : {}),
        },
    );
};

export const createOrUpdateRepositoriesInChunks = async (
    repositories: Repository[],
    teamId: string,
    onProgress?: (current: number, total: number) => void,
    connectionId?: string,
): Promise<RepositoryUploadResult> => {
    const CHUNK_SIZE = 50;
    const chunks = [];

    for (let i = 0; i < repositories.length; i += CHUNK_SIZE) {
        chunks.push(repositories.slice(i, i + CHUNK_SIZE));
    }

    const results: RepositoryUploadResult = {
        success: 0,
        failed: 0,
        errors: [],
        refusals: [],
    };
    const refusals = new Set<string>();

    const fail = (error: unknown, label: string, count: number) => {
        results.failed += count;
        results.errors.push(label);
        const refusal = extractRejectionMessage(error);
        if (refusal) refusals.add(refusal);
    };

    if (chunks.length === 0) return results;

    if (chunks.length === 1) {
        try {
            await createOrUpdateRepositories(repositories, teamId, "replace", {
                connectionId,
            });
            results.success += repositories.length;
        } catch (error) {
            fail(error, "Chunk 1 failed", repositories.length);
        }
        onProgress?.(repositories.length, repositories.length);
        results.refusals = [...refusals];
        return results;
    }

    // A larger selection first adds each chunk to what is stored, so every
    // chunk is checked against the selection as it was before this save:
    // nothing stored is dropped while a later chunk is still pending, and a
    // chunk that fails leaves the stored selection whole. Only when every
    // chunk is stored does one `replace` of the whole selection drop what was
    // deselected and set up the webhooks against it.
    let lastStored = -1;
    for (let i = 0; i < chunks.length; i++) {
        try {
            await createOrUpdateRepositories(chunks[i], teamId, "append", {
                deferWebhooks: true,
                connectionId,
            });
            results.success += chunks[i].length;
            lastStored = i;
        } catch (error) {
            fail(error, `Chunk ${i + 1} failed`, chunks[i].length);
        }
        onProgress?.(results.success + results.failed, repositories.length);
    }

    let webhooksSetUp = false;
    if (results.failed === 0) {
        try {
            await createOrUpdateRepositories(repositories, teamId, "replace", {
                connectionId,
            });
            webhooksSetUp = true;
        } catch (error) {
            results.success = 0;
            results.failed = repositories.length;
            fail(error, "Saving the selection failed", 0);
        }
    }
    if (!webhooksSetUp && lastStored >= 0) {
        // Some chunks were stored, deferred. Adding a stored chunk again
        // without deferring changes nothing stored and sets the webhooks up
        // against what is stored, so the repositories saved keep their PR
        // events while the user retries the rest.
        try {
            await createOrUpdateRepositories(
                chunks[lastStored],
                teamId,
                "append",
                { connectionId },
            );
        } catch (error) {
            fail(error, "Setting up webhooks failed", 0);
        }
    }

    results.refusals = [...refusals];
    return results;
};

export const createCodeManagementIntegration = ({
    integrationType,
    organizationAndTeamData,
    authMode = AuthMode.OAUTH,
    installationId,
    host = "",
    code = "",
    githubCode,
    githubState,
    token = "",
    username = "",
    email = "",
    orgName = "",
    connectionId,
}: {
    integrationType: PlatformType;
    organizationAndTeamData: OrganizationAndTeamData;
    authMode?: AuthMode;
    host?: string;
    code?: any;
    installationId?: any;
    /** GitHub's authorization of the user for linking `installationId`. */
    githubCode?: string;
    githubState?: string;
    token?: string;
    username?: string;
    email?: string;
    orgName?: string;
    /** Reconnect this Git connection instead of the workspace's default one. */
    connectionId?: string;
}) => {
    const authCode = installationId || code;
    // An "Add connection" flow started before the provider redirect.
    const intent = connectionId ? undefined : readConnectionIntent();

    if (!token && !authCode) {
        throw new Error(
            "Either installationId or code must be provided when token is not present",
        );
    }
    return axiosAuthorized
        .post<{
            statusCode: number;
            data: {
                success: boolean;
                status: "SUCCESS" | "NO_ORGANIZATION" | "NO_REPOSITORIES";
                /** The Git connection created or updated. */
                integrationId?: string;
            };
        }>(CODE_MANAGEMENT_API_PATHS.CREATE_AUTH_INTEGRATION, {
            code: authCode,
            githubCode,
            githubState,
            integrationType,
            organizationAndTeamData,
            authMode,
            token,
            host,
            username,
            email,
            orgName,
            ...(connectionId ? { connectionId } : {}),
            ...(intent ?? {}),
        })
        .then((response) => {
            if (intent && response?.data?.success) clearConnectionIntent();
            return response;
        });
};

export const updateConnection = (params: {
    teamId: string;
    connectionId: string;
    name?: string | null;
    reviewEnabled?: boolean;
}) => {
    const { teamId, connectionId, ...body } = params;
    return axiosAuthorized.patch(
        CODE_MANAGEMENT_API_PATHS.CONNECTION(connectionId),
        body,
        { params: { teamId } },
    );
};

export const getConnectionAccess = async (
    teamId: string,
    connectionId: string,
) => {
    const { data } = await axiosAuthorized.fetcher<{
        data: { userIds: string[] };
    }>(CODE_MANAGEMENT_API_PATHS.CONNECTION_ACCESS(connectionId), {
        params: { teamId },
    });
    // An unreadable answer is not "no one": callers must not save over it.
    if (!Array.isArray(data?.userIds)) {
        throw new Error("Could not read who reads this connection");
    }
    return data.userIds;
};

export const setConnectionAccess = (
    teamId: string,
    connectionId: string,
    userIds: string[],
) =>
    axiosAuthorized.put(
        CODE_MANAGEMENT_API_PATHS.CONNECTION_ACCESS(connectionId),
        { userIds },
        { params: { teamId } },
    );

export const finishOnboarding = (params: {
    teamId: string;
    reviewPR: boolean;
    repositoryId?: string;
    repositoryName?: string;
    pullNumber?: number;
}) => {
    const { teamId, reviewPR, repositoryId, repositoryName, pullNumber } =
        params;
    return axiosAuthorized.post(CODE_MANAGEMENT_API_PATHS.FINISH_ONBOARDING, {
        teamId,
        reviewPR,
        repositoryId,
        repositoryName,
        pullNumber,
    });
};

export const deleteIntegration = async (
    teamId: string,
    connectionId?: string,
    /** Where the workspace plan goes: another connection's id, or "next". */
    workspacePlanTo?: string,
) => {
    return axiosAuthorized.deleted<any>(
        CODE_MANAGEMENT_API_PATHS.DELETE_INTEGRATION,
        {
            params: {
                teamId,
                ...(connectionId ? { connectionId } : {}),
                ...(workspacePlanTo ? { workspacePlanTo } : {}),
            },
        },
    );
};

export const deleteIntegrationAndRepositories = async (
    teamId: string,
    connectionId?: string,
    /** Where the workspace plan goes: another connection's id, or "next". */
    workspacePlanTo?: string,
) => {
    return axiosAuthorized.deleted<any>(
        CODE_MANAGEMENT_API_PATHS.DELETE_INTEGRATION_AND_REPOSITORIES,
        {
            params: {
                teamId,
                ...(connectionId ? { connectionId } : {}),
                ...(workspacePlanTo ? { workspacePlanTo } : {}),
            },
        },
    );
};

export const getPrsByRepository = async (
    teamId: string,
    repositoryId: string,
    filters?: {
        number?: string;
        startDate?: string;
        endDate?: string;
        author?: string;
        branch?: string;
        title?: string;
        state?: "open" | "closed" | "merged" | "all";
    },
) => {
    const { data: rawData } = (await axiosAuthorized.fetcher(
        CODE_MANAGEMENT_API_PATHS.GET_PULL_REQUESTS,
        {
            params: {
                teamId,
                repositoryId,
                ...filters,
            },
        },
    )) as {
        data: {
            id: string;
            pull_number: number;
            repository: {
                id: string;
                name: string;
            };
            title: string;
            url: string;
        }[];
    };

    // Transform to legacy format for compatibility
    return rawData.map((pr) => ({
        id: pr.id,
        pull_number: pr.pull_number,
        repository: pr.repository.name, // Extract name from repository object
        repositoryId: pr.repository.id,
        title: pr.title,
        url: pr.url,
    }));
};
