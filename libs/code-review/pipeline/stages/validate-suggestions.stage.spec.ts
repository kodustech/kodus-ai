import { Test, TestingModule } from '@nestjs/testing';

import { ValidateSuggestionsStage } from './validate-suggestions.stage';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { SandboxSyntaxValidator } from '@libs/code-review/infrastructure/adapters/services/sandboxSyntaxValidator.service';
import { SuggestionLLMValidator } from '@libs/code-review/infrastructure/adapters/services/suggestionLLMValidator.service';
import { PlatformType } from '@libs/core/domain/enums';

/**
 * Input-contract spec for ValidateSuggestionsStage — the post-LLM stage that
 * validates committable suggestions (syntax + an LLM validator). Guards the
 * gate (feature flag, GitHub-only, needs suggestions AND changed files), that
 * the validation input cap is taken from the RESOLVED BYOK slot, the
 * write-back, and that a validation failure propagates (this stage throws).
 */
describe('ValidateSuggestionsStage — input contract', () => {
    let stage: ValidateSuggestionsStage;

    const ORG = { organizationId: 'org-1', teamId: 'team-1' };

    const buildContext = (
        overrides: Partial<CodeReviewPipelineContext> = {},
    ): CodeReviewPipelineContext =>
        ({
            organizationAndTeamData: ORG,
            pullRequest: { number: 42 },
            platformType: PlatformType.GITHUB,
            validSuggestions: [{ id: 's1' }],
            changedFiles: [{ filename: 'a.ts' }],
            codeReviewConfig: {
                enableCommittableSuggestions: true,
                resolvedModelSlot: { maxInputTokens: 12345 },
            },
            ...overrides,
        }) as unknown as CodeReviewPipelineContext;

    beforeEach(async () => {
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                ValidateSuggestionsStage,
                { provide: SandboxSyntaxValidator, useValue: {} },
                { provide: SuggestionLLMValidator, useValue: {} },
            ],
        }).compile();

        stage = module.get(ValidateSuggestionsStage);
    });

    it.each([
        ['committable suggestions are disabled', { codeReviewConfig: { enableCommittableSuggestions: false } }],
        ['the platform is not GitHub', { platformType: PlatformType.GITLAB }],
        ['there are no suggestions', { validSuggestions: [] }],
        ['there are no changed files', { changedFiles: [] }],
    ])('skips validation (returns the context) when %s', async (_l, patch) => {
        const spy = jest.spyOn(stage as any, 'performFullValidation');
        const context = buildContext(patch as any);

        const result = await stage.execute(context);

        expect(spy).not.toHaveBeenCalled();
        expect(result).toBe(context);
    });

    it('caps the validation input using the RESOLVED BYOK slot maxInputTokens', async () => {
        jest.spyOn(stage as any, 'filterSuggestions').mockResolvedValue([{ id: 's1' }]);
        const prepare = jest
            .spyOn(stage as any, 'prepareValidationCandidates')
            .mockResolvedValue([{ id: 's1' }]);
        jest.spyOn(stage as any, 'isCommittableRangeValid').mockReturnValue(true);
        jest.spyOn(stage as any, 'performFullValidation').mockResolvedValue(['s1']);
        jest
            .spyOn(stage as any, 'mapValidationResults')
            .mockReturnValue([{ id: 's1', validated: true }]);

        const result = await stage.execute(buildContext());

        // the third arg is the model input cap — must come from the resolved slot
        expect(prepare).toHaveBeenCalledWith(
            [{ id: 's1' }],
            [{ filename: 'a.ts' }],
            12345,
        );
        expect((result as any).validSuggestions).toEqual([
            { id: 's1', validated: true },
        ]);
    });

    it('validates against the ignored files a custom agent reviewed when every changed file is ignored (#2172)', async () => {
        jest.spyOn(stage as any, 'filterSuggestions').mockResolvedValue([{ id: 's1' }]);
        const prepare = jest
            .spyOn(stage as any, 'prepareValidationCandidates')
            .mockResolvedValue([]);
        const manifest = { filename: 'package.json', status: 'modified' };

        await stage.execute(
            buildContext({
                changedFiles: [],
                ignoredFileChanges: [
                    manifest,
                    { filename: 'pnpm-lock.yaml', status: 'modified' },
                ],
                codeReviewConfig: {
                    enableCommittableSuggestions: true,
                    resolvedModelSlot: { maxInputTokens: 12345 },
                    customAgents: [
                        {
                            id: 'agent-1',
                            name: 'Manifest',
                            enabled: true,
                            scope: { include: ['package.json'] },
                        },
                    ],
                },
            } as any),
        );

        expect(prepare).toHaveBeenCalledWith([{ id: 's1' }], [manifest], 12345);
    });

    it('returns the context untouched when everything is filtered out', async () => {
        jest.spyOn(stage as any, 'filterSuggestions').mockResolvedValue([]);
        const full = jest.spyOn(stage as any, 'performFullValidation');

        const context = buildContext();
        const result = await stage.execute(context);

        expect(full).not.toHaveBeenCalled();
        expect(result).toBe(context);
    });

    it('propagates a validation failure (the stage throws, not silently skips)', async () => {
        jest
            .spyOn(stage as any, 'filterSuggestions')
            .mockRejectedValue(new Error('validator down'));

        await expect(stage.execute(buildContext())).rejects.toThrow();
    });

    describe('committable eligibility', () => {
        const PATCH = '@@ -10,3 +10,4 @@\n a\n+b\n c\n d';
        const candidate = (id: string, start: number, end: number) => ({
            id,
            filePath: 'a.ts',
            encodedData: '',
            diff: '',
            suggestion: 'x',
            newLineStart: start,
            newLineEnd: end,
        });
        const run = async (
            filtered: any[],
            candidates: any[],
            suggestions: any[],
        ) => {
            jest.spyOn(stage as any, 'filterSuggestions').mockResolvedValue(filtered);
            const prepare = jest
                .spyOn(stage as any, 'prepareValidationCandidates')
                .mockResolvedValue(candidates);
            const full = jest
                .spyOn(stage as any, 'performFullValidation')
                .mockImplementation(async (c: any) => new Set(c.map((x: any) => x.id)));
            const result = await stage.execute(
                buildContext({
                    validSuggestions: suggestions,
                    changedFiles: [{ filename: 'a.ts', patch: PATCH }],
                } as any),
            );
            return { prepare, full, result: result as any };
        };

        it('does not validate or re-mark committable an entry filterSuggestions marked non-committable', async () => {
            const simple = { id: 's1', relevantLinesStart: 11, relevantLinesEnd: 11 };
            const rejected = {
                id: 's2',
                relevantLinesStart: 11,
                relevantLinesEnd: 11,
                isCommittable: false,
            };
            const { prepare, result } = await run(
                [simple, rejected],
                [candidate('s1', 11, 11)],
                [simple, rejected],
            );

            expect(prepare.mock.calls[0][0]).toEqual([simple]);
            const out = result.validSuggestions;
            expect(out.find((s: any) => s.id === 's1').isCommittable).toBe(true);
            expect(out.find((s: any) => s.id === 's2').isCommittable).toBe(false);
        });

        it.each([
            ['outside every diff hunk', 40, 41],
            ['not overlapping the finding lines', 12, 12],
        ])('leaves it a plain comment when the range is %s', async (_l, start, end) => {
            const s1 = { id: 's1', relevantLinesStart: 11, relevantLinesEnd: 11 };
            const { full, result } = await run([s1], [candidate('s1', start, end)], [s1]);

            expect(full).not.toHaveBeenCalled();
            expect(result.validSuggestions?.[0]?.isCommittable).toBeUndefined();
        });

        it('keeps it committable when the range is in a hunk and overlaps the finding', async () => {
            const s1 = { id: 's1', relevantLinesStart: 10, relevantLinesEnd: 12 };
            const { result } = await run([s1], [candidate('s1', 11, 12)], [s1]);

            expect(result.validSuggestions[0].isCommittable).toBe(true);
        });
    });
});
