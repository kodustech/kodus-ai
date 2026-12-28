import { authorizedFetch } from "@services/fetch";
import { pathToApiUrl } from "src/core/utils/helpers";

import type {
    BusinessLogicSettingsValue,
    BusinessLogicStatus,
    BusinessLogicTestResult,
    IntentBucket,
    IntentCockpit,
    IntentPullRequest,
    PullRequestBusinessLogic,
    ReadTool,
    TaskSourceOption,
    TryReadResult,
} from "./types";

export const BUSINESS_LOGIC_PATHS = {
    STATUS: pathToApiUrl("/business-logic/status"),
    TASK_SOURCES: pathToApiUrl("/business-logic/task-sources"),
    READ_TOOLS: (integrationId: string) =>
        pathToApiUrl(
            `/business-logic/task-sources/${encodeURIComponent(integrationId)}/tools`,
        ),
    TRY: pathToApiUrl("/business-logic/try"),
    TEST: pathToApiUrl("/business-logic/test"),
    TEST_POST: pathToApiUrl("/business-logic/test/post"),
    INTENT: pathToApiUrl("/business-logic/intent"),
    INTENT_PULL_REQUESTS: pathToApiUrl("/business-logic/intent/pull-requests"),
    PULL_REQUEST: pathToApiUrl("/business-logic/pull-request"),
};

export const getBusinessLogicStatus = (params: {
    teamId: string;
    repositoryId?: string;
}) =>
    authorizedFetch<BusinessLogicStatus>(BUSINESS_LOGIC_PATHS.STATUS, {
        params,
    });

export const getTaskSources = (teamId: string) =>
    authorizedFetch<TaskSourceOption[]>(BUSINESS_LOGIC_PATHS.TASK_SOURCES, {
        params: { teamId },
    });

export const getReadTools = (teamId: string, integrationId: string) =>
    authorizedFetch<ReadTool[]>(
        BUSINESS_LOGIC_PATHS.READ_TOOLS(integrationId),
        {
            params: { teamId },
        },
    );

export const tryReadTask = (body: {
    teamId: string;
    task: string;
    settings?: BusinessLogicSettingsValue;
    repositoryId?: string;
}) =>
    authorizedFetch<TryReadResult>(BUSINESS_LOGIC_PATHS.TRY, {
        method: "POST",
        body: JSON.stringify(body),
    });

export const testOnPullRequest = (body: {
    teamId: string;
    prUrl: string;
    taskInput?: string;
    settings?: BusinessLogicSettingsValue;
}) =>
    authorizedFetch<BusinessLogicTestResult>(BUSINESS_LOGIC_PATHS.TEST, {
        method: "POST",
        body: JSON.stringify(body),
    });

/** Posts the result a test showed, as it was shown. */
export const postTestResult = (body: {
    teamId: string;
    previewToken: string;
}) =>
    authorizedFetch<{ posted: "created" | "updated" | "none" }>(
        BUSINESS_LOGIC_PATHS.TEST_POST,
        { method: "POST", body: JSON.stringify(body) },
    );

export const getIntentCockpit = (params: {
    startDate: string;
    endDate: string;
    teamId?: string;
    /** The Cockpit's repository picker: `owner/name`. */
    repository?: string;
}) => authorizedFetch<IntentCockpit>(BUSINESS_LOGIC_PATHS.INTENT, { params });

/** The pull requests behind one Cockpit number. */
export const getIntentPullRequests = (params: {
    startDate: string;
    endDate: string;
    bucket: IntentBucket;
    teamId?: string;
    repository?: string;
}) =>
    authorizedFetch<{ pullRequests: IntentPullRequest[]; total: number }>(
        BUSINESS_LOGIC_PATHS.INTENT_PULL_REQUESTS,
        { params },
    );

/** A PR's current Business Logic result; `result` is null when it never ran. */
export const getPullRequestBusinessLogic = (params: {
    repositoryId: string;
    prNumber: number;
}) =>
    authorizedFetch<{ result: PullRequestBusinessLogic | null }>(
        BUSINESS_LOGIC_PATHS.PULL_REQUEST,
        {
            params: {
                repositoryId: params.repositoryId,
                prNumber: String(params.prNumber),
            },
        },
    );
