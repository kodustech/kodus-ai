export const humanReviewLabelPattern = /^\S(?:[^\r\n]*\S)?$/;
export const humanReviewLabelMaxLength = 50;

export function isHumanReviewLabelName(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        value.length <= humanReviewLabelMaxLength &&
        humanReviewLabelPattern.test(value)
    );
}
