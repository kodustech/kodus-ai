import {
    hasRuleEvidence,
    hasSourceRefutation,
    EVIDENCE_WALL_MS,
    kodyRuleEvidenceVerifier,
} from './kody-rule-evidence';
import { LLM } from '@libs/llm/llm';
import { createLogger } from '@libs/core/log/logger';
import {
    RateLimitPausedClock,
    waitRateLimitWindow,
} from '@libs/llm/rate-limit-window';
import { AiSdkAgentRunner } from '@libs/agent-harness/infrastructure/ai-sdk/ai-sdk-agent-runner';
import {
    INTENT_BUDGET_CHARS,
    PR_DESCRIPTION_BUDGET_CHARS,
} from './kody-rules-sharded.judge';
import type { ReviewAgentInput } from '../review-agent.contract';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: jest.fn(() => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
    })),
}));

const read = {
    path: 'src/controller.ts',
    content: '18: @route("/export")\n19: exportReports() { return report; }',
};

const violation = {
    rationale: 'The route lacks the required check.',
    regressionCoverageClaim: false,
    existingRegressionPath: '',
    existingRegressionLine: 0,
    verdict: 'violated' as const,
    path: 'src/controller.ts',
    line: 18,
};

describe('Kody Rule evidence', () => {
    it('accepts a refutation only when it cites a decisive line that was read', () => {
        const protectedRoute = {
            path: read.path,
            content: '18: @requirePolicy(Access.ExportReports)',
        };
        const refutation = {
            keep: false,
            confidence: 'high' as const,
            rationale: 'The guard is applied at src/controller.ts:18.',
        };
        expect(hasSourceRefutation(refutation, [protectedRoute])).toBe(true);
        expect(hasSourceRefutation(refutation, [])).toBe(false);
        expect(
            hasSourceRefutation(
                {
                    ...refutation,
                    rationale: 'The guard is at src/controller.ts:29.',
                },
                [protectedRoute],
            ),
        ).toBe(false);
        expect(
            hasSourceRefutation({ ...refutation, confidence: 'low' }, [
                protectedRoute,
            ]),
        ).toBe(false);
    });

    it('rejects a contrast-case complaint when the verifier found an existing test that pins the fix', () => {
        const spec = {
            path: 'record.spec.ts',
            content:
                '4: expect(run(timedOut)).toBe(false);\n7: expect(run(success)).toBe(true);',
        };
        const verdict = {
            ...violation,
            regressionCoverageClaim: true,
            path: spec.path,
            line: 7,
            existingRegressionPath: spec.path,
            existingRegressionLine: 4,
        };
        expect(hasRuleEvidence(verdict, false, [spec])).toBe(false);
        expect(
            hasRuleEvidence(
                { ...verdict, regressionCoverageClaim: false },
                false,
                [spec],
            ),
        ).toBe(true);
        expect(
            hasRuleEvidence({ ...verdict, existingRegressionLine: 99 }, false, [
                spec,
            ]),
        ).toBe(true);
    });
    it.each(['satisfied', 'not_applicable', 'insufficient_evidence'] as const)(
        'withholds a %s candidate even when the cited location was read',
        (verdict) => {
            expect(
                hasRuleEvidence({ ...violation, verdict }, false, [read]),
            ).toBe(false);
        },
    );

    it('requires a violation and a citation to code actually read', () => {
        expect(hasRuleEvidence(violation, false, [read])).toBe(true);
        expect(hasRuleEvidence(violation, false, [])).toBe(false);
        expect(
            hasRuleEvidence({ ...violation, path: 'unread.ts' }, false, [read]),
        ).toBe(false);
        expect(hasRuleEvidence({ ...violation, line: 17 }, false, [read])).toBe(
            false,
        );
        expect(
            hasRuleEvidence(violation, false, [
                { ...read, content: 'Error reading file' },
            ]),
        ).toBe(false);
    });

    it('allows PR metadata for a metadata-only claim, never in place of repository evidence', () => {
        const metadata = {
            ...violation,
            path: 'PR title',
            line: 0,
        };
        expect(hasRuleEvidence(metadata, true, [])).toBe(true);
        expect(hasRuleEvidence(metadata, false, [])).toBe(false);
    });
});

