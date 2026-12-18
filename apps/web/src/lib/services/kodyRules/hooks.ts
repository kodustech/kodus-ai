import { useMemo } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { axiosAuthorized } from "src/core/utils/axios";
import {
    resolveRepoCount,
    type KodyRuleRepositoryCount,
} from "src/core/utils/kody-rules/repo-count";
import {
    useFetch,
    useSuspenseFetch,
    useSuspenseFetchMany,
} from "src/core/utils/reactQuery";

import { KODY_RULES_PATHS } from ".";
import {
    type KodyRule,
    type KodyRuleAutoPauseHistoryPage,
    type KodyRulesType,
    type KodyRuleWithInheritanceDetails,
    type LibraryRule,
} from "./types";

export const useSuspenseFindLibraryKodyRules = () => {
    const rules = useSuspenseFetch<Record<string, Array<LibraryRule>>>(
        KODY_RULES_PATHS.FIND_LIBRARY_KODY_RULES,
    );

    return Object.values(rules).flat();
};

export const useSuspenseKodyRulesByRepositoryId = (
    repositoryId: string,
    directoryId?: string,
    type?: KodyRulesType,
) => {
    return useSuspenseFetch<Array<KodyRule>>(
        KODY_RULES_PATHS.FIND_BY_ORGANIZATION_ID_AND_FILTER,
        { params: { repositoryId, directoryId, type } },
    );
};

export const useSuspenseAllOrganizationKodyRules = (type?: KodyRulesType) => {
    return useSuspenseFetch<Array<KodyRule>>(
        KODY_RULES_PATHS.FIND_BY_ORGANIZATION_ID_AND_FILTER,
        type !== undefined ? { params: { type } } : undefined,
    );
};

export const useSuspenseKodyRulesCheckSyncStatus = (params: {
    teamId: string;
    repositoryId: string;
}) => {
    return useSuspenseFetch<{
        kodyRulesGeneratorEnabledFirstTime: boolean;
        removedOnboardingImports?: number;
    }>(KODY_RULES_PATHS.CHECK_SYNC_STATUS, { params });
};

export type GlobalRulesSourceRepository = {
    id: string;
    name: string;
    fullName?: string;
};

export const useSuspenseGlobalRulesSourceRepositories = (params: {
    teamId: string;
}) => {
    return useSuspenseFetch<Array<GlobalRulesSourceRepository>>(
        KODY_RULES_PATHS.GLOBAL_SOURCE_REPOSITORIES,
        { params },
        { fallbackData: [] },
    );
};

export type GlobalRulesImportTier = "free" | "trial" | "paid";

export type GlobalRulesImportStatus = {
    tier: GlobalRulesImportTier;
    limit: number | null;
    used: number;
    remaining: number | null;
};

export const useSuspenseGlobalRulesImportStatus = (params: {
    teamId: string;
}) => {
    return useSuspenseFetch<GlobalRulesImportStatus>(
        KODY_RULES_PATHS.GLOBAL_RULES_IMPORT_STATUS,
        { params },
        {
            fallbackData: {
                tier: "free",
                limit: 0,
                used: 0,
                remaining: 0,
            },
        },
    );
};

export type PastReviewer = { id: string; name: string };

export const useGetPastReviewers = (
    params: { teamId: string; repositoryId?: string; months?: number },
    options?: { enabled?: boolean },
) => {
    return useFetch<PastReviewer[]>(
        KODY_RULES_PATHS.PAST_REVIEWERS,
        { params },
        // 3rd arg is the enabled condition — undefined = enabled (eager).
        options?.enabled,
    );
};

export const useSuspenseGetInheritedKodyRules = (params: {
    teamId: string;
    repositoryId: string;
    directoryId?: string;
}) => {
    return useSuspenseFetch<{
        globalRules: KodyRuleWithInheritanceDetails[];
        repoRules: KodyRuleWithInheritanceDetails[];
        directoryRules: KodyRuleWithInheritanceDetails[];
    }>(KODY_RULES_PATHS.GET_INHERITED_RULES, { params });
};

type InheritedKodyRules = {
    globalRules: KodyRuleWithInheritanceDetails[];
    repoRules: KodyRuleWithInheritanceDetails[];
    directoryRules: KodyRuleWithInheritanceDetails[];
};

/**
 * Loads the two heavy data sets the Kody Rules page needs — the scope's own
 * rules and the inherited rules — IN PARALLEL.
 *
 * Calling `useSuspenseKodyRulesByRepositoryId` and
 * `useSuspenseGetInheritedKodyRules` back-to-back waterfalls: the component
 * suspends on the first, so the inherited request only starts once the scope
 * request resolves. This fires both at once (wall-clock = slowest of the two).
 * The query keys match the single-fetch hooks, so the cache is shared.
 */
export const useSuspenseKodyRulesPageData = (params: {
    teamId: string;
    repositoryId: string;
    directoryId?: string;
}) => {
    const { teamId, repositoryId, directoryId } = params;

    const [scopeRules, inherited] = useSuspenseFetchMany<
        [Array<KodyRule>, InheritedKodyRules]
    >([
        {
            url: KODY_RULES_PATHS.FIND_BY_ORGANIZATION_ID_AND_FILTER,
            params: { params: { repositoryId, directoryId } },
        },
        {
            url: KODY_RULES_PATHS.GET_INHERITED_RULES,
            params: { params: { teamId, repositoryId, directoryId } },
        },
    ]);

    return { scopeRules, inherited };
};

export const useKodyRulesCount = (
    repositoryId: string,
    directoryId?: string,
    enabled = true,
) => {
    // One shared aggregated request for the whole org. The query key carries
    // no per-repo params, so every repository/directory count badge on the
    // settings page de-dupes to a SINGLE request via the React Query cache.
    // Previously each card fetched its repo's full rules array (and ran
    // context-reference enrichment server-side) just to read a length — N
    // heavy requests for N cards. The backend returns ACTIVE+PAUSED counts,
    // matching the pool the user sees in the list.
    const { data } = useFetch<Array<KodyRuleRepositoryCount>>(
        KODY_RULES_PATHS.COUNTS_BY_REPOSITORY,
        undefined,
        enabled,
        { staleTime: 60_000 },
    );

    return useMemo(
        () => resolveRepoCount(data, repositoryId, directoryId),
        [data, repositoryId, directoryId],
    );
};

/**
 * Every automatic pause in a scope, newest first, a page at a time. The
 * global scope lists every repository the member reads.
 */
export const useInfiniteAutoPauseHistory = (params: {
    repositoryId?: string;
    directoryId?: string;
    enabled: boolean;
}) =>
    useInfiniteQuery({
        queryKey: [
            KODY_RULES_PATHS.AUTO_PAUSE_HISTORY,
            params.repositoryId,
            params.directoryId,
        ],
        enabled: params.enabled,
        initialPageParam: undefined as string | undefined,
        queryFn: async ({ pageParam }) => {
            const raw = await axiosAuthorized.fetcher<unknown>(
                KODY_RULES_PATHS.AUTO_PAUSE_HISTORY,
                {
                    params: {
                        repositoryId: params.repositoryId,
                        directoryId: params.directoryId,
                        cursor: pageParam,
                    },
                },
            );
            // The API wraps every response in `{ data, statusCode, type }`.
            return (
                raw && typeof raw === "object" && "data" in raw
                    ? (raw as { data: KodyRuleAutoPauseHistoryPage }).data
                    : raw
            ) as KodyRuleAutoPauseHistoryPage;
        },
        getNextPageParam: (lastPage) => lastPage?.nextCursor ?? undefined,
    });
