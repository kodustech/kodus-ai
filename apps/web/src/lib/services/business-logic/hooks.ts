import { useMutation, useQuery } from "@tanstack/react-query";

import {
    BUSINESS_LOGIC_PATHS,
    getBusinessLogicStatus,
    getIntentCockpit,
    getIntentPullRequests,
    getPullRequestBusinessLogic,
    getReadTools,
    getTaskSources,
    postTestResult,
    testOnPullRequest,
    tryReadTask,
} from "./fetch";
import type { IntentBucket } from "./types";

export const useBusinessLogicStatus = (params: {
    teamId?: string;
    repositoryId?: string;
    enabled?: boolean;
}) =>
    useQuery({
        queryKey: [
            BUSINESS_LOGIC_PATHS.STATUS,
            params.teamId,
            params.repositoryId,
        ],
        queryFn: () =>
            getBusinessLogicStatus({
                teamId: params.teamId!,
                repositoryId: params.repositoryId,
            }),
        enabled: !!params.teamId && params.enabled !== false,
        staleTime: 60 * 1000,
        retry: false,
    });

export const useTaskSources = (teamId?: string) =>
    useQuery({
        queryKey: [BUSINESS_LOGIC_PATHS.TASK_SOURCES, teamId],
        queryFn: () => getTaskSources(teamId!),
        enabled: !!teamId,
        // Plugins are connected on another page: a cached list hid a tracker
        // connected a minute earlier. Read it again whenever the page opens.
        staleTime: 0,
        retry: false,
    });

export const useReadTools = (teamId?: string, integrationId?: string) =>
    useQuery({
        queryKey: [
            BUSINESS_LOGIC_PATHS.READ_TOOLS(integrationId ?? ""),
            teamId,
        ],
        queryFn: () => getReadTools(teamId!, integrationId!),
        enabled: !!teamId && !!integrationId,
        staleTime: 5 * 60 * 1000,
        retry: false,
    });

export const useTryReadTask = () => useMutation({ mutationFn: tryReadTask });

export const useTestOnPullRequest = () =>
    useMutation({ mutationFn: testOnPullRequest });

export const usePostTestResult = () =>
    useMutation({ mutationFn: postTestResult });

export const useIntentCockpit = (params: {
    startDate: string;
    endDate: string;
    teamId?: string;
    repository?: string;
}) =>
    useQuery({
        queryKey: [
            BUSINESS_LOGIC_PATHS.INTENT,
            params.startDate,
            params.endDate,
            params.teamId,
            params.repository,
        ],
        queryFn: () => getIntentCockpit(params),
        staleTime: 5 * 60 * 1000,
    });

export const useIntentPullRequests = (params: {
    startDate: string;
    endDate: string;
    bucket?: IntentBucket;
    teamId?: string;
    repository?: string;
}) =>
    useQuery({
        queryKey: [
            BUSINESS_LOGIC_PATHS.INTENT_PULL_REQUESTS,
            params.startDate,
            params.endDate,
            params.bucket,
            params.teamId,
            params.repository,
        ],
        queryFn: () =>
            getIntentPullRequests({ ...params, bucket: params.bucket! }),
        enabled: !!params.bucket,
        staleTime: 5 * 60 * 1000,
    });

export const usePullRequestBusinessLogic = (params: {
    repositoryId?: string;
    prNumber?: number;
}) =>
    useQuery({
        queryKey: [
            BUSINESS_LOGIC_PATHS.PULL_REQUEST,
            params.repositoryId,
            params.prNumber,
        ],
        queryFn: () =>
            getPullRequestBusinessLogic({
                repositoryId: params.repositoryId!,
                prNumber: params.prNumber!,
            }),
        enabled: !!params.repositoryId && !!params.prNumber,
        staleTime: 60 * 1000,
        // A viewer without access gets a 403: show nothing, don't retry.
        retry: false,
    });