describe('Kody Rule evidence deadline', () => {
    afterEach(() => jest.restoreAllMocks());

    const candidate = {
        ruleId: 1,
        suggestionContent: 'Missing issue in title',
    };
    const shard = {
        filename: null,
        system: '',
        user: '',
        ruleUuids: ['rule'],
        ruleUnits: [{ uuid: 'rule' }],
        verifyRepositoryFacts: true,
    };
    const verify = () =>
        kodyRuleEvidenceVerifier(
            {
                changedFiles: [],
                prTitle: 'Update title',
            } as unknown as ReviewAgentInput,
            undefined,
            false,
        );

    it('withholds a candidate once the deadline expires without asking for a verdict', async () => {
        const judge = jest
            .spyOn(LLM, 'run')
            .mockResolvedValue({ verdict: 'satisfied' } as never);
        const deadline = Date.now() + 50;
        jest.spyOn(Date, 'now').mockReturnValue(deadline);
        await expect(verify()(candidate, shard, deadline)).rejects.toThrow(
            'deadline',
        );
        expect(judge).not.toHaveBeenCalled();
    });

    // #2130 QA of #2803: under a per-minute limit the whole review shared,
    // the check's agent loop waited the named windows past its 90 s and the
    // abort cut the wait ("Delay was aborted"); the shard's evidence budget
    // ran out on the same waits.
    describe('time spent waiting a window a per-minute 429 names', () => {
        beforeEach(() => jest.useFakeTimers({ now: 0 }));
        afterEach(() => jest.useRealTimers());

        it("does not abort the candidate's check while it waits", async () => {
            let signal: AbortSignal | undefined;
            jest.spyOn(AiSdkAgentRunner.prototype, 'run').mockImplementation(
                async (_spec: any, _input: any, ctx: any) => {
                    signal = ctx.signal;
                    // Six named 20 s windows: 120 s past the 90 s cap.
                    for (let i = 0; i < 6; i++) {
                        await waitRateLimitWindow(20_000, ctx.signal);
                    }
                    return {
                        status: 'completed',
                        steps: [],
                        artifacts: [],
                    } as never;
                },
            );
            jest.spyOn(LLM, 'run').mockResolvedValue({
                verdict: 'satisfied',
            } as never);

            const checked = kodyRuleEvidenceVerifier(
                {
                    changedFiles: [],
                    prTitle: 'Update title',
                } as unknown as ReviewAgentInput,
                undefined,
                true,
            )(candidate, shard, Date.now() + 180_000);
            await jest.advanceTimersByTimeAsync(120_000);

            await expect(checked).resolves.toBe('satisfied');
            expect(signal?.aborted).toBe(false);
        });

        it('still stops a check that works past 90 s', async () => {
            jest.spyOn(AiSdkAgentRunner.prototype, 'run').mockImplementation(
                (_spec: any, _input: any, ctx: any) =>
                    new Promise((_, reject) =>
                        ctx.signal.addEventListener('abort', () =>
                            reject(ctx.signal.reason),
                        ),
                    ),
            );
            const judge = jest.spyOn(LLM, 'run');

            const checked = kodyRuleEvidenceVerifier(
                {
                    changedFiles: [],
                    prTitle: 'Update title',
                } as unknown as ReviewAgentInput,
                undefined,
                true,
            )(candidate, shard, Date.now() + 180_000);
            const outcome = expect(checked).rejects.toThrow(/timeout/);
            await jest.advanceTimersByTimeAsync(90_000);

            await outcome;
            expect(judge).not.toHaveBeenCalled();
        });

        // #2831 review: the paused clocks bound the work, not the waiting.
        // A cancelled review, and a check waiting past EVIDENCE_WALL_MS in
        // real time, stop waiting and re-sending on the org's key.
        const waitingForever = () =>
            jest
                .spyOn(AiSdkAgentRunner.prototype, 'run')
                .mockImplementation(async (_spec: any, _i: any, ctx: any) => {
                    for (;;) await waitRateLimitWindow(20_000, ctx.signal);
                });

        it('stops a waiting check when the review is cancelled', async () => {
            waitingForever();
            const judge = jest.spyOn(LLM, 'run');
            const review = new AbortController();

            const checked = kodyRuleEvidenceVerifier(
                {
                    changedFiles: [],
                    prTitle: 'Update title',
                    parentSignal: review.signal,
                } as unknown as ReviewAgentInput,
                undefined,
                true,
            )(candidate, shard, Date.now() + 180_000);
            const outcome = expect(checked).rejects.toBeDefined();
            await jest.advanceTimersByTimeAsync(30_000);
            review.abort();
            await jest.advanceTimersByTimeAsync(0);

            await outcome;
            expect(judge).not.toHaveBeenCalled();
        });

        it('stops a check that waits past its real-time ceiling', async () => {
            waitingForever();
            const judge = jest.spyOn(LLM, 'run');

            const checked = kodyRuleEvidenceVerifier(
                {
                    changedFiles: [],
                    prTitle: 'Update title',
                } as unknown as ReviewAgentInput,
                undefined,
                true,
            )(candidate, shard, Date.now() + 180_000);
            const outcome = expect(checked).rejects.toBeDefined();
            await jest.advanceTimersByTimeAsync(EVIDENCE_WALL_MS);

            await outcome;
            expect(judge).not.toHaveBeenCalled();
        });

        it("stops at the shard's real-time deadline, not after a fresh ceiling", async () => {
            waitingForever();
            const settled = jest.fn();

            kodyRuleEvidenceVerifier(
                {
                    changedFiles: [],
                    prTitle: 'Update title',
                } as unknown as ReviewAgentInput,
                undefined,
                true,
            )(
                candidate,
                shard,
                Date.now() + 180_000,
                new RateLimitPausedClock(),
                Date.now() + 60_000,
            ).catch(settled);
            await jest.advanceTimersByTimeAsync(60_000);

            expect(settled).toHaveBeenCalled();
        });

        it("hands the review's cancellation to the verdict call", async () => {
            jest.spyOn(AiSdkAgentRunner.prototype, 'run').mockResolvedValue({
                status: 'completed',
                steps: [],
                artifacts: [],
            } as never);
            const judge = jest
                .spyOn(LLM, 'run')
                .mockResolvedValue({ verdict: 'satisfied' } as never);
            const review = new AbortController();

            await kodyRuleEvidenceVerifier(
                {
                    changedFiles: [],
                    prTitle: 'Update title',
                    parentSignal: review.signal,
                } as unknown as ReviewAgentInput,
                undefined,
                true,
            )(candidate, shard, Date.now() + 180_000);
            const sent = (judge.mock.calls[0][0] as { signal?: AbortSignal })
                .signal;
            review.abort();

            expect(sent?.aborted).toBe(true);
        });

        it("measures the shard's deadline on the review's evidence clock", async () => {
            const judge = jest
                .spyOn(LLM, 'run')
                .mockResolvedValue({ verdict: 'satisfied' } as never);
            const reviewClock = new RateLimitPausedClock();
            const deadline = reviewClock.now() + 180_000;
            // Other checks of the review waited 200 s of windows.
            const waited = reviewClock.run(() => waitRateLimitWindow(200_000));
            await jest.advanceTimersByTimeAsync(200_000);
            await waited;

            await expect(
                verify()(candidate, shard, deadline, reviewClock),
            ).resolves.toBe('satisfied');
            expect(judge).toHaveBeenCalledTimes(1);
        });
    });

    const judgedCandidate = async (
        prBody: string | undefined,
        verifier = (body: string | undefined) =>
            kodyRuleEvidenceVerifier(
                {
                    changedFiles: [],
                    prTitle: 'Update title',
                    prBody: body,
                } as unknown as ReviewAgentInput,
                undefined,
                false,
            ),
    ) => {
        const judge = jest
            .spyOn(LLM, 'run')
            .mockResolvedValue({ verdict: 'satisfied' } as never);
        await expect(
            verifier(prBody)(candidate, shard, Date.now() + 60_000),
        ).resolves.toBe('satisfied');
        const { user, system } = judge.mock.calls[0][0] as {
            user: string;
            system: string;
        };
        return { sent: JSON.parse(user), system };
    };

    it('judges a PR-metadata candidate on the whole description, not its first 1,000 characters', async () => {
        const prBody = `${'Context. '.repeat(200)}\n## Test plan\nRan the suite.`;
        const { sent, system } = await judgedCandidate(prBody);

        expect(sent.description).toBe(prBody);
        expect(sent).not.toHaveProperty('descriptionTruncated');
        expect(system).toContain(
            'Only that field says the description was cut',
        );

        // Guard, as before the fix: a PR with no description sends no key.
        jest.restoreAllMocks();
        const { sent: none } = await judgedCandidate(undefined);
        expect(none).not.toHaveProperty('description');
        expect(none).not.toHaveProperty('descriptionTruncated');
    });

    it('flags a cut description in its own field', async () => {
        const { sent } = await judgedCandidate(
            'z'.repeat(PR_DESCRIPTION_BUDGET_CHARS + 10),
        );

        expect(sent.description).toHaveLength(PR_DESCRIPTION_BUDGET_CHARS);
        expect(sent.descriptionTruncated).toBe(true);
    });

    it('gives a file-level candidate the 1,000-character intent its shard read', async () => {
        const run = jest
            .spyOn(AiSdkAgentRunner.prototype, 'run')
            .mockResolvedValue({
                status: 'completed',
                steps: [],
                artifacts: [],
            } as never);
        jest.spyOn(LLM, 'run').mockResolvedValue({
            verdict: 'satisfied',
        } as never);
        await kodyRuleEvidenceVerifier(
            {
                changedFiles: [],
                prTitle: 'Update title',
                prBody: 'y'.repeat(5000),
            } as unknown as ReviewAgentInput,
            undefined,
            true,
        )(
            { ...candidate, relevantLinesStart: 3 },
            { ...shard, filename: 'src/a.ts' },
            Date.now() + 60_000,
        );

        const sent = JSON.parse(
            (run.mock.calls[0][1] as { prompt: string }).prompt,
        );
        expect(sent.description).toHaveLength(INTENT_BUDGET_CHARS);
        expect(sent.descriptionTruncated).toBe(true);
    });

    // QA X2 on #2420: a PR-title rule scoped to files is judged per file,
    // where a "PR title" citation was never accepted, so the issue's own case
    // was withheld as unsupported_citation and never reached the PR.
    // QA Failed 5 on #2420: the shard model gave the title claim a line, and a
    // lined candidate could not rest on the title, so it was never posted.
    // The metadata verdict now says the line is not what it is about.
    it.each([
        ['cites no line', undefined, true, 'verified'],
        ['cites a line', 12, true, 'verified_pr_metadata'],
        // Nothing read: no code to tell the line apart from the title.
        ['cites a line, with nothing read', 12, false, 'no_excerpts'],
    ])(
        'decides a file-shard candidate on the PR title when it %s',
        async (_name, relevantLinesStart, readFile, expected) => {
            jest.spyOn(AiSdkAgentRunner.prototype, 'run').mockImplementation(
                async (_spec: any, _input: any, ctx: any) => {
                    if (readFile)
                        ctx.services.readEvidence.push({
                            path: 'src/CheckinReport.cs',
                            content: '12: using System;',
                        });
                    return {
                        status: 'completed',
                        steps: [],
                        artifacts: [],
                    } as never;
                },
            );
            jest.spyOn(LLM, 'run').mockResolvedValue({
                ...violation,
                rationale: 'The title is "update".',
                path: 'PR title',
                line: 0,
            } as never);

            await expect(
                kodyRuleEvidenceVerifier(
                    {
                        changedFiles: [],
                        prTitle: 'update',
                    } as unknown as ReviewAgentInput,
                    undefined,
                    true,
                )(
                    { ...candidate, relevantLinesStart },
                    { ...shard, filename: 'src/CheckinReport.cs' },
                    Date.now() + 60_000,
                ),
            ).resolves.toBe(expected);
        },
    );

    it.each([
        [
            'cites code it never read',
            { path: 'src/CheckinReport.cs', line: 12 },
            {},
        ],
        [
            'needs repository evidence',
            { path: 'PR title', line: 0 },
            { needsRepositoryEvidence: true },
        ],
    ])(
        'still withholds a lined file-shard candidate whose verdict %s',
        async (_name, citation, over) => {
            jest.spyOn(AiSdkAgentRunner.prototype, 'run').mockImplementation(
                async (_spec: any, _input: any, ctx: any) => {
                    ctx.services.readEvidence.push({
                        path: 'src/CheckinReport.cs',
                        content: '3: using System;',
                    });
                    return {
                        status: 'completed',
                        steps: [],
                        artifacts: [],
                    } as never;
                },
            );
            jest.spyOn(LLM, 'run').mockResolvedValue({
                ...violation,
                ...citation,
            } as never);

            await expect(
                kodyRuleEvidenceVerifier(
                    {
                        changedFiles: [],
                        prTitle: 'update',
                    } as unknown as ReviewAgentInput,
                    undefined,
                    true,
                )(
                    { ...candidate, relevantLinesStart: 12, ...over },
                    { ...shard, filename: 'src/CheckinReport.cs' },
                    Date.now() + 60_000,
                ),
            ).resolves.toBe('unsupported_citation');
        },
    );

    it.each([
        [700, 700],
        [180_000, 90_000],
    ])(
        'limits the verdict timeout with %i ms remaining',
        async (remaining, expected) => {
            const judge = jest
                .spyOn(LLM, 'run')
                .mockResolvedValue({ verdict: 'satisfied' } as never);
            const now = Date.now();
            jest.spyOn(Date, 'now').mockReturnValue(now);
            await expect(
                verify()(candidate, shard, now + remaining),
            ).resolves.toBe('satisfied');
            expect(judge).toHaveBeenCalledWith(
                expect.objectContaining({ timeoutMs: expected }),
            );
        },
    );
});

