import { authorizedFetch } from "@services/fetch";
import type { CustomMessageConfig } from "@services/pull-request-messages/types";
import type {
    CodeReviewGlobalConfig,
    FormattedGlobalCodeReviewConfig,
} from "src/app/(app)/settings/code-review/_types";
import type { LiteralUnion } from "src/core/types";
import { axiosAuthorized } from "src/core/utils/axios";
import { isBlockedBeforeApi } from "src/core/utils/blocked-before-api";
import { codeReviewConfigRemovePropertiesNotInType } from "src/core/utils/helpers";

import { PARAMETERS_PATHS } from ".";
import { ParametersConfigKey, type PlatformConfigValue } from "./types";

export const getTeamParameters = async <
    T extends { configValue: unknown },
>(params: {
    key: ParametersConfigKey;
    teamId: string;
}) =>
    authorizedFetch<T>(PARAMETERS_PATHS.GET_BY_KEY, {
        params,
        next: { tags: ["team-dependent"] },
    });

export const getTeamParametersNoCache = async <
    T extends { configValue: unknown },
>(
    params: {
        key: ParametersConfigKey;
        teamId: string;
    },
    options?: { signal?: AbortSignal },
) =>
    authorizedFetch<T>(PARAMETERS_PATHS.GET_BY_KEY, {
        params,
        signal: options?.signal,
        cache: "no-store",
    });

export const getFormattedCodeReviewParameterNoCache = async (
    teamId: string,
    options?: { includeFileOverlay?: boolean; signal?: AbortSignal },
) =>
    authorizedFetch<{
        uuid: string;
        configKey: string;
        configValue: FormattedGlobalCodeReviewConfig;
    }>(PARAMETERS_PATHS.GET_CODE_REVIEW_PARAMETER, {
        params: {
            teamId,
            // Omitted unless explicitly disabled: the API defaults to true and
            // every other caller wants the overlay.
            ...(options?.includeFileOverlay === false
                ? { includeFileOverlay: false }
                : {}),
        },
        cache: "no-store",
        signal: options?.signal,
    });

export const getDefaultCodeReviewParameterNoCache = async (options?: {
    signal?: AbortSignal;
}) =>
    authorizedFetch<
        CodeReviewGlobalConfig & {
            customMessages: CustomMessageConfig;
        }
    >(PARAMETERS_PATHS.DEFAULT_CODE_REVIEW_PARAMETER, {
        cache: "no-store",
        signal: options?.signal,
    });

export const getPlatformConfigParameterNoCache = async (
    teamId: string,
    options?: { signal?: AbortSignal },
) =>
    authorizedFetch<{
        uuid: string;
        configKey: ParametersConfigKey.PLATFORM_CONFIGS;
        configValue: PlatformConfigValue;
    }>(PARAMETERS_PATHS.GET_BY_KEY, {
        params: {
            teamId,
            key: ParametersConfigKey.PLATFORM_CONFIGS,
        },
        cache: "no-store",
        signal: options?.signal,
    });

export const getParameterByKey = async (key: string, teamId: string) => {
    try {
        const response = await axiosAuthorized.fetcher(
            PARAMETERS_PATHS.GET_BY_KEY,
            { params: { key, teamId } },
        );

        return response.data;
    } catch (error: any) {
        return { error: error.response?.status || "Erro desconhecido" };
    }
};

export const createOrUpdateParameter = async (
    key: string,
    configValue: any,
    teamId: string,
) => {
    try {
        const response = await axiosAuthorized.post<any>(
            PARAMETERS_PATHS.CREATE_OR_UPDATE,
            {
                key,
                configValue,
                organizationAndTeamData: { teamId },
            },
        );

        return response.data;
    } catch (error: any) {
        return { error: error.response?.status || "Erro desconhecido" };
    }
};

