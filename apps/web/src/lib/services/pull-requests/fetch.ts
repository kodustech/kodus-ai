import { authorizedFetch } from "@services/fetch";
import { pathToApiUrl } from "src/core/utils/helpers";

import type {
    PullRequestExecutionsPayload,
    PullRequestExecutionsTotals,
    PullRequestsDailyDigestField,
    PullRequestsFacetName,
} from "./types";

export interface PullRequestFilters {
    teamId?: string;
    repositoryId?: string;
    repositoryName?: string;
    limit?: number;
    page?: number;
    // Resume point echoed back from `pagination.nextCursor`. Preferred over
    // `page`: a page consumes more executions than it returns whenever a
    // post-query filter drops rows, so a page-number offset lands inside the
    // window the previous page already served.
    cursor?: string;
    pullRequestTitle?: string;
    pullRequestNumber?: string;
    hasSentSuggestions?: boolean;
    authorPolicy?: "all" | "reviewable" | "excluded";
    status?: PullRequestStatusFilter;
    createdAtFrom?: string;
    createdAtTo?: string;
    severity?: PullRequestSeverityFilter;
    category?: string;
    needsAttention?: boolean;
    author?: string;
    /** The PR's own state — not `status`, which is Kody's review run. */
    prState?: "open" | "closed";
}

export type PullRequestSeverityFilter = "critical" | "high" | "medium" | "low";

export type PullRequestStatusFilter =
    | "success"
    | "error"
    | "partial_error"
    | "skipped"
    | "in_progress"
    | "pending";

export const PULL_REQUEST_SSE = {
    EXECUTION_EVENTS: pathToApiUrl("/pull-requests/executions/events"),
};

/**
 * The filters the database applies, shared by the list and its totals so a
 * filter added to one cannot be forgotten in the other and leave the header
 * count disagreeing with the rows.
 */
const dbFilterParams = (filters?: PullRequestFilters) => {
    const params = new URLSearchParams();

    if (filters?.teamId) params.append("teamId", filters.teamId);
    if (filters?.repositoryId)
        params.append("repositoryId", filters.repositoryId);
    if (filters?.repositoryName)
        params.append("repositoryName", filters.repositoryName);
    if (filters?.pullRequestTitle)
        params.append("pullRequestTitle", filters.pullRequestTitle);
    if (filters?.pullRequestNumber)
        params.append("pullRequestNumber", filters.pullRequestNumber);
    if (filters?.status) params.append("status", filters.status);
    if (filters?.createdAtFrom)
        params.append("createdAtFrom", filters.createdAtFrom);
    if (filters?.createdAtTo) params.append("createdAtTo", filters.createdAtTo);

    return params;
};

const withQuery = (path: string, params: URLSearchParams) => {
    const queryString = params.toString();
    return pathToApiUrl(queryString ? `${path}?${queryString}` : path);
};

