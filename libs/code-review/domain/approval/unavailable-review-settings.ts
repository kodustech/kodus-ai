import type { CodeReviewConfig } from '@libs/core/infrastructure/config/types/general/codeReview.type';

/** Public decisions never echo parser output or saved private instructions. */
export const REVIEW_SETTINGS_HOLD_REASON =
    'Risk or approval settings are invalid. Check your configuration.';

const reviewSettingsKeys = [
    'approvalPolicies',
    'approvalLabels',
    'approvalAuthors',
    'approvalSensitivePaths',
    'findingDismissal',
    'approvalRiskActive',
    'approvalRiskInstructions',
    'riskAssessmentActive',
    'riskCriteria',
    'riskReviewRouting',
] as const;

const listsNobody = (value: unknown) =>
    value === undefined ||
    value === null ||
    (typeof value === 'object' &&
        !Array.isArray(value) &&
        ['users', 'teams'].every((key) => {
            const entries = (value as Record<string, unknown>)[key];
            return (
                entries === undefined ||
                (Array.isArray(entries) && !entries.length)
            );
        }));

/**
 * Keep code review available without allowing invalid policy data to approve.
 * A list of who can dismiss findings dropped here is marked, so it confirms
 * nobody rather than reading as no list at all.
 */
export function unavailableReviewSettings<T extends object>(
    source: T,
    reason: string,
) {
    const safe = { ...source } as T & Partial<CodeReviewConfig>;
    const droppedList = !listsNobody(safe.findingDismissal);
    for (const key of reviewSettingsKeys) delete safe[key];
    safe.reviewSettingsError = reason;
    if (droppedList) safe.findingDismissalUnreadable = true;
    return safe;
}
