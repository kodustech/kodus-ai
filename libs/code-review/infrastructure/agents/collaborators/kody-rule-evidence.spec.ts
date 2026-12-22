import {
    hasRuleEvidence,
    hasSourceRefutation,
    EVIDENCE_WALL_MS,
    grepHits,
    grepHitTargets,
    kodyRuleEvidenceVerifier,
} from './kody-rule-evidence';
import { LLM } from '@libs/llm/llm';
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

    it("judges only the candidate's file: another file's excerpt is context", () => {
        const other = {
            path: 'src/other.ts',
            content: '18: @route("/other")',
        };
        expect(
            hasRuleEvidence(
                violation,
                false,
                [read, other],
                'src/controller.ts',
            ),
        ).toBe(true);
        expect(
            hasRuleEvidence(
                { ...violation, path: 'src/other.ts' },
                false,
                [read, other],
                './src/controller.ts',
            ),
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

describe('Kody Rule evidence grep hits', () => {
    const call = (output: string, args: object = { pattern: 'X' }) => ({
        args,
        output,
    });

    it('reads every match line, with the path of a one-file grep from its arguments', () => {
        const output = [
            'src/config/env.schema.ts-4-export const envSchema = z.object({',
            'src/config/env.schema.ts:5:  GRADE_CACHE_TTL: z.coerce.number(),',
            'src/config/env.schema.ts:9:  OTHER: z.string(),',
            '--',
            './src/grades/average.ts:3:const ttl = process.env.GRADE_CACHE_TTL;',
        ].join('\n');
        const single = [
            '4-  DATABASE_URL: z.string(),',
            '5:  A: "b:12:c"',
        ].join('\n');
        const { hits, incomplete } = grepHits([
            call(output),
            call(single, { pattern: 'A', path: './src/config/env.schema.ts' }),
            call('No matches found.'),
            call('Error searching for "(": regex parse error'),
        ]);
        expect(incomplete).toBeUndefined();
        expect(hits).toEqual([
            { path: 'src/config/env.schema.ts', line: 5 },
            { path: 'src/config/env.schema.ts', line: 9 },
            { path: 'src/grades/average.ts', line: 3 },
            { path: 'src/config/env.schema.ts', line: 5 },
        ]);
        expect(grepHitTargets(hits)).toEqual([
            { path: 'src/config/env.schema.ts', startLine: 1, endLine: 29 },
            { path: 'src/grades/average.ts', startLine: 1, endLine: 23 },
        ]);
    });

    it.each([
        [
            'a cut output',
            'src/a.ts:1:x\n... (12 more matches hidden — narrow with a more specific regex)',
            {},
            'grep_output_cut',
        ],
        [
            'matches hidden in secret files',
            'Matches were found, but the part of the output that was read only had matches in secret files, which are not shown.',
            {},
            'unparsed_grep_output',
        ],
        [
            'a path outside the checkout',
            '../etc/passwd:1:root',
            {},
            'path_outside_repo',
        ],
        [
            'a linked repository',
            '[org/api] src/a.ts:1:x',
            { repo: 'org/api' },
            'linked_repo',
        ],
    ])('does not know every match after %s', (_name, output, args, reason) => {
        expect(
            grepHits([call(output, { pattern: 'X', ...args })]).incomplete,
        ).toBe(reason);
    });
});

// QA FAIL on #3062: a model retry after a grep-only first run read the wrong
// files, and the judge read "not in the excerpts" as "not declared". The
// recovery is now a deterministic read of the cited line and the grep hits.
describe('Kody Rule evidence recovery', () => {
    afterEach(() => jest.restoreAllMocks());

    const schema = [
        "import { z } from 'zod';",
        '',
        'export const envSchema = z.object({',
        '  DATABASE_URL: z.string(),',
        '  GRADE_CACHE_TTL: z.coerce.number(),',
        '});',
    ];
    const average = [
        "import { env } from '../config/env';",
        '',
        'const ttl = Number(process.env.GRADE_CACHE_TTL);',
        'export const average = (xs: number[]) => xs.length;',
    ];
    const repo: Record<string, string[]> = {
        'src/config/env.schema.ts': schema,
        'src/grades/average.ts': average,
    };
    const fileShard = {
        filename: 'src/grades/average.ts',
        system: '',
        user: '',
        ruleUuids: ['rule'],
        ruleUnits: [
            {
                uuid: 'rule',
                title: 'Every environment variable read in code must be declared in the environment schema.',
            },
        ],
        verifyRepositoryFacts: true,
    };
    const candidate = {
        ruleId: 1,
        suggestionContent:
            'GRADE_CACHE_TTL is not declared in the environment schema.',
        relevantLinesStart: 3,
    };
    const grepHit = [
        'src/config/env.schema.ts-4-  DATABASE_URL: z.string(),',
        'src/config/env.schema.ts:5:  GRADE_CACHE_TTL: z.coerce.number(),',
        '--',
        'src/grades/average.ts:3:const ttl = Number(process.env.GRADE_CACHE_TTL);',
    ].join('\n');
    const submitted = (verdict: object) => ({
        status: 'completed',
        steps: [],
        artifacts: [{ type: 'submitVerdict', payload: verdict }],
    });
    const keepTrue = { keep: true, confidence: 'low', rationale: 'unsure' };
    // The first run only greps, then submits `verdict`.
    const grepOnly = (
        verdict: object = keepTrue,
        output = grepHit,
        args: object = { pattern: 'GRADE_CACHE_TTL' },
    ) =>
        jest
            .spyOn(AiSdkAgentRunner.prototype, 'run')
            .mockImplementation(async (_spec: any, _input: any, ctx: any) => {
                ctx.services.grepCalls.push({ args, output });
                return submitted(verdict) as never;
            });
    // The sandbox search: `path:line:content`, or `line:content` when the
    // path is one file, as rg prints them.
    const search = jest.fn(async (pattern: string, path: string) => {
        const scope = path.replace(/^\.\//, '');
        return Object.entries(repo)
            .filter(([file]) => scope === '.' || file.startsWith(scope))
            .flatMap(([file, lines]) =>
                lines.flatMap((text, i) =>
                    new RegExp(pattern).test(text)
                        ? [
                              file === scope
                                  ? `${i + 1}:${text}`
                                  : `${file}:${i + 1}:${text}`,
                          ]
                        : [],
                ),
            )
            .join('\n');
    });
    const reader = () =>
        jest.fn(async (path: string, start: number, end: number) => {
            const lines = repo[path];
            if (!lines) throw new Error('ENOENT');
            return lines.slice(Math.max(0, start - 1), end).join('\n');
        });
    const verify = (
        read: jest.Mock = reader(),
        extra: Partial<ReviewAgentInput> = {},
    ) =>
        kodyRuleEvidenceVerifier(
            {
                changedFiles: [],
                prTitle: 'Average grades',
                remoteCommands: {
                    read,
                    grep: search,
                    listDir: jest.fn(async () => ''),
                },
                ...extra,
            } as unknown as ReviewAgentInput,
            undefined,
            true,
        )(candidate, fileShard, Date.now() + 60_000);
    const judged = (judge: jest.SpyInstance) =>
        JSON.parse((judge.mock.calls[0][0] as { user: string }).user);

    it('reads the cited line and the grep hits, with no second model run, and the judge sees the schema', async () => {
        const run = grepOnly();
        const read = reader();
        const judge = jest.spyOn(LLM, 'run').mockResolvedValue({
            ...violation,
            verdict: 'satisfied',
            path: 'src/config/env.schema.ts',
            line: 5,
        } as never);

        await expect(verify(read)).resolves.toBe('satisfied');

        expect(run).toHaveBeenCalledTimes(1);
        expect(read).toHaveBeenCalledWith('src/grades/average.ts', 1, 63);
        expect(read).toHaveBeenCalledWith('src/config/env.schema.ts', 1, 25);
        const { excerpts } = judged(judge);
        expect(excerpts.map(({ path }: { path: string }) => path)).toEqual([
            'src/grades/average.ts',
            'src/config/env.schema.ts',
        ]);
        expect(excerpts[1].content).toContain(
            '5: ' + '  GRADE_CACHE_TTL: z.coerce.number(),',
        );
    });

    it('verifies a violation only against the source it read', async () => {
        grepOnly(keepTrue, 'No matches found.');
        jest.spyOn(LLM, 'run').mockResolvedValue({
            ...violation,
            path: 'src/grades/average.ts',
            line: 3,
        } as never);

        await expect(verify()).resolves.toBe('verified');
    });

    it('does not recover when the first run concluded there is no violation', async () => {
        const run = grepOnly({
            keep: false,
            confidence: 'high',
            rationale:
                'GRADE_CACHE_TTL is declared at src/config/env.schema.ts:5.',
        });
        const read = reader();
        const judge = jest.spyOn(LLM, 'run');

        await expect(verify(read)).resolves.toBe('no_excerpts');

        expect(run).toHaveBeenCalledTimes(1);
        expect(read).not.toHaveBeenCalled();
        expect(judge).not.toHaveBeenCalled();
    });

    it('never judges on grep output alone', async () => {
        grepOnly();
        const read = jest.fn(async () => {
            throw new Error('sandbox gone');
        });
        const judge = jest.spyOn(LLM, 'run');

        await expect(verify(read)).resolves.toBe('insufficient_evidence');

        expect(read).toHaveBeenCalled();
        expect(judge).not.toHaveBeenCalled();
    });

    it('discards every read when the recovery is cut', async () => {
        grepOnly();
        const review = new AbortController();
        const base = reader();
        const read = jest.fn(async (path: string, s: number, e: number) => {
            if (path === 'src/config/env.schema.ts') {
                review.abort();
                return new Promise<string>(() => undefined);
            }
            return base(path, s, e);
        });
        const judge = jest.spyOn(LLM, 'run');

        await expect(
            verify(read, { parentSignal: review.signal }),
        ).resolves.toBe('no_excerpts');
        expect(judge).not.toHaveBeenCalled();
    });

    it('does not recover when the collector already read source', async () => {
        jest.spyOn(AiSdkAgentRunner.prototype, 'run').mockImplementation(
            async (_spec: any, _input: any, ctx: any) => {
                ctx.services.readEvidence.push({
                    path: 'src/grades/average.ts',
                    content:
                        '3: const ttl = Number(process.env.GRADE_CACHE_TTL);',
                });
                return submitted(keepTrue) as never;
            },
        );
        const read = reader();
        jest.spyOn(LLM, 'run').mockResolvedValue({
            ...violation,
            path: 'src/grades/average.ts',
            line: 3,
        } as never);

        await expect(verify(read)).resolves.toBe('verified');
        expect(read).not.toHaveBeenCalled();
    });

    it('does not recover when the review is already cancelled', async () => {
        grepOnly();
        const read = reader();
        const review = new AbortController();
        review.abort();

        await expect(
            verify(read, { parentSignal: review.signal }),
        ).resolves.toBe('no_excerpts');
        expect(read).not.toHaveBeenCalled();
    });

    it('skips the recovery when the first attempt exhausts the budget', async () => {
        jest.useFakeTimers({ now: 0 });
        try {
            jest.spyOn(AiSdkAgentRunner.prototype, 'run').mockImplementation(
                async (_spec: any, _input: any, ctx: any) => {
                    await new Promise((resolve) => setTimeout(resolve, 90_000));
                    ctx.services.grepCalls.push({ args: {}, output: grepHit });
                    return submitted(keepTrue) as never;
                },
            );
            const read = reader();
            const judge = jest.spyOn(LLM, 'run');
            const checked = kodyRuleEvidenceVerifier(
                {
                    changedFiles: [],
                    prTitle: 'Average grades',
                    remoteCommands: { read },
                } as unknown as ReviewAgentInput,
                undefined,
                true,
            )(candidate, fileShard, Date.now() + 180_000);

            await jest.advanceTimersByTimeAsync(90_000);
            await expect(checked).resolves.toBe('no_excerpts');
            expect(read).not.toHaveBeenCalled();
            expect(judge).not.toHaveBeenCalled();
        } finally {
            jest.useRealTimers();
        }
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
                        prTitle: 'Average grades',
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

    // QA FAIL on #3062 after #3179: a file-name list, a one-file grep, or
    // more matched files than the reads allow left the schema unread, and
    // the judge took "not in the excerpts" for "not declared".
    it('reads the files a names-only grep listed, at their matching lines', async () => {
        const run = grepOnly(
            keepTrue,
            'src/config/env.schema.ts\nsrc/grades/average.ts',
            {
                pattern: 'GRADE_CACHE_TTL',
                namesOnly: true,
            },
        );
        const read = reader();
        const judge = jest
            .spyOn(LLM, 'run')
            .mockResolvedValue({ ...violation, verdict: 'satisfied' } as never);

        await expect(verify(read)).resolves.toBe('satisfied');

        expect(run).toHaveBeenCalledTimes(1);
        expect(search).toHaveBeenCalledWith('GRADE_CACHE_TTL', '.', undefined);
        expect(read).toHaveBeenCalledWith('src/config/env.schema.ts', 1, 25);
        expect(
            judged(judge).excerpts.map(({ path }: { path: string }) => path),
        ).toEqual(['src/grades/average.ts', 'src/config/env.schema.ts']);
    });

    it('reads a one-file names-only grep the sandbox listed by line number', async () => {
        grepOnly(keepTrue, '5', {
            pattern: 'GRADE_CACHE_TTL',
            path: 'src/config/env.schema.ts',
            namesOnly: true,
        });
        const read = reader();
        jest.spyOn(LLM, 'run').mockResolvedValue({
            ...violation,
            verdict: 'satisfied',
        } as never);

        await expect(verify(read)).resolves.toBe('satisfied');
        expect(read).toHaveBeenCalledWith('src/config/env.schema.ts', 1, 25);
    });

    it('withholds a names-only grep whose listed file no longer matches', async () => {
        grepOnly(keepTrue, 'src/config/env.schema.ts', {
            pattern: 'NOT_IN_REPO',
            namesOnly: true,
        });
        const judge = jest.spyOn(LLM, 'run');

        await expect(verify()).resolves.toBe('insufficient_evidence');
        expect(judge).not.toHaveBeenCalled();
    });

    it('reads a one-file grep at the path it searched', async () => {
        grepOnly(keepTrue, '5:  GRADE_CACHE_TTL: z.coerce.number(),', {
            pattern: 'GRADE_CACHE_TTL',
            path: 'src/config/env.schema.ts',
        });
        const read = reader();
        jest.spyOn(LLM, 'run').mockResolvedValue({
            ...violation,
            verdict: 'satisfied',
        } as never);

        await expect(verify(read)).resolves.toBe('satisfied');
        expect(read).toHaveBeenCalledWith('src/config/env.schema.ts', 1, 25);
    });

    it.each([
        [
            'more matched files than it reads',
            Array.from(
                { length: 7 },
                (_, i) => `src/f${i}.ts:1:GRADE_CACHE_TTL`,
            ).join('\n'),
        ],
        [
            'a cut grep output',
            `${grepHit}\n... (3 more matches hidden — narrow with a more specific regex)`,
        ],
        ['a matched file it cannot read', 'src/missing.ts:5:GRADE_CACHE_TTL'],
    ])('withholds, without judging, after %s', async (_name, output) => {
        grepOnly(keepTrue, output);
        const judge = jest.spyOn(LLM, 'run');

        await expect(verify()).resolves.toBe('insufficient_evidence');
        expect(judge).not.toHaveBeenCalled();
    });

    it("does not verify a compliant file with another file's violation", async () => {
        grepOnly(keepTrue, grepHit);
        jest.spyOn(LLM, 'run').mockResolvedValue({
            ...violation,
            path: 'src/config/env.schema.ts',
            line: 5,
        } as never);

        await expect(verify()).resolves.toBe('unsupported_citation');
    });

    it('reads what the grep matched when the collector read only the cited file', async () => {
        jest.spyOn(AiSdkAgentRunner.prototype, 'run').mockImplementation(
            async (_spec: any, _input: any, ctx: any) => {
                ctx.services.readEvidence.push({
                    path: 'src/grades/average.ts',
                    content:
                        '3: const ttl = Number(process.env.GRADE_CACHE_TTL);',
                });
                ctx.services.grepCalls.push({
                    args: { pattern: 'GRADE_CACHE_TTL', namesOnly: true },
                    output: 'src/config/env.schema.ts\nsrc/grades/average.ts',
                });
                return submitted(keepTrue) as never;
            },
        );
        const read = reader();
        const judge = jest
            .spyOn(LLM, 'run')
            .mockResolvedValue({ ...violation, verdict: 'satisfied' } as never);

        await expect(verify(read)).resolves.toBe('satisfied');
        expect(read).toHaveBeenCalledTimes(1);
        expect(read).toHaveBeenCalledWith('src/config/env.schema.ts', 1, 25);
        expect(
            judged(judge).excerpts.map(({ path }: { path: string }) => path),
        ).toEqual(['src/grades/average.ts', 'src/config/env.schema.ts']);
    });

    it('keeps the reads of a collector that read source when its grep was cut', async () => {
        jest.spyOn(AiSdkAgentRunner.prototype, 'run').mockImplementation(
            async (_spec: any, _input: any, ctx: any) => {
                ctx.services.readEvidence.push({
                    path: 'src/grades/average.ts',
                    content:
                        '3: const ttl = Number(process.env.GRADE_CACHE_TTL);',
                });
                ctx.services.grepCalls.push({
                    args: { pattern: 'process.env' },
                    output: `${grepHit}\n... (60 more matches hidden — narrow with a more specific regex)`,
                });
                return submitted(keepTrue) as never;
            },
        );
        const read = reader();
        jest.spyOn(LLM, 'run').mockResolvedValue({
            ...violation,
            path: 'src/grades/average.ts',
            line: 3,
        } as never);

        await expect(verify(read)).resolves.toBe('verified');
        expect(read).not.toHaveBeenCalled();
    });
});