export const PULL_REQUEST_API = {
    GET_EXECUTIONS: (filters?: PullRequestFilters) => {
        const params = dbFilterParams(filters);

        if (filters?.limit) params.append("limit", filters.limit.toString());
        if (filters?.cursor) params.append("cursor", filters.cursor);
        else if (filters?.page) params.append("page", filters.page.toString());
        if (typeof filters?.hasSentSuggestions === "boolean")
            params.append(
                "hasSentSuggestions",
                filters.hasSentSuggestions.toString(),
            );
        if (filters?.authorPolicy)
            params.append("authorPolicy", filters.authorPolicy);
        if (filters?.severity) params.append("severity", filters.severity);
        if (filters?.category) params.append("category", filters.category);
        if (filters?.needsAttention) params.append("needsAttention", "true");
        if (filters?.author) params.append("author", filters.author);
        if (filters?.prState) params.append("prState", filters.prState);

        return withQuery("/pull-requests/executions", params);
    },
    // Totals for the list's DB-level filters. The list itself no longer counts
    // (counting walks every matching execution and used to hold the rows back),
    // so a view that shows a number asks for it here. Paging and the
    // suggestion/author filters do not apply to a count and are not sent.
    GET_EXECUTIONS_TOTALS: (filters?: PullRequestFilters) =>
        withQuery("/pull-requests/executions/totals", dbFilterParams(filters)),
    GET_DAILY_DIGEST: (
        teamId?: string,
        // The counts the view shows; the backend skips the rest.
        fields?: readonly PullRequestsDailyDigestField[],
    ) => {
        const params = new URLSearchParams();
        if (teamId) params.append("teamId", teamId);
        if (fields?.length) params.append("fields", fields.join(","));
        return withQuery("/pull-requests/executions/summary", params);
    },
    GET_FACETS: (
        teamId?: string,
        scope?: "mine" | "team",
        // The counters the view shows. Each is a query of its own on the
        // backend, so asking for all five to show two wastes three scans.
        fields?: readonly PullRequestsFacetName[],
    ) => {
        const params = new URLSearchParams();
        if (teamId) params.append("teamId", teamId);
        // Only send the non-default scope so the "team" facet keeps a stable
        // cache key / URL.
        if (scope === "mine") params.append("scope", "mine");
        if (fields?.length) params.append("fields", fields.join(","));
        return withQuery("/pull-requests/executions/facets", params);
    },
    GET_AWAITING: (teamId?: string) => {
        const params = new URLSearchParams();
        if (teamId) params.append("teamId", teamId);
        return withQuery("/pull-requests/awaiting", params);
    },
    GET_AUTHORS: (teamId?: string, q?: string, limit?: number) => {
        const params = new URLSearchParams();
        if (teamId) params.append("teamId", teamId);
        if (q?.trim()) params.append("q", q.trim());
        if (limit) params.append("limit", String(limit));
        return withQuery("/pull-requests/authors", params);
    },
    GET_SUGGESTIONS: (params: {
        repositoryId: string;
        prNumber: number;
        severity?: string;
        category?: string;
    }) => {
        const searchParams = new URLSearchParams();
        searchParams.append("repositoryId", params.repositoryId);
        searchParams.append("prNumber", params.prNumber.toString());
        if (params.severity) searchParams.append("severity", params.severity);
        if (params.category) searchParams.append("category", params.category);
        return pathToApiUrl(
            `/pull-requests/suggestions?${searchParams.toString()}`,
        );
    },
    GET_FILES: (params: {
        repositoryId: string;
        prNumber: number;
        teamId: string;
        repositoryName?: string;
    }) => {
        const searchParams = new URLSearchParams();
        searchParams.append("repositoryId", params.repositoryId);
        searchParams.append("prNumber", params.prNumber.toString());
        searchParams.append("teamId", params.teamId);
        if (params.repositoryName)
            searchParams.append("repositoryName", params.repositoryName);
        return pathToApiUrl(`/pull-requests/files?${searchParams.toString()}`);
    },
    GET_DECISION: (params: {
        repositoryId: string;
        prNumber: number;
        teamId: string;
        repositoryName?: string;
        /** One run's decision instead of the latest one. */
        executionId?: string;
    }) => {
        const searchParams = new URLSearchParams();
        searchParams.append("repositoryId", params.repositoryId);
        searchParams.append("prNumber", params.prNumber.toString());
        searchParams.append("teamId", params.teamId);
        if (params.repositoryName)
            searchParams.append("repositoryName", params.repositoryName);
        if (params.executionId)
            searchParams.append("executionId", params.executionId);
        return pathToApiUrl(
            `/pull-requests/decision?${searchParams.toString()}`,
        );
    },
} as const;

/**
 * How many distinct pull requests Kody reviewed for a team since a date.
 *
 * Server-side counterpart of the Reviews list: it reads the distinct-PR total
 * the backend computes for the filters. Used by gated screens that want to say
 * what the org already has instead of showing invented sample numbers — every
 * viewer who sees this count can already read the same PRs on /pull-requests,
 * so it leaks nothing.
 *
 * Returns `null` when the count can't be established (no team, request
 * failed, older payload shape without a total), so callers can fall back to
 * copy that claims no numbers at all.
 */
export const getReviewedPullRequestCount = async ({
    teamId,
    windowDays,
    status,
}: {
    teamId?: string;
    /** Look back this many days; omit to count every review ever run. */
    windowDays?: number;
    /** Only runs that ended in this status; omit to count every run. */
    status?: PullRequestStatusFilter;
}): Promise<number | null> => {
    if (!teamId) return null;

    const since = windowDays
        ? new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000)
        : undefined;

    const filters: PullRequestFilters = {
        teamId,
        createdAtFrom: since?.toISOString(),
        status,
    };

    try {
        const totals = await authorizedFetch<PullRequestExecutionsTotals>(
            PULL_REQUEST_API.GET_EXECUTIONS_TOTALS(filters),
            { cache: "no-store" },
        );
        if (typeof totals?.distinctPrTotal === "number") {
            return totals.distinctPrTotal;
        }
    } catch {
        // An API that predates the totals endpoint answers 404 here. It still
        // counts on the list, which is what the fallback below reads.
    }

    try {
        const payload = await authorizedFetch<PullRequestExecutionsPayload>(
            PULL_REQUEST_API.GET_EXECUTIONS({ ...filters, limit: 1 }),
            { cache: "no-store" },
        );

        if (!payload || Array.isArray(payload)) return null;

        // An empty workspace comes back as
        // `{ data: [], pagination: { totalItems: 0 } }` with no
        // `distinctPrTotal`. Falling back to `totalItems` is what tells "none
        // yet" apart from "couldn't ask", and those two lead to different
        // screens.
        const { distinctPrTotal, totalItems } = payload.pagination ?? {};
        if (typeof distinctPrTotal === "number") return distinctPrTotal;
        if (typeof totalItems === "number") return totalItems;
        return null;
    } catch {
        return null;
    }
};