describe('Kody Rule evidence recovery retry', () => {
    afterEach(() => jest.restoreAllMocks());

    const fileShard = {
        filename: 'src/Component.vue',
        system: '',
        user: '',
        ruleUuids: ['rule'],
        ruleUnits: [{ uuid: 'rule' }],
        verifyRepositoryFacts: true,
    };
    const candidate = {
        ruleId: 1,
        suggestionContent: 'The template block comes before the script.',
        relevantLinesStart: 1,
    };
    const violated = {
        ...violation,
        path: 'src/Component.vue',
        line: 1,
    };
    const source = (...lines: string[]) => `${lines.join('\n')}\n`;
    const completed = { status: 'completed', steps: [], artifacts: [] };
    let calls = 0;
    // The first run only greps; the second (the retry) runs `retry`.
    const collector = (
        retry: (ctx: any) => Promise<unknown> | unknown = () => undefined,
    ) =>
        jest
            .spyOn(AiSdkAgentRunner.prototype, 'run')
            .mockImplementation(
                async (_spec: any, _input: any, ctx: any) => {
                    if (calls++ > 0) await retry(ctx);
                    return completed as never;
                },
            );
    const readsOnRetry = (path: string, content: string) => (ctx: any) =>
        ctx.services.readEvidence.push({ path, content });
    const verify = (
        extra: Partial<ReviewAgentInput> = {},
        repoAvailable = true,
    ) =>
        kodyRuleEvidenceVerifier(
            {
                changedFiles: [],
                prTitle: 'Add vue component',
                remoteCommands: { read: jest.fn() },
                ...extra,
            } as unknown as ReviewAgentInput,
            undefined,
            repoAvailable,
        )(candidate, fileShard, Date.now() + 60_000);
    beforeEach(() => {
        calls = 0;
    });

    it('retries once with a read-only collector when nothing was read, then judges the excerpt', async () => {
        const run = collector(
            readsOnRetry(
                'src/Component.vue',
                source('1: <template>', '2: </template>', '3: <script setup>'),
            ),
        );
        const judge = jest
            .spyOn(LLM, 'run')
            .mockResolvedValue(violated as never);

        await expect(verify()).resolves.toBe('verified');

        expect(run).toHaveBeenCalledTimes(2);
        const sent = JSON.parse(
            (judge.mock.calls[0][0] as { user: string }).user,
        );
        expect(sent.excerpts[0].path).toBe('src/Component.vue');
        expect(sent.excerpts[0].content).toContain('1: <template>');
    });

    it('does not approve a compliant file: the judge still decides', async () => {
        collector(
            readsOnRetry(
                'src/Component.vue',
                source('1: <script setup>', '2: </script>', '3: <template>'),
            ),
        );
        jest.spyOn(LLM, 'run').mockResolvedValue({
            ...violated,
            verdict: 'satisfied',
        } as never);

        await expect(verify()).resolves.toBe('satisfied');
    });

    it('withholds the candidate when the retry reads nothing, without retrying again', async () => {
        const run = collector();
        const judge = jest.spyOn(LLM, 'run');

        await expect(verify()).resolves.toBe('no_excerpts');

        expect(run).toHaveBeenCalledTimes(2);
        expect(judge).not.toHaveBeenCalled();
    });

    it('withholds the candidate when the retry fails', async () => {
        const run = collector(() => {
            throw new Error('sandbox gone');
        });
        const judge = jest.spyOn(LLM, 'run');

        await expect(verify()).resolves.toBe('no_excerpts');

        expect(run).toHaveBeenCalledTimes(2);
        expect(judge).not.toHaveBeenCalled();
    });

    it('logs only the classification of a recovery failure', async () => {
        const factory = jest.mocked(createLogger);
        const index = factory.mock.calls.findIndex(
            ([name]) => name === 'KodyRuleEvidence',
        );
        expect(index).toBeGreaterThanOrEqual(0);
        const logger = factory.mock.results[index].value;
        jest.mocked(logger.log).mockClear();
        collector(() => {
            throw Object.assign(new Error('private prompt and credentials'), {
                statusCode: 429,
            });
        });
        await expect(verify()).resolves.toBe('no_excerpts');

        const failure = jest
            .mocked(logger.log)
            .mock.calls.find(
                ([entry]) =>
                    entry.message === 'Kody Rule evidence recovery failed',
            )?.[0];
        expect(failure).toStrictEqual({
            message: 'Kody Rule evidence recovery failed',
            context: 'KodyRuleEvidence',
            metadata: {
                prNumber: undefined,
                filename: 'src/Component.vue',
                line: 1,
                ruleId: 'rule',
                shardRuleId: 1,
                errorCategory: 'RATE_LIMIT',
            },
        });
        expect(JSON.stringify(failure)).not.toContain(
            'private prompt and credentials',
        );
    });

    it('discards source read before the retry fails', async () => {
        collector((ctx) => {
            readsOnRetry('src/Component.vue', '1: <template>')(ctx);
            throw new Error('sandbox gone');
        });
        const judge = jest.spyOn(LLM, 'run');

        await expect(verify()).resolves.toBe('no_excerpts');
        expect(judge).not.toHaveBeenCalled();
    });

    describe('collection time budget', () => {
        beforeEach(() => jest.useFakeTimers({ now: 0 }));
        afterEach(() => jest.useRealTimers());

        it.each([0, 20_000])(
            'shares 90 seconds across attempts after a %i ms rate-limit wait',
            async (waitMs) => {
                let retrySignal: AbortSignal | undefined;
                let attempts = 0;
                jest.spyOn(
                    AiSdkAgentRunner.prototype,
                    'run',
                ).mockImplementation(
                    async (_spec: any, _input: any, ctx: any) => {
                        if (attempts++ === 0) {
                            await new Promise((resolve) =>
                                setTimeout(resolve, 80_000),
                            );
                            if (waitMs)
                                await waitRateLimitWindow(waitMs, ctx.signal);
                            return completed as never;
                        }
                        retrySignal = ctx.signal;
                        ctx.services.readEvidence.push({
                            path: 'src/Component.vue',
                            content: '1: <template>',
                        });
                        return await new Promise<never>((_, reject) => {
                            ctx.signal.addEventListener('abort', () =>
                                reject(ctx.signal.reason),
                            );
                        });
                    },
                );
                const judge = jest.spyOn(LLM, 'run');
                const checked = kodyRuleEvidenceVerifier(
                    {
                        changedFiles: [],
                        prTitle: 'Add vue component',
                    } as unknown as ReviewAgentInput,
                    undefined,
                    true,
                )(candidate, fileShard, Date.now() + 180_000);

                await jest.advanceTimersByTimeAsync(80_000 + waitMs);
                expect(attempts).toBe(2);
                expect(retrySignal?.aborted).toBe(false);
                await jest.advanceTimersByTimeAsync(9_999);
                expect(retrySignal?.aborted).toBe(false);
                await jest.advanceTimersByTimeAsync(1);

                await expect(checked).resolves.toBe('no_excerpts');
                expect(retrySignal?.aborted).toBe(true);
                expect(judge).not.toHaveBeenCalled();
            },
        );

        it('skips the retry when the first attempt exhausts the budget', async () => {
            const run = jest
                .spyOn(AiSdkAgentRunner.prototype, 'run')
                .mockImplementation(async () => {
                    await new Promise((resolve) => setTimeout(resolve, 90_000));
                    return completed as never;
                });
            const judge = jest.spyOn(LLM, 'run');
            const checked = kodyRuleEvidenceVerifier(
                {
                    changedFiles: [],
                    prTitle: 'Add vue component',
                } as unknown as ReviewAgentInput,
                undefined,
                true,
            )(candidate, fileShard, Date.now() + 180_000);

            await jest.advanceTimersByTimeAsync(90_000);
            await expect(checked).resolves.toBe('no_excerpts');
            expect(run).toHaveBeenCalledTimes(1);
            expect(judge).not.toHaveBeenCalled();
        });
    });

    it.each([
        ['repository evidence required', true, 'sandbox_unavailable'],
        ['metadata allowed', false, 'no_excerpts'],
    ])(
        'does not read or judge without a sandbox (%s)',
        async (_name, needsRepositoryEvidence, expected) => {
            const run = jest.spyOn(AiSdkAgentRunner.prototype, 'run');
            const read = jest.fn();
            const judge = jest.spyOn(LLM, 'run');

            await expect(
                kodyRuleEvidenceVerifier(
                    {
                        changedFiles: [],
                        prTitle: 'Add vue component',
                        remoteCommands: { read },
                    } as unknown as ReviewAgentInput,
                    undefined,
                    false,
                )(
                    { ...candidate, needsRepositoryEvidence } as never,
                    fileShard,
                    Date.now() + 60_000,
                ),
            ).resolves.toBe(expected);
            expect(run).not.toHaveBeenCalled();
            expect(read).not.toHaveBeenCalled();
            expect(judge).not.toHaveBeenCalled();
        },
    );

    it('does not retry when the collector already read source', async () => {
        const run = jest
            .spyOn(AiSdkAgentRunner.prototype, 'run')
            .mockImplementation(async (_spec: any, _input: any, ctx: any) => {
                ctx.services.readEvidence.push({
                    path: 'src/Component.vue',
                    content: '1: <script setup lang="ts">',
                });
                return completed as never;
            });
        jest.spyOn(LLM, 'run').mockResolvedValue(violated as never);

        await expect(verify()).resolves.toBe('verified');
        expect(run).toHaveBeenCalledTimes(1);
    });

    it('retries with only readFile and submitVerdict', async () => {
        const run = collector();
        jest.spyOn(LLM, 'run');

        await verify();

        const names = (run.mock.calls[1][0] as any).tools
            .list()
            .map(({ name }: { name: string }) => name);
        expect(names).toEqual(['readFile', 'submitVerdict']);
    });

    it('does not retry when the review is already cancelled', async () => {
        const run = collector();
        const review = new AbortController();
        review.abort();

        await expect(verify({ parentSignal: review.signal })).resolves.toBe(
            'no_excerpts',
        );
        expect(run).toHaveBeenCalledTimes(1);
    });
});
