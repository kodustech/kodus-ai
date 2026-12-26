import { isUnusableAnswer, thinkingAnswerCap } from './model-answer';

it('leaves room to think and answer, and keeps a lower cap the team chose', () => {
    // The thinking measured on DeepSeek V4.1 Flash, plus an answer.
    expect(thinkingAnswerCap()).toBeGreaterThan(20_000);
    expect(thinkingAnswerCap(0)).toBe(thinkingAnswerCap());
    expect(thinkingAnswerCap(8_000)).toBe(8_000);
    expect(thinkingAnswerCap(64_000)).toBe(thinkingAnswerCap());
});

it('tells an answer that cannot be used from a call that failed', () => {
    const named = (name: string) => Object.assign(new Error('x'), { name });
    expect(isUnusableAnswer(named('AI_NoOutputGeneratedError'))).toBe(true);
    expect(isUnusableAnswer(named('AbortError'))).toBe(false);
    expect(isUnusableAnswer(undefined)).toBe(false);
});
