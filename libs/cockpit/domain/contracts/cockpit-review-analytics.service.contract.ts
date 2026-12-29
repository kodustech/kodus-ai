import {
    CockpitRangeQuery,
    IgnoredCriticalsHighlight,
    ImplementationCheckMethodDates,
    ImplementationRateByCategoryRow,
    ImplementationRateByCustomAgentRow,
    ImplementationRateBySeverityRow,
    ImplementationRateWeeklyRow,
    KodyRuleUsageRow,
    NegativeFeedbackByCategoryRow,
    NegativeFeedbackWeeklyRow,
    NegativeVoteRateHighlight,
    RepositoryHealthRow,
    ReviewOperationalMetrics,
    ReviewOperationalMetricsWeeklyRow,
    ReviewQualityByRuleGroupRow,
    SuggestionsExplorerQuery,
    SuggestionsExplorerResult,
} from '../types';

export const COCKPIT_REVIEW_ANALYTICS_SERVICE_TOKEN = Symbol.for(
    'CockpitReviewAnalyticsService',
);

/**
 * Contract for the "Kodus Review" warehouse analytics. Consumers depend on
 * this interface + token rather than the concrete service, per the team's
 * DI-decoupling rule.
 */
export interface ICockpitReviewAnalyticsService {
    getImplementationRateWeekly(
        q: CockpitRangeQuery,
    ): Promise<ImplementationRateWeeklyRow[]>;
    getImplementationRateByCategory(
        q: CockpitRangeQuery,
    ): Promise<ImplementationRateByCategoryRow[]>;
    getImplementationRateByCustomAgent(
        q: CockpitRangeQuery,
    ): Promise<ImplementationRateByCustomAgentRow[]>;
    /**
     * When each implementation check method first measured a suggestion of
     * the organization: the timeline's method markers.
     */
    getImplementationCheckMethodDates(
        organizationId: string,
    ): Promise<ImplementationCheckMethodDates>;
    getImplementationRateBySeverity(
        q: CockpitRangeQuery,
    ): Promise<ImplementationRateBySeverityRow[]>;
    getIgnoredCriticals(
        q: CockpitRangeQuery,
    ): Promise<IgnoredCriticalsHighlight>;
    getRepositoriesHealth(q: CockpitRangeQuery): Promise<RepositoryHealthRow[]>;
    getNegativeFeedbackByCategory(
        q: CockpitRangeQuery,
    ): Promise<NegativeFeedbackByCategoryRow[]>;
    getNegativeFeedbackWeekly(
        q: CockpitRangeQuery,
    ): Promise<NegativeFeedbackWeeklyRow[]>;
    getNegativeVoteRateHighlight(
        q: CockpitRangeQuery,
    ): Promise<NegativeVoteRateHighlight>;
    getReviewOperationalMetrics(
        q: CockpitRangeQuery,
    ): Promise<ReviewOperationalMetrics>;
    getReviewOperationalMetricsWeekly(
        q: CockpitRangeQuery,
    ): Promise<ReviewOperationalMetricsWeeklyRow[]>;
    getKodyRulesUsage(
        q: CockpitRangeQuery,
        opts?: { suggestionsCreatedSince?: string },
    ): Promise<KodyRuleUsageRow[]>;
    /**
     * Review quality split into rule-driven vs Kodus-native suggestions, in a
     * single warehouse pass. Powers the report's "is the team acting on /
     * liking what we say?" section without per-rule Mongo metadata.
     */
    getReviewQualityByRuleGroup(
        q: CockpitRangeQuery,
    ): Promise<ReviewQualityByRuleGroupRow[]>;
    /**
     * Map of `repositoryId` → `repo_full_name` for the org, from the
     * warehouse. Lets the rule-health table label scope ("which repo")
     * without a second round-trip — Kody rules only carry the external
     * `repositoryId`, not the name.
     */
    getRepositoryNames(organizationId: string): Promise<Map<string, string>>;
    searchSuggestions(
        q: SuggestionsExplorerQuery,
    ): Promise<SuggestionsExplorerResult>;
    /** The custom agents with suggestions in the explorer's window and repository. */
    listExplorerCustomAgents(
        q: Pick<
            SuggestionsExplorerQuery,
            'organizationId' | 'startDate' | 'endDate' | 'repository'
        >,
    ): Promise<Array<{ agentId: string; agentName: string | null }>>;
}
