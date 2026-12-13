import { authorizedFetch } from "@services/fetch";
import { getOrganizationId } from "@services/organizations/fetch";
import { pathToApiUrl } from "src/core/utils/helpers";

import { customAgentLabel } from "../../../_helpers/custom-agent-label";

// The explorer talks straight to apps/api (its endpoints only exist on
// the internal warehouse) and manages its own repository filter via URL
// params — so it intentionally bypasses `analyticsFetch`, which would
// inject the cockpit's repository cookie on top.

export type SuggestionsExplorerItem = {
    suggestionId: string;
    repository: string | null;
    repositoryId: string | null;
    filePath: string | null;
    category: string | null;
    /** Set when a custom agent produced the suggestion. */
    customAgentId?: string | null;
    customAgentName?: string | null;
    /** Posted inside this PR-level comment, which is what the review page shows. */
    singleCommentId?: string | null;
    severity: string | null;
    implementationStatus: string | null;
    /** The last implementation check could not decide this suggestion. */
    notMeasured?: boolean;
    summary: string | null;
    existingCode: string | null;
    improvedCode: string | null;
    language: string | null;
    pullRequestId: string;
    prNumber: number | null;
    commentId: number | null;
    createdAt: string | null;
};

export type SuggestionsExplorerResult = {
    total: number;
    page: number;
    pageSize: number;
    items: SuggestionsExplorerItem[];
};

export type SuggestionsExplorerFilters = {
    startDate: string;
    endDate: string;
    repository?: string;
    category?: string;
    severity?: string;
    ruleId?: string;
    customAgentId?: string;
    implementationStatus?: string;
    search?: string;
    page?: number;
};

export const searchSuggestions = async (
    filters: SuggestionsExplorerFilters,
): Promise<SuggestionsExplorerResult> => {
    const organizationId = await getOrganizationId();

    const params = Object.fromEntries(
        Object.entries({ ...filters, organizationId }).filter(
            ([, value]) => value !== undefined && value !== "",
        ),
    );

    return authorizedFetch<SuggestionsExplorerResult>(
        pathToApiUrl("/review-analytics/suggestions"),
        { params },
    );
};

export type ExplorerCustomAgentOption = { agentId: string; agentName: string };

/**
 * The agent filter's options: the custom agents with suggestions in the
 * same window and repository the explorer reads. An empty list (or a failed
 * read) just hides the filter.
 */
export const listExplorerCustomAgents = async (filters: {
    startDate: string;
    endDate: string;
    repository?: string;
}): Promise<ExplorerCustomAgentOption[]> => {
    const organizationId = await getOrganizationId();

    const params = Object.fromEntries(
        Object.entries({ ...filters, organizationId }).filter(
            ([, value]) => value !== undefined && value !== "",
        ),
    );

    const rows = await authorizedFetch<Array<{
        agentId: string;
        agentName: string | null;
    }> | null>(pathToApiUrl("/review-analytics/suggestions/custom-agents"), {
        params,
    });

    return (rows ?? []).map(({ agentId, agentName }) => ({
        agentId,
        agentName: customAgentLabel(agentId, agentName),
    }));
};
