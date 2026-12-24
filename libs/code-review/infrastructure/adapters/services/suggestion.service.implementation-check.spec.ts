import { SuggestionService } from './suggestion.service';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import { ImplementationStatus } from '@libs/platformData/domain/pullRequests/enums/implementationStatus.enum';
import { IMPLEMENTATION_CHECK_VERSION } from '@libs/platformData/domain/pullRequests/implementation-status';
import { PullRequestsEntity } from '@libs/platformData/domain/pullRequests/entities/pullRequests.entity';

const org = { organizationId: 'org-1', teamId: 'team-1' };

const sent = (id: string, relevantFile = 'app/a.rb', extra = {}) => ({
    id,
    relevantFile,
    deliveryStatus: DeliveryStatus.SENT,
    implementationStatus: ImplementationStatus.NOT_IMPLEMENTED,
    ...extra,
});

const decidedRecord = (verdict: ImplementationStatus) => ({
    checkedAt: expect.any(String),
    version: IMPLEMENTATION_CHECK_VERSION,
    outcome: 'decided',
    verdict,
});

const unmeasuredRecord = (reason: string) => ({
    checkedAt: expect.any(String),
    version: IMPLEMENTATION_CHECK_VERSION,
    outcome: 'unmeasured',
    reason,
});

// An unmeasured outcome writes only the fields it owns, so a verdict stored
// meanwhile is never replaced.
const unmeasuredFields = (reason: string) =>
    Object.fromEntries(
        Object.entries(unmeasuredRecord(reason)).map(([key, value]) => [
            `implementationCheck.${key}`,
            value,
        ]),
    );