export const createOrUpdateCodeReviewParameter = async (
    configValue: Partial<CodeReviewGlobalConfig>,
    teamId: string,
    repositoryId: LiteralUnion<"global"> | undefined,
    directoryId?: string,
    directoryPaths?: string[],
    options?: {
        /** Revisions of the custom agents lists the save was made from. */
        expectedRevisions?: { customAgents?: string; knowledge?: string };
        inheritFields?: string[];
    },
) => {
    try {
        const trimmedCodeReviewConfigValue =
            codeReviewConfigRemovePropertiesNotInType(configValue);

        const response = await axiosAuthorized.post<any>(
            PARAMETERS_PATHS.CREATE_OR_UPDATE_CODE_REVIEW_PARAMETER,
            {
                configValue: trimmedCodeReviewConfigValue,
                organizationAndTeamData: { teamId },
                repositoryId:
                    repositoryId === "global" ? undefined : repositoryId,
                directoryId,
                directoryPaths,
                expectedRevisions: options?.expectedRevisions,
                inheritFields: options?.inheritFields,
            },
        );

        return response.data;
    } catch (error: any) {
        return {
            error: error.response?.status || "Erro desconhecido",
            // What the server refused, e.g. which agent field is too long.
            messages: error.response?.data?.message,
            // A firewall refused it before the API (e.g. the WAF reading
            // the text as SQL): nothing was written.
            blocked: isBlockedBeforeApi(error),
        };
    }
};

export const updateCodeReviewParameterRepositories = async (teamId: string) => {
    try {
        const response = await axiosAuthorized.post<any>(
            PARAMETERS_PATHS.UPDATE_CODE_REVIEW_PARAMETER_REPOSITORIES,
            { organizationAndTeamData: { teamId } },
        );

        return response.data;
    } catch (error: any) {
        return { error: error.response?.status || "Erro desconhecido" };
    }
};

export const getGenerateKodusConfigFile = async (
    teamId: string,
    repositoryId?: string,
    directoryId?: string,
) => {
    try {
        const response = await axiosAuthorized.fetcher<any>(
            PARAMETERS_PATHS.GENERATE_KODUS_CONFIG_FILE,
            { params: { teamId, repositoryId, directoryId } },
        );

        return response;
    } catch (error: any) {
        return { error: error.response?.status || "Erro desconhecido" };
    }
};

export const deleteRepositoryCodeReviewParameter = async ({
    repositoryId,
    teamId,
    directoryId,
    folderId,
}: {
    teamId: string;
    repositoryId: string;
    directoryId?: string;
    folderId?: string;
}) => {
    try {
        const response = await axiosAuthorized.post<any>(
            PARAMETERS_PATHS.DELETE_REPOSITORY_CODE_REVIEW_PARAMETER,
            { teamId, repositoryId, directoryId, folderId },
        );

        return response.data;
    } catch (error: any) {
        throw error; // Re-throw to be caught in the modal
    }
};

export const centralizedConfigSync = async (teamId: string) => {
    try {
        const response = await axiosAuthorized.post<any>(
            PARAMETERS_PATHS.CENTRALIZED_CONFIG_SYNC,
            { teamId },
        );

        return response.data;
    } catch (error: any) {
        return { error: error.response?.status || "Unknown error" };
    }
};

export const centralizedConfigInit = async (body: {
    teamId: string;
    repository: { id: string; name: string };
    syncOption: "pr" | "manual";
}) => {
    try {
        const response = await axiosAuthorized.post<any>(
            PARAMETERS_PATHS.CENTRALIZED_CONFIG_INIT,
            body,
        );

        return response.data as {
            success: boolean;
            message: string;
            prUrl?: string;
        };
    } catch (error: any) {
        return { error: error.response?.status || "Unknown error" };
    }
};

export const centralizedConfigDownload = async (teamId: string) => {
    try {
        const data = await axiosAuthorized.fetcher<Blob>(
            PARAMETERS_PATHS.CENTRALIZED_CONFIG_DOWNLOAD,
            { params: { teamId }, responseType: "blob" },
        );

        return data;
    } catch (error) {
        throw error;
    }
};
