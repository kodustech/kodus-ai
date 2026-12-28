import { IntentJudge } from './intent-judge';

/** A judge whose model call does what `call` does, with a short analyzer limit. */
function judgeWhose(
    call: () => Promise<unknown>,
    {
        signal,
        timeoutMs = 40,
    }: { signal?: AbortSignal; timeoutMs?: number } = {},
) {
    const judge = new IntentJudge(
        undefined,
        { analyzerTimeoutMs: timeoutMs, analyzerMaxIterations: 1 },
        { organizationId: 'org-1', signal },
    );
    (judge as any).runner = () => ({ run: call });
    return judge;
}

const input = {
    instructions: 'Judge the task.',
    task: { tracker: 'Linear', id: 'KOD-1', title: 'Export as CSV' },
    taskText: 'Export the report as CSV.',
    taskQuality: { grade: 'usable' },
    diff: '+export function toCsv() {}',
    userLanguage: 'en-US',
} as any;

describe('IntentJudge · a model that does not answer in time (#2747)', () => {
    it('keeps a model that fails at once a failure', async () => {
        // A limit no busy test machine reaches before the failure lands.
        const verdict = await judgeWhose(
            () => Promise.reject(new Error('invalid x-api-key')),
            { timeoutMs: 10_000 },
        ).judge(input);

        expect(verdict).toMatchObject({
            needsMoreInfo: true,
            reason: 'analyzer_failure',
        });
    });

    it('does not blame the model when the validation itself was stopped', async () => {
        const stop = new AbortController();
        const judge = judgeWhose(
            () =>
                new Promise((_, reject) => {
                    stop.abort();
                    setTimeout(() => reject(new Error('aborted')), 60);
                }),
            { signal: stop.signal },
        );

        const verdict = await judge.judge(input);

        expect(verdict.reason).toBe('analyzer_failure');
    });
});