describe('SuggestionService.checkImplementedSuggestions', () => {
    let aiAnalysisService: { checkSuggestionImplementation: jest.Mock };
    let pullRequestService: {
        updateSuggestion: jest.Mock;
        updateSuggestionsOfPullRequest: jest.Mock;
    };
    let permissionValidationService: { resolveTaskSlot: jest.Mock };
    let service: SuggestionService;

    // The model answers every suggestion it is asked about with `status`.
    const answerAll = (status: ImplementationStatus) =>
        aiAnalysisService.checkSuggestionImplementation.mockImplementation(
            async ({ suggestions }) => ({
                verdicts: suggestions.map((s) => ({ id: s.id, status })),
                unmeasured: [],
            }),
        );

    beforeEach(() => {
        aiAnalysisService = {
            checkSuggestionImplementation: jest
                .fn()
                .mockResolvedValue({ verdicts: [], unmeasured: [] }),
        };
        // The single update of the check cannot apply (a record stored as
        // null), so these cases pin the per-suggestion writes it falls back
        // to. The single update itself is covered at the end of the file.
        pullRequestService = {
            updateSuggestion: jest.fn().mockResolvedValue({}),
            updateSuggestionsOfPullRequest: jest.fn().mockRejectedValue(
                Object.assign(new Error('path not viable'), {
                    name: 'MongoServerError',
                    code: 28,
                }),
            ),
        };
        permissionValidationService = {
            resolveTaskSlot: jest
                .fn()
                .mockResolvedValue({ provider: 'openai', model: 'gpt-x' }),
        };
        service = new SuggestionService(
            aiAnalysisService as any,
            pullRequestService as any,
            {} as any,
            {} as any,
            permissionValidationService as any,
        );
    });

    const check = (
        savedSuggestions: unknown[],
        changedFiles: unknown[],
        diffSource?: string,
        removedFiles?: string[],
    ) =>
        service.checkImplementedSuggestions({
            organizationAndTeamData: org,
            prNumber: 42,
            changedFiles: changedFiles as any,
            savedSuggestions: savedSuggestions as any,
            ...(diffSource ? { diffSource: diffSource as any } : {}),
            ...(removedFiles ? { removedFiles } : {}),
        });

    const writesFor = (id: string) =>
        pullRequestService.updateSuggestion.mock.calls.filter(
            ([written]) => written === id,
        );

    it('skips with NO_SUGGESTIONS when nothing sent is left to check', async () => {
        const result = await check(
            [
                sent('done', 'app/a.rb', {
                    implementationStatus: ImplementationStatus.IMPLEMENTED,
                }),
                sent('unsent', 'app/a.rb', {
                    deliveryStatus: DeliveryStatus.NOT_SENT,
                }),
            ],
            [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }],
        );

        expect(result).toEqual({
            skipped: 'NO_SUGGESTIONS',
            checked: 0,
            persisted: [],
            decided: 0,
            unmeasured: [],
        });
        expect(
            aiAnalysisService.checkSuggestionImplementation,
        ).not.toHaveBeenCalled();
    });

    it('checks a finding delivered inside a single comment like one of its own', async () => {
        answerAll(ImplementationStatus.IMPLEMENTED);

        await check(
            [
                sent('s-in-summary', 'app/a.rb', {
                    deliveryStatus: DeliveryStatus.SENT_IN_SINGLE_COMMENT,
                    singleCommentId: 'pr-level-1',
                }),
            ],
            [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@\n-a\n+b' }],
        );

        expect(writesFor('s-in-summary')).toEqual([
            [
                's-in-summary',
                {
                    implementationStatus: ImplementationStatus.IMPLEMENTED,
                    implementationCheck: decidedRecord(
                        ImplementationStatus.IMPLEMENTED,
                    ),
                    updatedAt: expect.any(String),
                },
                org,
                {
                    implementationStatusNotIn: [
                        ImplementationStatus.IMPLEMENTED,
                    ],
                    returnDocument: false,
                },
            ],
        ]);
    });

    it('skips with NO_RELEVANT_CHANGES when no suggested file changed', async () => {
        const result = await check(
            [sent('s-1', 'app/a.rb')],
            [{ filename: 'app/other.rb', patch: '@@ -1 +1 @@' }],
        );

        expect(result).toEqual({
            skipped: 'NO_RELEVANT_CHANGES',
            checked: 1,
            persisted: [],
            decided: 0,
            unmeasured: [],
        });
    });

    it('asks once per changed file, with that file patch and what each of its suggestions asked', async () => {
        await check(
            [
                sent('s-index', 'src/index.ts', {
                    suggestionContent: 'Use || instead of &&.',
                    fullExplanation: 'The long reasoning behind it.',
                    existingCode: 'a && b',
                    improvedCode: 'a || b',
                    relevantLinesStart: 3,
                    relevantLinesEnd: 4,
                    comment: { id: 1 },
                }),
                sent('s-utils', 'src/utils.ts', {
                    fullExplanation: 'Escape the url.',
                    existingCode: 'url',
                    improvedCode: '',
                }),
                sent('s-other', 'src/other.ts'),
            ],
            [
                { filename: 'src/index.ts', patch: 'patch1' },
                { filename: 'src/utils.ts', patch: 'patch2' },
                { filename: 'src/untouched-by-kody.ts', patch: 'patch3' },
            ],
        );

        const calls =
            aiAnalysisService.checkSuggestionImplementation.mock.calls.map(
                ([params]) => params,
            );
        expect(calls).toHaveLength(2);
        expect(calls).toEqual(
            expect.arrayContaining([
                {
                    organizationAndTeamData: org,
                    prNumber: 42,
                    byokConfig: { provider: 'openai', model: 'gpt-x' },
                    file: { filename: 'src/index.ts', patch: 'patch1' },
                    suggestions: [
                        {
                            id: 's-index',
                            relevantLinesStart: 3,
                            relevantLinesEnd: 4,
                            problem: 'Use || instead of &&.',
                            existingCode: 'a && b',
                            improvedCode: 'a || b',
                        },
                    ],
                },
                expect.objectContaining({
                    file: { filename: 'src/utils.ts', patch: 'patch2' },
                    suggestions: [
                        expect.objectContaining({
                            id: 's-utils',
                            problem: 'Escape the url.',
                            improvedCode: '',
                        }),
                    ],
                }),
            ]),
        );
    });

    it('raises a status with a write that cannot overwrite an equal or higher one', async () => {
        answerAll(ImplementationStatus.IMPLEMENTED);

        const result = await check(
            [
                sent('s-1', 'app/a.rb', {
                    implementationStatus:
                        ImplementationStatus.PARTIALLY_IMPLEMENTED,
                }),
            ],
            [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }],
        );

        expect(pullRequestService.updateSuggestion).toHaveBeenCalledWith(
            's-1',
            {
                implementationStatus: ImplementationStatus.IMPLEMENTED,
                implementationCheck: decidedRecord(
                    ImplementationStatus.IMPLEMENTED,
                ),
                updatedAt: expect.any(String),
            },
            org,
            {
                implementationStatusNotIn: [ImplementationStatus.IMPLEMENTED],
                returnDocument: false,
            },
        );
        expect(result).toEqual({
            checked: 1,
            decided: 1,
            persisted: [
                {
                    id: 's-1',
                    implementationStatus: ImplementationStatus.IMPLEMENTED,
                },
            ],
            unmeasured: [],
        });
    });

    it('keeps a recorded partial when the new verdict is lower, recording only what the check saw', async () => {
        answerAll(ImplementationStatus.NOT_IMPLEMENTED);

        const result = await check(
            [
                sent('s-1', 'app/a.rb', {
                    implementationStatus:
                        ImplementationStatus.PARTIALLY_IMPLEMENTED,
                }),
            ],
            [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }],
        );

        expect(writesFor('s-1')).toEqual([
            [
                's-1',
                {
                    implementationCheck: decidedRecord(
                        ImplementationStatus.NOT_IMPLEMENTED,
                    ),
                },
                org,
                { returnDocument: false },
            ],
        ]);
        expect(result.persisted).toEqual([]);
        expect(result.decided).toBe(1);
    });

    it('records only the check when a concurrent check already raised the status', async () => {
        answerAll(ImplementationStatus.PARTIALLY_IMPLEMENTED);
        // The conditional write matched nothing: the stored status is already
        // partial or higher.
        pullRequestService.updateSuggestion.mockResolvedValueOnce(null);

        const result = await check(
            [sent('s-1', 'app/a.rb')],
            [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }],
        );

        expect(writesFor('s-1')).toEqual([
            [
                's-1',
                expect.objectContaining({
                    implementationStatus:
                        ImplementationStatus.PARTIALLY_IMPLEMENTED,
                }),
                org,
                {
                    implementationStatusNotIn: [
                        ImplementationStatus.PARTIALLY_IMPLEMENTED,
                        ImplementationStatus.IMPLEMENTED,
                    ],
                    returnDocument: false,
                },
            ],
            [
                's-1',
                {
                    implementationCheck: decidedRecord(
                        ImplementationStatus.PARTIALLY_IMPLEMENTED,
                    ),
                },
                org,
                { returnDocument: false },
            ],
        ]);
        expect(result.persisted).toEqual([]);
    });

    it('records what the model could not decide as unmeasured, leaving the status alone', async () => {
        aiAnalysisService.checkSuggestionImplementation.mockResolvedValue({
            verdicts: [],
            unmeasured: [{ id: 's-1', reason: 'invalid_output' }],
        });

        const result = await check(
            [sent('s-1')],
            [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }],
        );

        expect(writesFor('s-1')).toEqual([
            [
                's-1',
                unmeasuredFields('invalid_output'),
                org,
                { returnDocument: false },
            ],
        ]);
        expect(result.unmeasured).toEqual([
            { id: 's-1', reason: 'invalid_output' },
        ]);
    });

    it('marks one file llm_error when its call throws, and still decides the others', async () => {
        aiAnalysisService.checkSuggestionImplementation.mockImplementation(
            async ({ file, suggestions }) => {
                if (file.filename === 'src/bad.ts') throw new Error('boom');
                return {
                    verdicts: suggestions.map((s) => ({
                        id: s.id,
                        status: ImplementationStatus.IMPLEMENTED,
                    })),
                    unmeasured: [],
                };
            },
        );

        const result = await check(
            [sent('s-bad', 'src/bad.ts'), sent('s-good', 'src/good.ts')],
            [
                { filename: 'src/bad.ts', patch: 'p1' },
                { filename: 'src/good.ts', patch: 'p2' },
            ],
        );

        expect(result.unmeasured).toEqual([
            { id: 's-bad', reason: 'llm_error' },
        ]);
        expect(result.persisted).toEqual([
            {
                id: 's-good',
                implementationStatus: ImplementationStatus.IMPLEMENTED,
            },
        ]);
    });

    it.each([
        ['the whole PR', 'full'],
        ['no review to diff from', 'none'],
    ])(
        'records diff_unavailable without asking the model when the diff is %s',
        async (_, diffSource) => {
            const result = await check(
                [sent('s-1', 'app/a.rb'), sent('s-2', 'app/elsewhere.rb')],
                [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }],
                diffSource,
            );

            expect(
                aiAnalysisService.checkSuggestionImplementation,
            ).not.toHaveBeenCalled();
            expect(result.unmeasured).toEqual([
                { id: 's-1', reason: 'diff_unavailable' },
            ]);
            expect(writesFor('s-1')).toEqual([
                [
                    's-1',
                    unmeasuredFields('diff_unavailable'),
                    org,
                    { returnDocument: false },
                ],
            ]);
            expect(writesFor('s-2')).toEqual([]);
        },
    );

    it('records diff_unavailable for a changed file the provider sent without a patch', async () => {
        answerAll(ImplementationStatus.IMPLEMENTED);

        const result = await check(
            [sent('s-1', 'app/a.rb'), sent('s-2', 'app/b.rb')],
            [
                { filename: 'app/a.rb' },
                { filename: 'app/b.rb', patch: '@@ -1 +1 @@' },
            ],
        );

        expect(result.unmeasured).toEqual([
            { id: 's-1', reason: 'diff_unavailable' },
        ]);
        expect(result.decided).toBe(1);
    });

    it('records diff_too_large without asking the model when the patch alone exceeds the context window', async () => {
        permissionValidationService.resolveTaskSlot.mockResolvedValue({
            provider: 'openai',
            model: 'gpt-x',
            maxInputTokens: 1000,
        });

        const result = await check(
            [sent('s-1', 'app/a.rb')],
            [{ filename: 'app/a.rb', patch: 'x'.repeat(10_000) }],
        );

        expect(
            aiAnalysisService.checkSuggestionImplementation,
        ).not.toHaveBeenCalled();
        expect(result.unmeasured).toEqual([
            { id: 's-1', reason: 'diff_too_large' },
        ]);
    });

    it('checks only the hunks near the suggestion when the whole patch is too big (#2964)', async () => {
        permissionValidationService.resolveTaskSlot.mockResolvedValue({
            provider: 'openai',
            model: 'gpt-x',
            maxInputTokens: 3000,
        });
        const far = Array.from({ length: 20 }, (_, i) => {
            const at = 1000 + i * 200;
            return `@@ -${at},1 +${at},1 @@\n-${'old '.repeat(60)}\n+${'new '.repeat(60)}`;
        }).join('\n');
        const near =
            '@@ -10,1 +10,1 @@\n-const total = a / b;\n+const total = b ? a / b : 0;';

        await check(
            [
                sent('s-1', 'app/a.rb', {
                    relevantLinesStart: 10,
                    relevantLinesEnd: 10,
                }),
            ],
            [{ filename: 'app/a.rb', patch: `${near}\n${far}` }],
        );

        const [call] =
            aiAnalysisService.checkSuggestionImplementation.mock.calls;
        expect(call[0].file.patch).toBe(near);
    });

    describe('on a patch cut to the hunks near the suggestion', () => {
        const cut = () => {
            permissionValidationService.resolveTaskSlot.mockResolvedValue({
                provider: 'openai',
                model: 'gpt-x',
                maxInputTokens: 3000,
            });
            const far = Array.from({ length: 20 }, (_, i) => {
                const at = 1000 + i * 200;
                return `@@ -${at},1 +${at},1 @@\n-${'old '.repeat(60)}\n+${'new '.repeat(60)}`;
            }).join('\n');
            return check(
                [
                    sent('s-1', 'app/a.rb', {
                        relevantLinesStart: 10,
                        relevantLinesEnd: 10,
                    }),
                ],
                [
                    {
                        filename: 'app/a.rb',
                        patch: `@@ -10,1 +10,1 @@\n-a / b\n+b ? a / b : 0\n${far}`,
                    },
                ],
            );
        };

        it('keeps an implemented verdict: the fix is in what the model saw', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);
            const result = await cut();
            expect(result.unmeasured).toEqual([]);
            expect(result.decided).toBe(1);
        });

        it('leaves not implemented unmeasured: the fix may be in the hunks left out', async () => {
            answerAll(ImplementationStatus.NOT_IMPLEMENTED);
            const result = await cut();
            expect(result.unmeasured).toEqual([
                { id: 's-1', reason: 'diff_too_large' },
            ]);
            expect(result.decided).toBe(0);
        });
    });

    it('still records diff_too_large when the hunks near the suggestion do not fit either', async () => {
        permissionValidationService.resolveTaskSlot.mockResolvedValue({
            provider: 'openai',
            model: 'gpt-x',
            maxInputTokens: 1000,
        });

        const result = await check(
            [
                sent('s-1', 'app/a.rb', {
                    relevantLinesStart: 10,
                    relevantLinesEnd: 10,
                }),
            ],
            [
                {
                    filename: 'app/a.rb',
                    patch: `@@ -10,1 +10,1 @@\n+${'x'.repeat(10_000)}\n@@ -900,1 +900,1 @@\n+y`,
                },
            ],
        );

        expect(
            aiAnalysisService.checkSuggestionImplementation,
        ).not.toHaveBeenCalled();
        expect(result.unmeasured).toEqual([
            { id: 's-1', reason: 'diff_too_large' },
        ]);
    });

    it('counts a dense patch at its real tokens, not at 3 characters a token (#2233)', async () => {
        permissionValidationService.resolveTaskSlot.mockResolvedValue({
            provider: 'openai_compatible',
            model: 'local-open-weights',
            maxInputTokens: 16_000,
        });
        // Numbers with no space between them: about 1.2 characters a token.
        let seed = 3;
        let patch = '+';
        while (patch.length < 20_000) {
            seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
            patch += `${seed % 256},`;
        }

        const result = await check(
            [sent('s-1', 'assets/table.csv')],
            [{ filename: 'assets/table.csv', patch }],
        );

        expect(
            aiAnalysisService.checkSuggestionImplementation,
        ).not.toHaveBeenCalled();
        expect(result.unmeasured).toEqual([
            { id: 's-1', reason: 'diff_too_large' },
        ]);
    });

    it("keeps room for the slot's own answer limit, not a flat quarter of the window", async () => {
        permissionValidationService.resolveTaskSlot.mockResolvedValue({
            provider: 'openai_compatible',
            model: 'local-open-weights',
            maxInputTokens: 16_000,
            maxOutputTokens: 1_000,
        });
        // About 13k tokens: over three quarters of the window, within what
        // a 1k answer leaves.
        const patch = Array.from(
            { length: 1_250 },
            (_, line) => `+export const value${line} = compute(${line});`,
        ).join('\n');

        await check(
            [sent('s-1', 'app/values.ts')],
            [{ filename: 'app/values.ts', patch }],
        );

        expect(
            aiAnalysisService.checkSuggestionImplementation,
        ).toHaveBeenCalledTimes(1);
    });

    it('keeps room for the answer a structured call sends, not a thinking budget it never does', async () => {
        permissionValidationService.resolveTaskSlot.mockResolvedValue({
            provider: 'anthropic',
            model: 'claude-haiku-4-5-20251001',
            apiKey: 'k',
            maxInputTokens: 40_000,
            maxOutputTokens: 8_192,
        });
        // About 28.5k tokens: within 40k beside the 8k answer the call sends,
        // over what an 8k answer plus a thinking budget would leave.
        const patch = Array.from(
            { length: 2_520 },
            (_, line) => `+export const value${line} = compute(${line});`,
        ).join('\n');

        await check(
            [sent('s-1', 'app/values.ts')],
            [{ filename: 'app/values.ts', patch }],
        );

        expect(
            aiAnalysisService.checkSuggestionImplementation,
        ).toHaveBeenCalledTimes(1);
    });

    it("keeps room for the fallback's answer when it is the larger one", async () => {
        permissionValidationService.resolveTaskSlot.mockResolvedValue({
            provider: 'openai_compatible',
            model: 'local-open-weights',
            maxInputTokens: 16_000,
            maxOutputTokens: 1_000,
            fallback: {
                provider: 'openai_compatible',
                model: 'other-open-weights',
                maxInputTokens: 16_000,
                maxOutputTokens: 8_000,
            },
        });
        // About 13k tokens: fits beside the primary's 1k answer, not the
        // fallback's 8k.
        const patch = Array.from(
            { length: 1_250 },
            (_, line) => `+export const value${line} = compute(${line});`,
        ).join('\n');

        const result = await check(
            [sent('s-1', 'app/values.ts')],
            [{ filename: 'app/values.ts', patch }],
        );

        expect(
            aiAnalysisService.checkSuggestionImplementation,
        ).not.toHaveBeenCalled();
        expect(result.unmeasured).toEqual([
            { id: 's-1', reason: 'diff_too_large' },
        ]);
    });

    it("sizes the check by the fallback's window when it is the smaller one", async () => {
        permissionValidationService.resolveTaskSlot.mockResolvedValue({
            provider: 'openai',
            model: 'gpt-x',
            maxInputTokens: 1_000_000,
            fallback: {
                provider: 'openai_compatible',
                model: 'local-open-weights',
                maxInputTokens: 1_000,
            },
        });

        const result = await check(
            [sent('s-1', 'app/a.rb')],
            [{ filename: 'app/a.rb', patch: 'x'.repeat(10_000) }],
        );

        expect(
            aiAnalysisService.checkSuggestionImplementation,
        ).not.toHaveBeenCalled();
        expect(result.unmeasured).toEqual([
            { id: 's-1', reason: 'diff_too_large' },
        ]);
    });

    it('counts what the prompt carries for each suggestion, not just the patch, against the context window', async () => {
        permissionValidationService.resolveTaskSlot.mockResolvedValue({
            provider: 'openai',
            model: 'gpt-x',
            maxInputTokens: 1000,
        });
        // The patch alone fits (500 of 750 tokens); twenty suggestions do not.
        const suggestions = Array.from({ length: 20 }, (_, i) =>
            sent(`s-${i}`, 'app/a.rb', { existingCode: 'y'.repeat(200) }),
        );

        const result = await check(suggestions, [
            { filename: 'app/a.rb', patch: 'x'.repeat(1_500) },
        ]);

        expect(
            aiAnalysisService.checkSuggestionImplementation,
        ).not.toHaveBeenCalled();
        expect(result.unmeasured).toHaveLength(20);
        expect(
            result.unmeasured.every((u) => u.reason === 'diff_too_large'),
        ).toBe(true);
    });

    it('replaces an unmeasured record stored as null whole, since it holds no verdict', async () => {
        aiAnalysisService.checkSuggestionImplementation.mockResolvedValue({
            verdicts: [],
            unmeasured: [{ id: 's-1', reason: 'llm_error' }],
        });
        pullRequestService.updateSuggestion.mockRejectedValueOnce(
            Object.assign(new Error('path not viable'), {
                name: 'MongoServerError',
                code: 28,
            }),
        );

        await check(
            [sent('s-1', 'app/a.rb', { implementationCheck: null })],
            [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }],
        );

        expect(writesFor('s-1')).toEqual([
            [
                's-1',
                unmeasuredFields('llm_error'),
                org,
                { returnDocument: false },
            ],
            [
                's-1',
                { implementationCheck: unmeasuredRecord('llm_error') },
                org,
                // Only while still null: a record another check wrote stays.
                { returnDocument: false, implementationCheckIsNull: true },
            ],
        ]);
    });

    it('writes the unmeasured outcome field by field when another check replaced the null record first', async () => {
        aiAnalysisService.checkSuggestionImplementation.mockResolvedValue({
            verdicts: [],
            unmeasured: [{ id: 's-1', reason: 'llm_error' }],
        });
        pullRequestService.updateSuggestion
            .mockRejectedValueOnce(
                Object.assign(new Error('path not viable'), {
                    name: 'MongoServerError',
                    code: 28,
                }),
            )
            // The guarded replace matches nothing: the record is no longer null.
            .mockResolvedValueOnce(null);

        await check(
            [sent('s-1', 'app/a.rb', { implementationCheck: null })],
            [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }],
        );

        expect(writesFor('s-1')).toEqual([
            [
                's-1',
                unmeasuredFields('llm_error'),
                org,
                { returnDocument: false },
            ],
            [
                's-1',
                { implementationCheck: unmeasuredRecord('llm_error') },
                org,
                { returnDocument: false, implementationCheckIsNull: true },
            ],
            [
                's-1',
                unmeasuredFields('llm_error'),
                org,
                { returnDocument: false },
            ],
        ]);
    });

    it('leaves the stored verdict alone when a later check cannot decide', async () => {
        aiAnalysisService.checkSuggestionImplementation.mockResolvedValue({
            verdicts: [],
            unmeasured: [{ id: 's-1', reason: 'llm_error' }],
        });

        await check(
            [
                sent('s-1', 'app/a.rb', {
                    implementationCheck: {
                        checkedAt: '2026-11-01T00:00:00.000Z',
                        outcome: 'decided',
                        verdict: ImplementationStatus.NOT_IMPLEMENTED,
                    },
                }),
            ],
            [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }],
        );

        expect(writesFor('s-1')).toEqual([
            [
                's-1',
                unmeasuredFields('llm_error'),
                org,
                { returnDocument: false },
            ],
        ]);
    });

    it('reads a legacy spelling of the stored status: never re-checks an implemented one, never lowers one', async () => {
        answerAll(ImplementationStatus.NOT_IMPLEMENTED);

        const result = await check(
            [
                sent('legacy-done', 'app/a.rb', {
                    implementationStatus: 'IMPLEMENTED',
                }),
                sent('legacy-partial', 'app/a.rb', {
                    implementationStatus: 'Partially Implemented',
                }),
            ],
            [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }],
        );

        const asked =
            aiAnalysisService.checkSuggestionImplementation.mock.calls[0][0].suggestions.map(
                (x: { id: string }) => x.id,
            );
        expect(asked).toEqual(['legacy-partial']);
        expect(
            writesFor('legacy-partial').some(
                ([, data]) => 'implementationStatus' in data,
            ),
        ).toBe(false);
        expect(result.persisted).toEqual([]);
    });

    // One comment can stand for the same problem in several places: the
    // dedup keeps one finding and lists the others under "Also found in".
    describe('a suggestion that groups several locations', () => {
        const grouped = (extra: Record<string, unknown> = {}) =>
            sent('s-1', 'app/a.rb', {
                relevantLinesStart: 1,
                relevantLinesEnd: 2,
                suggestionContent:
                    'Escape the query.\n\n**Also found in:**\n- `app/b.rb:10-12`',
                existingCode: 'where(raw)',
                improvedCode: 'where(sanitize(raw))',
                alsoFoundIn: ['app/b.rb:10-12'],
                ...extra,
            });
        const fileA = { filename: 'app/a.rb', patch: '@@ a @@' };
        const fileB = { filename: 'app/b.rb', patch: '@@ b @@' };

        // The model's verdict for each file it is asked about.
        const answerByFile = (byFile: Record<string, ImplementationStatus>) =>
            aiAnalysisService.checkSuggestionImplementation.mockImplementation(
                async ({ file, suggestions }) => ({
                    verdicts: suggestions.map((s) => ({
                        id: s.id,
                        status: byFile[file.filename],
                    })),
                    unmeasured: [],
                }),
            );
        const statusWritten = () =>
            writesFor('s-1')
                .map(([, data]) => data.implementationStatus)
                .filter(Boolean);

        it.each(['alsoFoundIn', 'kodyRuleOtherLocations'])(
            'is partially implemented when only its own file was fixed (%s)',
            async (field) => {
                answerAll(ImplementationStatus.IMPLEMENTED);

                const result = await check(
                    [
                        grouped({
                            alsoFoundIn: undefined,
                            [field]: ['app/b.rb:10-12'],
                        }),
                    ],
                    [fileA],
                );

                expect(statusWritten()).toEqual([
                    ImplementationStatus.PARTIALLY_IMPLEMENTED,
                ]);
                expect(result.persisted).toEqual([
                    {
                        id: 's-1',
                        implementationStatus:
                            ImplementationStatus.PARTIALLY_IMPLEMENTED,
                    },
                ]);
            },
        );

        it('writes every verdict to the PR document it was given, grouped or not', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);

            await service.checkImplementedSuggestions({
                organizationAndTeamData: org,
                prNumber: 42,
                changedFiles: [fileA, fileB] as any,
                savedSuggestions: [grouped(), sent('s-2', 'app/a.rb')] as any,
                pullRequestId: 'pr-doc-1',
            });

            // The batch is refused (code 28) and every suggestion falls back
            // to its own write: both kinds of write are pinned to the PR.
            const calls = pullRequestService.updateSuggestion.mock.calls;
            expect(calls.map(([id]) => id)).toEqual(
                expect.arrayContaining(['s-1', 's-2']),
            );
            for (const [, , , options] of calls) {
                expect(options.pullRequestId).toBe('pr-doc-1');
            }
            const batches =
                pullRequestService.updateSuggestionsOfPullRequest.mock.calls;
            expect(batches.length).toBeGreaterThan(0);
            for (const [, , options] of batches) {
                expect(options.pullRequestId).toBe('pr-doc-1');
            }
        });

        it('pins both updates to the PR document it was given', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);
            pullRequestService.updateSuggestionsOfPullRequest.mockResolvedValue(
                { files: [] },
            );

            await service.checkImplementedSuggestions({
                organizationAndTeamData: org,
                prNumber: 42,
                changedFiles: [fileA, fileB] as any,
                savedSuggestions: [grouped(), sent('s-2', 'app/a.rb')] as any,
                pullRequestId: 'pr-doc-1',
            });

            expect(pullRequestService.updateSuggestion).not.toHaveBeenCalled();
            // One update adds the grouped locations, one writes the records.
            const batches =
                pullRequestService.updateSuggestionsOfPullRequest.mock.calls;
            expect(batches).toHaveLength(2);
            for (const [, , options] of batches) {
                expect(options.pullRequestId).toBe('pr-doc-1');
            }
        });

        it('reads the other locations from the comment when the suggestion carries no list', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);

            await check([grouped({ alsoFoundIn: undefined })], [fileA]);

            expect(statusWritten()).toEqual([
                ImplementationStatus.PARTIALLY_IMPLEMENTED,
            ]);
        });

        it('is partially implemented when the other file changed and still has the problem', async () => {
            answerByFile({
                'app/a.rb': ImplementationStatus.IMPLEMENTED,
                'app/b.rb': ImplementationStatus.NOT_IMPLEMENTED,
            });

            await check([grouped()], [fileA, fileB]);

            expect(statusWritten()).toEqual([
                ImplementationStatus.PARTIALLY_IMPLEMENTED,
            ]);
        });

        it('is implemented once every location is fixed', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);

            await check([grouped()], [fileA, fileB]);

            expect(statusWritten()).toEqual([ImplementationStatus.IMPLEMENTED]);
        });

        it('stays not implemented when no location was fixed', async () => {
            answerAll(ImplementationStatus.NOT_IMPLEMENTED);

            const result = await check([grouped()], [fileA, fileB]);

            expect(statusWritten()).toEqual([]);
            expect(result.persisted).toEqual([]);
            expect(result.decided).toBe(1);
        });

        it('checks a group whose only changed file is one of the other locations', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);

            const result = await check([grouped()], [fileB]);

            expect(result.skipped).toBeUndefined();
            expect(statusWritten()).toEqual([
                ImplementationStatus.PARTIALLY_IMPLEMENTED,
            ]);
        });

        it('is implemented when a later push fixes the location that was left', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);

            // First push: only the kept location.
            await check([grouped()], [fileA]);
            const stored = {
                implementationStatus: statusWritten()[0],
                implementationCheck: {
                    implementedLocations: writesFor('s-1').flatMap(
                        ([, , , options]) =>
                            options?.addToSet?.[
                                'implementationCheck.implementedLocations'
                            ] ?? [],
                    ),
                },
            };
            pullRequestService.updateSuggestion.mockClear();

            // Second push: only the other one. The first is not in this diff.
            await check([grouped(stored)], [fileB]);

            expect(statusWritten()).toEqual([ImplementationStatus.IMPLEMENTED]);
        });

        // Stored by a merge that listed a duplicate with no file of its own.
        it.each(['undefined:?-?', ':?-?', 'null:1-2'])(
            'ignores a listed location that names no file (%s)',
            async (location) => {
                answerAll(ImplementationStatus.IMPLEMENTED);

                // No list in the text either: the point is that an unparsable
                // entry does not turn the comment into a group of two.
                await check(
                    [
                        grouped({
                            alsoFoundIn: [location],
                            suggestionContent: 'Escape the query.',
                        }),
                    ],
                    [fileA],
                );

                expect(statusWritten()).toEqual([
                    ImplementationStatus.IMPLEMENTED,
                ]);
            },
        );

        it('does not check a comment with no file of its own, whatever it lists', async () => {
            const result = await check(
                [grouped({ relevantFile: undefined })],
                [fileA, fileB],
            );

            expect(result.skipped).toBe('NO_RELEVANT_CHANGES');
            expect(
                aiAnalysisService.checkSuggestionImplementation,
            ).not.toHaveBeenCalled();
        });

        it.each([
            { name: 'no line', start: undefined, end: undefined },
            { name: 'line 0', start: 0, end: 0 },
        ])(
            'does not measure a line-less Kody Rule against a file diff ($name, #2420)',
            async ({ start, end }) => {
                const result = await check(
                    [
                        grouped({
                            label: 'kody_rules',
                            relevantLinesStart: start,
                            relevantLinesEnd: end,
                        }),
                    ],
                    [fileA, fileB],
                );

                expect(result.skipped).toBe('NO_RELEVANT_CHANGES');
                expect(
                    aiAnalysisService.checkSuggestionImplementation,
                ).not.toHaveBeenCalled();
            },
        );

        // A push that deletes a file deletes the problem in it: the file is
        // not in the changed files the check reads, which leave removed ones out.
        it('counts a location whose file the push deleted as fixed', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);

            await check([grouped()], [fileA], undefined, ['app/b.rb']);

            expect(statusWritten()).toEqual([ImplementationStatus.IMPLEMENTED]);
            expect(
                aiAnalysisService.checkSuggestionImplementation.mock.calls.map(
                    ([params]) => params.file.filename,
                ),
            ).toEqual(['app/a.rb']);
        });

        it('is partially implemented when the push only deleted the file of another location', async () => {
            const result = await check([grouped()], [], undefined, [
                'app/b.rb',
            ]);

            expect(result.skipped).toBeUndefined();
            expect(statusWritten()).toEqual([
                ImplementationStatus.PARTIALLY_IMPLEMENTED,
            ]);
            expect(
                aiAnalysisService.checkSuggestionImplementation,
            ).not.toHaveBeenCalled();
        });

        it('leaves a single-location suggestion whose file was deleted unchecked, as before', async () => {
            const result = await check(
                [sent('s-solo', 'app/b.rb')],
                [],
                undefined,
                ['app/b.rb'],
            );

            expect(result.skipped).toBe('NO_RELEVANT_CHANGES');
        });

        // Implementation jobs of one PR can run at once: a check started on
        // an older push may finish after one started on a newer push.
        it('writes the group record one by one only while the locations it was decided from are stored, and counts no raise it skipped', async () => {
            // The add reads back two stored locations; every guarded write
            // after it finds more stored and writes nothing.
            pullRequestService.updateSuggestion.mockImplementation(
                async (id, _data, _org, options) =>
                    options?.addToSet
                        ? {
                              files: [
                                  {
                                      suggestions: [
                                          {
                                              id,
                                              implementationCheck: {
                                                  implementedLocations: [
                                                      'app/a.rb:1-2',
                                                      'app/b.rb:10-12',
                                                  ],
                                              },
                                          },
                                      ],
                                  },
                              ],
                          }
                        : null,
            );
            answerAll(ImplementationStatus.IMPLEMENTED);

            const result = await check([grouped()], [fileA, fileB]);

            const guarded = pullRequestService.updateSuggestion.mock.calls
                .filter(([, , , options]) => !options?.addToSet)
                .map(([, , , options]) => options);
            expect(guarded).toHaveLength(2);
            for (const options of guarded) {
                expect(options.implementedLocationsSize).toBe(2);
            }
            expect(result.persisted).toEqual([]);
        });

        it('keeps the locations another check found fixed while it ran', async () => {
            // The stored suggestion, as two overlapping checks share it.
            const stored: { implementedLocations: string[] } = {
                implementedLocations: [],
            };
            pullRequestService.updateSuggestion.mockImplementation(
                async (id, data, _org, options) => {
                    const added =
                        options?.addToSet?.[
                            'implementationCheck.implementedLocations'
                        ] ?? [];
                    stored.implementedLocations = [
                        ...new Set([...stored.implementedLocations, ...added]),
                    ];
                    if (data?.implementationCheck) {
                        stored.implementedLocations =
                            data.implementationCheck.implementedLocations ?? [];
                    }
                    return {
                        files: [
                            {
                                suggestions: [
                                    {
                                        id,
                                        implementationCheck: {
                                            implementedLocations: [
                                                ...stored.implementedLocations,
                                            ],
                                        },
                                    },
                                ],
                            },
                        ],
                    };
                },
            );
            const snapshot = grouped(); // what both checks loaded: nothing fixed

            // The newer push fixed A; its check finishes first.
            answerByFile({ 'app/a.rb': ImplementationStatus.IMPLEMENTED });
            await check([snapshot], [fileA]);
            // The older one saw neither fixed, and finishes after it.
            answerAll(ImplementationStatus.NOT_IMPLEMENTED);
            await check([snapshot], [fileA, fileB]);

            expect(stored.implementedLocations).toEqual(['app/a.rb:1-2']);

            // After the next review, a push fixes only B.
            pullRequestService.updateSuggestion.mockClear();
            answerAll(ImplementationStatus.IMPLEMENTED);
            await check(
                [
                    grouped({
                        implementationStatus:
                            ImplementationStatus.PARTIALLY_IMPLEMENTED,
                    }),
                ],
                [fileB],
            );

            expect(statusWritten()).toEqual([ImplementationStatus.IMPLEMENTED]);
        });

        it('reads back only the ids and stored locations of the PR suggestions', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);

            await check([grouped()], [fileA]);

            const readBack = writesFor('s-1').find(
                ([, , , options]) => options?.addToSet,
            );
            expect(readBack?.[3]).toEqual({
                addToSet: {
                    'implementationCheck.implementedLocations': [
                        'app/a.rb:1-2',
                    ],
                },
                projection: [
                    'files.suggestions.id',
                    'files.suggestions.implementationCheck.implementedLocations',
                ],
            });
        });

        // Every location is stored as fixed, but the status write after it
        // did not land (the write failed, the worker stopped). The next push
        // touches none of them: the status still follows what is stored.
        it('is implemented once every location is stored as fixed, with none in this diff', async () => {
            const result = await check(
                [
                    grouped({
                        implementationStatus:
                            ImplementationStatus.PARTIALLY_IMPLEMENTED,
                        implementationCheck: {
                            implementedLocations: [
                                'app/a.rb:1-2',
                                'app/b.rb:10-12',
                            ],
                        },
                    }),
                ],
                [{ filename: 'app/other.rb', patch: '@@ other @@' }],
            );

            expect(result.skipped).toBeUndefined();
            expect(statusWritten()).toEqual([ImplementationStatus.IMPLEMENTED]);
            expect(
                aiAnalysisService.checkSuggestionImplementation,
            ).not.toHaveBeenCalled();
        });

        it('leaves alone a group with a location still open and none in this diff', async () => {
            const result = await check(
                [
                    grouped({
                        implementationStatus:
                            ImplementationStatus.PARTIALLY_IMPLEMENTED,
                        implementationCheck: {
                            implementedLocations: ['app/a.rb:1-2'],
                        },
                    }),
                ],
                [{ filename: 'app/other.rb', patch: '@@ other @@' }],
            );

            expect(result.skipped).toBe('NO_RELEVANT_CHANGES');
            expect(pullRequestService.updateSuggestion).not.toHaveBeenCalled();
        });

        // The agent may write a path the way the diff does not.
        it.each(['/app/b.rb:10-12', './app/b.rb:10-12', 'app\\b.rb:10-12'])(
            'reads a listed location written as %s on the file the diff names',
            async (location) => {
                answerAll(ImplementationStatus.IMPLEMENTED);

                await check(
                    [grouped({ alsoFoundIn: [location] })],
                    [fileA, fileB],
                );

                expect(statusWritten()).toEqual([
                    ImplementationStatus.IMPLEMENTED,
                ]);
            },
        );

        // One group whose record the store cannot extend (stored as null or
        // a non-object: MongoDB answers PathNotViable) must not cost the rest
        // of the check.
        const failGroupWrite = (error: Error) =>
            pullRequestService.updateSuggestion.mockImplementation(
                async (id, _data, _org, options) => {
                    if (id === 's-1' && options?.addToSet) throw error;
                    return {};
                },
            );

        it('still writes the other suggestions when a group record cannot be extended', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);
            failGroupWrite(
                Object.assign(
                    new Error(
                        "Cannot create field 'implementedLocations' in element {implementationCheck: null}",
                    ),
                    { name: 'MongoServerError', code: 28 },
                ),
            );

            const result = await check(
                [grouped(), sent('s-solo', 'app/a.rb')],
                [fileA, fileB],
            );

            expect(result.persisted).toEqual([
                {
                    id: 's-solo',
                    implementationStatus: ImplementationStatus.IMPLEMENTED,
                },
            ]);
        });

        // Anything else may pass on a retry: it fails the check, as on main.
        it('fails the check on any other store error', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);
            const transient = Object.assign(new Error('connection reset'), {
                name: 'MongoNetworkError',
            });
            failGroupWrite(transient);

            await expect(
                check([grouped(), sent('s-solo', 'app/a.rb')], [fileA, fileB]),
            ).rejects.toBe(transient);
        });

        it('asks about each location on its own file, without the code of another one', async () => {
            answerAll(ImplementationStatus.NOT_IMPLEMENTED);

            await check([grouped()], [fileA, fileB]);

            const asked = Object.fromEntries(
                aiAnalysisService.checkSuggestionImplementation.mock.calls.map(
                    ([params]) => [params.file.filename, params.suggestions],
                ),
            );
            expect(asked['app/a.rb']).toEqual([
                {
                    id: 's-1',
                    relevantLinesStart: 1,
                    relevantLinesEnd: 2,
                    problem: 'Escape the query.',
                    existingCode: 'where(raw)',
                    improvedCode: 'where(sanitize(raw))',
                },
            ]);
            expect(asked['app/b.rb']).toEqual([
                {
                    id: expect.stringMatching(/^s-1.+/),
                    relevantLinesStart: 10,
                    relevantLinesEnd: 12,
                    problem: 'Escape the query.',
                },
            ]);
        });

        it('cannot decide while a location it had to read is unmeasured and none is fixed', async () => {
            aiAnalysisService.checkSuggestionImplementation.mockImplementation(
                async ({ file, suggestions }) =>
                    file.filename === 'app/b.rb'
                        ? {
                              verdicts: [],
                              unmeasured: suggestions.map((s) => ({
                                  id: s.id,
                                  reason: 'invalid_output',
                              })),
                          }
                        : {
                              verdicts: suggestions.map((s) => ({
                                  id: s.id,
                                  status: ImplementationStatus.NOT_IMPLEMENTED,
                              })),
                              unmeasured: [],
                          },
            );

            const result = await check([grouped()], [fileA, fileB]);

            expect(result.unmeasured).toEqual([
                { id: 's-1', reason: 'invalid_output' },
            ]);
            expect(statusWritten()).toEqual([]);
        });
    });

    // A large PR document rewritten once per suggestion, by parallel writes
    // that conflicted on it, is what this replaces.
    describe('the check of one PR in a single update', () => {
        const batchCalls = () =>
            pullRequestService.updateSuggestionsOfPullRequest.mock.calls;
        // The document after the write: every suggestion at the status and
        // time the batch asked to raise it to.
        const storeAsWritten = () =>
            pullRequestService.updateSuggestionsOfPullRequest.mockImplementation(
                async (writes: any[]) => ({
                    files: [
                        {
                            suggestions: writes.map((w) => ({
                                id: w.id,
                                ...(w.raise
                                    ? {
                                          implementationStatus: w.raise.status,
                                          updatedAt: w.raise.updatedAt,
                                      }
                                    : {}),
                            })),
                        },
                    ],
                }),
            );

        beforeEach(() => storeAsWritten());

        it('finishes when nothing is raised and the update returns only the document id', async () => {
            // Nothing to raise: the update asks for no field back, so the
            // repository returns the entity of a document with only its id.
            answerAll(ImplementationStatus.NOT_IMPLEMENTED);
            pullRequestService.updateSuggestionsOfPullRequest.mockResolvedValue(
                PullRequestsEntity.create({ uuid: 'pr-doc-1' } as any),
            );

            const result = await check(
                [sent('s-1', 'app/a.rb')],
                [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }],
            );

            expect(batchCalls()).toHaveLength(1);
            expect(batchCalls()[0]).toEqual([
                [
                    {
                        id: 's-1',
                        set: {
                            implementationCheck: decidedRecord(
                                ImplementationStatus.NOT_IMPLEMENTED,
                            ),
                        },
                    },
                ],
                org,
                { pullRequestId: undefined, projection: [] },
            ]);
            expect(result.persisted).toEqual([]);
        });

        it('writes K suggestions with one update and no per-suggestion write', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);
            const K = 40;
            const saved = Array.from({ length: K }, (_, i) =>
                sent(`s-${i}`, 'app/a.rb'),
            );

            const result = await check(saved, [
                { filename: 'app/a.rb', patch: '@@ -1 +1 @@' },
            ]);

            expect(pullRequestService.updateSuggestion).not.toHaveBeenCalled();
            expect(batchCalls()).toHaveLength(1);
            const [writes, organization] = batchCalls()[0];
            expect(organization).toBe(org);
            expect(writes).toHaveLength(K);
            expect(writes[0]).toEqual({
                id: 's-0',
                set: {
                    implementationCheck: decidedRecord(
                        ImplementationStatus.IMPLEMENTED,
                    ),
                },
                raise: {
                    status: ImplementationStatus.IMPLEMENTED,
                    notIn: [ImplementationStatus.IMPLEMENTED],
                    updatedAt: expect.any(String),
                },
            });
            expect(result.persisted).toHaveLength(K);
        });

        it('counts a raise only when the stored status took it', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);
            // A concurrent check already stored the status: the guard held.
            pullRequestService.updateSuggestionsOfPullRequest.mockResolvedValue(
                {
                    files: [
                        {
                            suggestions: [
                                {
                                    id: 's-1',
                                    implementationStatus:
                                        ImplementationStatus.IMPLEMENTED,
                                    updatedAt: '2000-01-01T00:00:00.000Z',
                                },
                            ],
                        },
                    ],
                },
            );

            const result = await check(
                [sent('s-1', 'app/a.rb')],
                [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }],
            );

            expect(result.persisted).toEqual([]);
        });

        it('writes unmeasured and unchanged suggestions without a raise, and asks no document back', async () => {
            aiAnalysisService.checkSuggestionImplementation.mockResolvedValue({
                verdicts: [
                    {
                        id: 'kept',
                        status: ImplementationStatus.NOT_IMPLEMENTED,
                    },
                ],
                unmeasured: [{ id: 'lost', reason: 'llm_error' }],
            });

            await check(
                [sent('kept', 'app/a.rb'), sent('lost', 'app/a.rb')],
                [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }],
            );

            expect(batchCalls()).toHaveLength(1);
            const [writes, , options] = batchCalls()[0];
            expect(writes).toEqual([
                {
                    id: 'kept',
                    set: {
                        implementationCheck: decidedRecord(
                            ImplementationStatus.NOT_IMPLEMENTED,
                        ),
                    },
                },
                { id: 'lost', set: unmeasuredFields('llm_error') },
            ]);
            expect(options.projection).toEqual([]);
        });

        it('adds the locations of every group in one write before the records', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);
            const group = (id: string) =>
                sent(id, 'app/a.rb', {
                    relevantLinesStart: 1,
                    relevantLinesEnd: 2,
                    suggestionContent:
                        'Escape the query.\n\n**Also found in:**\n- `app/b.rb:10-12`',
                    existingCode: 'where(raw)',
                    improvedCode: 'where(sanitize(raw))',
                    alsoFoundIn: ['app/b.rb:10-12'],
                });

            await check(
                [group('g-1'), group('g-2')],
                [
                    { filename: 'app/a.rb', patch: '@@ a @@' },
                    { filename: 'app/b.rb', patch: '@@ b @@' },
                ],
            );

            expect(pullRequestService.updateSuggestion).not.toHaveBeenCalled();
            expect(batchCalls()).toHaveLength(2);
            const [locations] = batchCalls()[0];
            const fixed = ['app/a.rb:1-2', 'app/b.rb:10-12'];
            expect(locations).toEqual([
                {
                    id: 'g-1',
                    addToSet: {
                        'implementationCheck.implementedLocations': fixed,
                    },
                },
                {
                    id: 'g-2',
                    addToSet: {
                        'implementationCheck.implementedLocations': fixed,
                    },
                },
            ]);
            const [records] = batchCalls()[1];
            const record = (id: string) => ({
                id,
                // Nothing came back stored: the record is written only while
                // no location is stored, the state it was decided from.
                locationsSize: 0,
                set: {
                    'implementationCheck.checkedAt': expect.any(String),
                    'implementationCheck.version': IMPLEMENTATION_CHECK_VERSION,
                    'implementationCheck.outcome': 'decided',
                    'implementationCheck.verdict':
                        ImplementationStatus.IMPLEMENTED,
                },
                unset: ['implementationCheck.reason'],
                raise: {
                    status: ImplementationStatus.IMPLEMENTED,
                    notIn: [ImplementationStatus.IMPLEMENTED],
                    updatedAt: expect.any(String),
                },
            });
            expect(records).toEqual([record('g-1'), record('g-2')]);
        });

        it('writes each group record only while the locations it was decided from are still what is stored', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);
            const group = sent('g-1', 'app/a.rb', {
                relevantLinesStart: 1,
                relevantLinesEnd: 2,
                suggestionContent:
                    'Escape the query.\n\n**Also found in:**\n- `app/b.rb:10-12`\n- `app/c.rb:3-4`',
                existingCode: 'where(raw)',
                improvedCode: 'where(sanitize(raw))',
                alsoFoundIn: ['app/b.rb:10-12', 'app/c.rb:3-4'],
            });
            // The first write reads back three stored locations: the two this
            // check fixed and one another check stored before it.
            pullRequestService.updateSuggestionsOfPullRequest.mockImplementationOnce(
                async () => ({
                    files: [
                        {
                            suggestions: [
                                {
                                    id: 'g-1',
                                    implementationCheck: {
                                        implementedLocations: [
                                            'app/a.rb:1-2',
                                            'app/b.rb:10-12',
                                            'app/c.rb:3-4',
                                        ],
                                    },
                                },
                            ],
                        },
                    ],
                }),
            );

            await check(
                [group],
                [
                    { filename: 'app/a.rb', patch: '@@ a @@' },
                    { filename: 'app/b.rb', patch: '@@ b @@' },
                ],
            );

            const [records] = batchCalls()[1];
            const checkedAt = records[0]?.set['implementationCheck.checkedAt'];
            expect(records).toEqual([
                {
                    id: 'g-1',
                    locationsSize: 3,
                    set: {
                        'implementationCheck.checkedAt': expect.any(String),
                        'implementationCheck.version':
                            IMPLEMENTATION_CHECK_VERSION,
                        'implementationCheck.outcome': 'decided',
                        'implementationCheck.verdict':
                            ImplementationStatus.IMPLEMENTED,
                    },
                    unset: ['implementationCheck.reason'],
                    raise: {
                        status: ImplementationStatus.IMPLEMENTED,
                        notIn: [ImplementationStatus.IMPLEMENTED],
                        updatedAt: checkedAt,
                    },
                },
            ]);
        });

        it('falls back to one write per suggestion when the single update cannot apply', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);
            pullRequestService.updateSuggestionsOfPullRequest.mockRejectedValue(
                Object.assign(new Error('path not viable'), { code: 28 }),
            );

            const result = await check(
                [sent('s-1', 'app/a.rb'), sent('s-2', 'app/a.rb')],
                [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }],
            );

            expect(writesFor('s-1')).toHaveLength(1);
            expect(writesFor('s-2')).toHaveLength(1);
            expect(result.persisted).toHaveLength(2);
        });

        it('fails the check on any other error of the single update', async () => {
            answerAll(ImplementationStatus.IMPLEMENTED);
            pullRequestService.updateSuggestionsOfPullRequest.mockRejectedValue(
                Object.assign(new Error('down'), { code: 91 }),
            );

            await expect(
                check(
                    [sent('s-1', 'app/a.rb')],
                    [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }],
                ),
            ).rejects.toThrow('down');
            expect(pullRequestService.updateSuggestion).not.toHaveBeenCalled();
        });
    });
});
