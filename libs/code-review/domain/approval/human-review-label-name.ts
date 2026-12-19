export const humanReviewLabelPattern = /^\S(?:[^\r\n]*\S)?$/;
export const humanReviewLabelMaxLength = 50;
export const DEFAULT_HUMAN_REVIEW_LABEL_NAME = 'kody-ready-for-human-review';

export function isHumanReviewLabelName(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        value.length <= humanReviewLabelMaxLength &&
        humanReviewLabelPattern.test(value)
    );
}

interface HumanReviewLabelConfig {
    humanReviewLabelName?: string;
    approvalLabels?: readonly string[];
    approvalPolicies?: readonly { labels?: readonly string[] }[];
}

/**
 * The label Kody adds and removes for human review, whether or not the
 * setting is on now. None when the team uses that name as an approval label:
 * Kody leaves it to them.
 */
export function managedHumanReviewLabelName(
    config: HumanReviewLabelConfig,
): string | undefined {
    const name = config.humanReviewLabelName ?? DEFAULT_HUMAN_REVIEW_LABEL_NAME;
    if (!isHumanReviewLabelName(name)) return undefined;
    const approvalInputs = [
        ...(config.approvalLabels ?? []),
        ...(config.approvalPolicies ?? []).flatMap((p) => p.labels ?? []),
    ];
    return approvalInputs.some(
        (label) => label.toLowerCase() === name.toLowerCase(),
    )
        ? undefined
        : name;
}

/** The PR's labels without the one Kody manages. */
export function withoutManagedHumanReviewLabel(
    labels: string[] | undefined,
    config: HumanReviewLabelConfig,
): string[] | undefined {
    const managed = managedHumanReviewLabelName(config)?.toLowerCase();
    return managed
        ? labels?.filter((label) => label.toLowerCase() !== managed)
        : labels;
}
