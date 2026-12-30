/**
 * The answer cap of a one-shot call to a model that may think first. Thinking
 * counts against the cap (DeepSeek V4.1 Flash spends up to about 16,000 tokens
 * on it whatever budget it is given): a cap sized for the answer alone is
 * spent before the first word, paid for, and answers nothing. A slot's own,
 * lower cap is the team's choice and stays.
 */
const THINKING_ANSWER_CAP = 32_000;

export function thinkingAnswerCap(slotCap?: number | null): number {
    return slotCap && slotCap > 0
        ? Math.min(slotCap, THINKING_ANSWER_CAP)
        : THINKING_ANSWER_CAP;
}

/**
 * The model gave no answer, or one the request's shape rejects: the AI SDK's
 * empty-output error, or the schema check that reads the answer.
 */
export function isUnusableAnswer(error: unknown): boolean {
    const name = (error as { name?: unknown })?.name;
    return (
        name === 'AI_NoOutputGeneratedError' ||
        name === 'NoOutputGeneratedError' ||
        name === 'ZodError' ||
        name === 'AI_NoObjectGeneratedError' ||
        name === 'AI_TypeValidationError'
    );
}
