import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { LanguageValue } from '@libs/core/domain/enums/language-parameter.enum';
import { buildConfigFileKeysIgnoredWarning } from '@libs/code-review/infrastructure/agents/engine/review-warnings';
import {
    BehaviourForExistingDescription,
    SummaryConfig,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';

// generateSummaryPR runs through the v5 path (byok-to-vercel + tracedGenerateText);
// capturedPrompts collects the prompts the LLM receives (Bug E) and NEW_SUMMARY_TEXT
// is the deterministic summary returned (Bug A). The legacy BYOKPromptRunner
// (LangChain wrapper) was deleted in plan 03-13, so its module-level mock is gone.
const capturedPrompts: Array<{ prompt: string; role: string }> = [];
const NEW_SUMMARY_TEXT = 'NEW_SUMMARY_CONTENT';

// generateSummaryPR now runs through the v5 path (byok-to-vercel +
// tracedGenerateText) instead of the BYOKPromptRunner builder, so
// Claude-on-Vertex works. Mock that path: capture the system/user prompts
// (Bug E) and return a deterministic summary (Bug A).
jest.mock('@libs/llm/byok-to-vercel', () => ({
    mayUseJsonSchema: jest.fn(() => true),
    markJsonSchemaUnsupported: jest.fn(),
    isJsonSchemaUnsupportedError: jest.fn(() => false),
    // generateSummaryPR (v5 path) now builds via buildModelFromSlot(slot).
    buildModelFromSlot: jest.fn(() => ({ __mockModel: true })),
    // Shared LLM paths read getModelName for their spans.
    getModelName: jest.fn(() => 'test-model'),
    // The shared review executor consults the slot's limiter on its error path.
    getLimiterForSlot: jest.fn(() => null),
}));
// `tracedGenerateText` moved to @libs/llm/llm-call (the legacy
// agents/engine/agent-loop module was removed). requireActual keeps the rest of
// the module (AGENT_TIMEOUT_MS, etc.) and overrides only the LLM call.
jest.mock('@libs/llm/llm-call', () => ({
    ...jest.requireActual('@libs/llm/llm-call'),
    tracedGenerateText: jest.fn(
        async ({ system, prompt }: { system?: string; prompt?: string }) => {
            if (system) {
                capturedPrompts.push({ prompt: system, role: 'system' });
            }
            if (prompt) {
                capturedPrompts.push({ prompt, role: 'user' });
            }
            return {
                text: NEW_SUMMARY_TEXT,
                output: { description: NEW_SUMMARY_TEXT },
            };
        },
    ),
    // The summary now runs through runTextReviewCall, which arms a real 10-min
    // timeoutSignal — stub it so the suite doesn't leak long-lived timers.
    timeoutSignal: jest.fn(() => undefined),
}));
jest.mock('@libs/core/log/langfuse', () => ({
    buildLangfuseTelemetry: () => ({ isEnabled: false, functionId: 'test' }),
    toAiSdkTelemetryArgs: (cfg: any) => ({ telemetry: cfg }),
}));

import { JSONParseError, NoObjectGeneratedError } from 'ai';
import {
    classifyLLMError,
    getClassification,
} from '@libs/llm/error-classifier';
import { buildReviewErrorMessage } from '@libs/llm/review-error-diagnostics';
import { tracedGenerateText } from '@libs/llm/llm-call';
import { estimateTextTokens } from '@libs/llm/token-estimate';

import { CommentManagerService } from './commentManager.service';
import { LLMResponseProcessor } from '@libs/ai-engine/infrastructure/adapters/services/llmResponseProcessor.transform';

// Lets one test load the dictionaries without the primaryAgentDidNotRun key.
let mockStripPrimaryAgentSentence = false;
jest.mock('@libs/common/utils/transforms/file', () => {
    const actual = jest.requireActual('@libs/common/utils/transforms/file');
    return {
        ...actual,
        loadJsonFile: (path: string) => {
            const data = actual.loadJsonFile(path);
            const summary = data?.pullRequestFinishSummaryMarkdown;
            if (!mockStripPrimaryAgentSentence || !summary) return data;
            const { primaryAgentDidNotRun: _omit, ...rest } = summary;
            return { ...data, pullRequestFinishSummaryMarkdown: rest };
        },
    };
});

describe('CommentManagerService.generateSummaryPR', () => {
    let service: CommentManagerService;
    let codeManagementService: Record<string, never>;
    let observabilityService: {
        runLLMInSpan: jest.Mock;
        runAiSdkLLMInSpan: jest.Mock;
    };
    let parametersService: any;
    let messageProcessor: any;
    let permissionValidationService: any;

    const stubRepository = { name: 'sample', id: 'repo-id' };
    const stubOrg = { organizationId: 'org-1', teamId: 'team-1' };
    const stubPR = {
        number: 7,
        title: 'feat: example',
        head: { ref: 'feat/x', repo: { fullName: 'kodus/sample' } },
        base: { ref: 'main' },
    };
    const summaryConfig: SummaryConfig = {
        generatePRSummary: true,
        behaviourForExistingDescription:
            BehaviourForExistingDescription.CONCATENATE,
    } as any;

    beforeEach(() => {
        capturedPrompts.length = 0;

        // Restore the happy-path LLM stub — the failure tests below swap it
        // for a rejection and must not leak into the prompt-shape tests.
        (tracedGenerateText as jest.Mock).mockImplementation(
            async ({
                system,
                prompt,
            }: {
                system?: string;
                prompt?: string;
            }) => {
                if (system) {
                    capturedPrompts.push({ prompt: system, role: 'system' });
                }
                if (prompt) {
                    capturedPrompts.push({ prompt, role: 'user' });
                }
                return {
                    text: NEW_SUMMARY_TEXT,
                    output: { description: NEW_SUMMARY_TEXT },
                };
            },
        );

        codeManagementService = {};

        observabilityService = {
            runLLMInSpan: jest.fn(async ({ exec }) => {
                // Run the exec callback so the mocked BYOKPromptRunner
                // (above) actually receives the prompts via addPrompt(...).
                const result = await exec(() => {});
                return { result };
            }),
            // generateSummaryPR now uses runAiSdkLLMInSpan (AI SDK usage path).
            // It returns the exec result directly; the caller reads `.text`.
            runAiSdkLLMInSpan: jest.fn(async ({ exec }) => exec()),
        };

        parametersService = {};
        messageProcessor = {};
        permissionValidationService = {};

        service = new CommentManagerService(
            parametersService,
            messageProcessor,
            observabilityService as any,
            permissionValidationService,
            codeManagementService as any,
            {} as any,
        );
    });

    describe('reasoning returned as the answer (#2407)', () => {
        it('publishes only the description when reasoning precedes the reply', async () => {
            // A host that ends the reasoning channel at a `</think>` the model
            // quotes returns the rest of the reasoning ahead of the answer.
            const leaked =
                'inside it.\n\nWait, the second one is ambiguous. Draft:\n## Summary\nfirst try\n\nLet me tighten wording.';
            const reply = `${leaked}\n${JSON.stringify({ description: '## Summary\nThe real description.' })}`;
            (tracedGenerateText as jest.Mock).mockImplementationOnce(
                async () => {
                    throw new NoObjectGeneratedError({
                        message: 'No object generated',
                        cause: new JSONParseError({
                            text: reply,
                            cause: new Error('Unexpected token'),
                        }),
                        text: reply,
                        response: {} as any,
                        usage: {} as any,
                        finishReason: 'stop',
                    });
                },
            );

            const result = await service.generateSummaryPR(
                { ...stubPR, body: '' },
                stubRepository,
                [{ filename: 'a.ts', patch: '+ x', status: 'modified' }],
                stubOrg,
                'en-US',
                summaryConfig,
                false,
                false,
                undefined,
                PlatformType.GITHUB,
            );

            expect(result).toContain('The real description.');
            expect(result).not.toContain('inside it.');
            expect(result).not.toContain('Draft:');
            expect(result).not.toContain('first try');
        });

        it('retries instead of publishing a placeholder description', async () => {
            const callsBefore = (tracedGenerateText as jest.Mock).mock.calls
                .length;
            (tracedGenerateText as jest.Mock)
                .mockImplementationOnce(async () => ({
                    text: '{ "description": "..." }',
                    output: { description: '...' },
                }))
                .mockImplementationOnce(async () => ({
                    text: '',
                    output: { description: '## Summary\nSecond attempt.' },
                }));

            const result = await service.generateSummaryPR(
                { ...stubPR, body: '' },
                stubRepository,
                [{ filename: 'a.ts', patch: '+ x', status: 'modified' }],
                stubOrg,
                'en-US',
                summaryConfig,
                false,
                false,
                undefined,
                PlatformType.GITHUB,
            );

            expect(
                (tracedGenerateText as jest.Mock).mock.calls.length -
                    callsBefore,
            ).toBe(2);
            expect(result).toContain('Second attempt.');
            expect(result).not.toMatch(/start -->\s*\.\.\.\s*</);
        });
    });

    describe('Bug A — re-run dedup of <!-- kody-pr-summary --> block (issue #1019)', () => {
        const startMarker = '<!-- kody-pr-summary:start -->';
        const endMarker = '<!-- kody-pr-summary:end -->';
        const countMarkers = (s: string) =>
            (s.match(new RegExp(startMarker, 'g')) ?? []).length;

        it('strips the previous block on re-run when CONCATENATE is set', async () => {
            // Simulate a re-run: the PR body already has a Kody summary
            // block (from the previous run), joined to the user's
            // original text by the `\n\n---\n\n` separator we emit.
            const userText = 'User-authored description text';
            const previousBlock = `${startMarker}\nOLD SUMMARY CONTENT\n${endMarker}`;

            const result = await service.generateSummaryPR(
                { ...stubPR, body: `${userText}\n\n---\n\n${previousBlock}` },
                stubRepository,
                [{ filename: 'a.ts', patch: '+ x', status: 'modified' }],
                stubOrg,
                'en-US',
                summaryConfig,
                /* isCommitRun */ false,
                /* prPreview */ false,
                /* externalPromptContext */ undefined,
                PlatformType.GITHUB,
            );

            // Exactly ONE summary block — the old one was stripped, the
            // freshly generated one was added in its place. Without the
            // fix, the old block survives and the new one is appended,
            // producing two start/end pairs.
            expect(countMarkers(result)).toBe(1);
            expect(result).toContain(NEW_SUMMARY_TEXT);
            // The user's original text outside the block is preserved.
            expect(result).toContain(userText);
            // The old summary content is gone.
            expect(result).not.toContain('OLD SUMMARY CONTENT');
        });

        it('does not stack blocks across multiple consecutive re-runs (anti-regression)', async () => {
            // Body that already accumulated TWO summary blocks (worst-case
            // legacy data from before the fix). The new code should still
            // collapse to a single block.
            const userText = 'Original text';

            const result = await service.generateSummaryPR(
                {
                    ...stubPR,
                    body:
                        `${userText}\n\n---\n\n${startMarker}\nFirst run\n${endMarker}` +
                        `\n\n---\n\n${startMarker}\nSecond run\n${endMarker}`,
                },
                stubRepository,
                [{ filename: 'a.ts', patch: '+ x', status: 'modified' }],
                stubOrg,
                'en-US',
                summaryConfig,
                false,
                false,
                undefined,
                PlatformType.GITHUB,
            );

            expect(countMarkers(result)).toBe(1);
            expect(result).not.toContain('First run');
            expect(result).not.toContain('Second run');
            expect(result).toContain(NEW_SUMMARY_TEXT);
            expect(result).toContain(userText);
        });

        it('appends a fresh block to a clean body (first-ever run, no stripping needed)', async () => {
            const userText = 'I wrote this PR description';

            const result = await service.generateSummaryPR(
                { ...stubPR, body: userText },
                stubRepository,
                [{ filename: 'a.ts', patch: '+ x', status: 'modified' }],
                stubOrg,
                'en-US',
                summaryConfig,
                false,
                false,
                undefined,
                PlatformType.GITHUB,
            );

            expect(countMarkers(result)).toBe(1);
            expect(result).toContain(userText);
            expect(result).toContain(NEW_SUMMARY_TEXT);
        });

        it('handles a body with the marker but no separator (legacy data shape)', async () => {
            const userText = 'Old style body';
            // No `\n\n---\n\n` between user text and the block — older
            // version of Kody appended directly. The fix should still
            // strip the standalone block via the second regex.

            const result = await service.generateSummaryPR(
                {
                    ...stubPR,
                    body: `${userText}${startMarker}\nlegacy\n${endMarker}`,
                },
                stubRepository,
                [{ filename: 'a.ts', patch: '+ x', status: 'modified' }],
                stubOrg,
                'en-US',
                summaryConfig,
                false,
                false,
                undefined,
                PlatformType.GITHUB,
            );

            expect(countMarkers(result)).toBe(1);
            expect(result).not.toContain('legacy');
            expect(result).toContain(userText);
        });
    });

    describe('Bug E — Length Constraint hint in the LLM prompt (Azure-only)', () => {
        it('includes the Length Constraint block when platformType is AZURE_REPOS', async () => {
            await service.generateSummaryPR(
                { ...stubPR, body: 'irrelevant for prompt-shape tests' },
                stubRepository,
                [{ filename: 'a.ts', patch: '+ x', status: 'modified' }],
                stubOrg,
                'en-US',
                summaryConfig,
                false,
                false,
                undefined,
                PlatformType.AZURE_REPOS,
            );

            const userPrompt = capturedPrompts.find(
                (p) => p.role === 'user',
            )?.prompt;

            expect(userPrompt).toBeDefined();
            expect(userPrompt).toContain('Length Constraint (Azure DevOps)');
            // Target = 80% of 4000 → 3,200. The literal value is what
            // the prompt formatter emits via toLocaleString.
            expect(userPrompt).toContain('3,200');
            // The hard limit appears too — same toLocaleString format.
            expect(userPrompt).toContain('4,000');
        });

        it('omits the Length Constraint block when platformType is GITHUB', async () => {
            await service.generateSummaryPR(
                { ...stubPR, body: 'irrelevant for prompt-shape tests' },
                stubRepository,
                [{ filename: 'a.ts', patch: '+ x', status: 'modified' }],
                stubOrg,
                'en-US',
                summaryConfig,
                false,
                false,
                undefined,
                PlatformType.GITHUB,
            );

            const userPrompt = capturedPrompts.find(
                (p) => p.role === 'user',
            )?.prompt;

            expect(userPrompt).toBeDefined();
            expect(userPrompt).not.toContain('Length Constraint');
        });

        it('omits the Length Constraint block when platformType is undefined', async () => {
            await service.generateSummaryPR(
                { ...stubPR, body: 'irrelevant for prompt-shape tests' },
                stubRepository,
                [{ filename: 'a.ts', patch: '+ x', status: 'modified' }],
                stubOrg,
                'en-US',
                summaryConfig,
                false,
                false,
                undefined,
                /* platformType */ undefined,
            );

            const userPrompt = capturedPrompts.find(
                (p) => p.role === 'user',
            )?.prompt;

            expect(userPrompt).toBeDefined();
            expect(userPrompt).not.toContain('Length Constraint');
        });
    });

    // A provider failure and a deliberate skip must not share a return value.
    // `null` means "we chose not to generate one" (summary disabled, license
    // denied, diff too large) — callers treat it as a non-event. When the LLM
    // itself is unreachable the caller has to be able to tell, or the review is
    // reported as clean and the PR auto-approved without any analysis (#1568).
    describe('provider failure is thrown, not returned as null', () => {
        const providerError = Object.assign(
            new Error('Path not found: /chat/completions'),
            { name: 'AI_APICallError', statusCode: 404 },
        );

        it('throws after exhausting its retries when the LLM call keeps failing', async () => {
            (tracedGenerateText as jest.Mock).mockRejectedValue(providerError);

            await expect(
                service.generateSummaryPR(
                    { ...stubPR, body: '' },
                    stubRepository,
                    [{ filename: 'a.ts', patch: '+ x', status: 'modified' }],
                    stubOrg,
                    'en-US',
                    summaryConfig,
                ),
            ).rejects.toThrow('Path not found: /chat/completions');
        });

        it('classifies the thrown error so the PR comment can name the cause', async () => {
            (tracedGenerateText as jest.Mock).mockRejectedValue(providerError);

            const thrown = await service
                .generateSummaryPR(
                    { ...stubPR, body: '' },
                    stubRepository,
                    [{ filename: 'a.ts', patch: '+ x', status: 'modified' }],
                    stubOrg,
                    'en-US',
                    summaryConfig,
                )
                .catch((e) => e);

            expect(getClassification(thrown)).toBeDefined();
        });

        it('classifies a frozen model error through a wrapper that keeps it as the cause', async () => {
            const frozen = Object.freeze(
                Object.assign(new Error('Unauthorized'), {
                    name: 'AI_APICallError',
                    statusCode: 401,
                }),
            );
            (tracedGenerateText as jest.Mock).mockRejectedValue(frozen);

            const thrown = await service
                .generateSummaryPR(
                    { ...stubPR, body: '' },
                    stubRepository,
                    [{ filename: 'a.ts', patch: '+ x', status: 'modified' }],
                    stubOrg,
                    'en-US',
                    summaryConfig,
                )
                .catch((e) => e);

            expect(getClassification(thrown)?.category).toBe('AUTH_INVALID');
            expect(thrown.cause).toBe(frozen);
        });

        // Production 2026-09-28: a gateway with a smaller window than the model
        // name suggests rejected the single summary call ("Your input exceeds
        // the context window of this model"), and the retry re-sent the same
        // oversized prompt. With no maxInputTokens configured nothing split it.
        // #2233: the summary sent 4.7M-token requests to 1M-token models.
        describe("within the model's window (#2233)", () => {
            // Numbers with no space between them: about 1.2 characters a
            // token, where the old character split assumed 3.5.
            const dense = (chars: number, seed: number) => {
                let out = '+';
                while (out.length < chars) {
                    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
                    out += `${seed % 256},`;
                }
                return out.slice(0, chars);
            };
            const worst = (text: string) =>
                estimateTextTokens(text, { worstCase: true });
            const summarize = (slot: unknown, files: any[]) => {
                permissionValidationService.resolveTaskSlot = jest.fn(
                    async () => slot,
                );
                return service.generateSummaryPR(
                    { ...stubPR, body: '' },
                    stubRepository,
                    files,
                    stubOrg,
                    'en-US',
                    summaryConfig,
                );
            };
            const sent = () => {
                const system = capturedPrompts.find((p) => p.role === 'system');
                return capturedPrompts
                    .filter((p) => p.role === 'user')
                    .map((p) => worst(p.prompt) + worst(system?.prompt ?? ''));
            };

            it('splits dense files by their real tokens, so no call overflows the slot', async () => {
                const files = ['a', 'b', 'c'].map((name, i) => ({
                    filename: `icons/${name}.svg`,
                    patch: dense(9_000, i + 1),
                    status: 'added',
                }));
                await summarize(
                    {
                        provider: 'openai_compatible',
                        model: 'local-open-weights',
                        maxInputTokens: 16_000,
                    },
                    files,
                );
                expect(sent().length).toBeGreaterThan(0);
                for (const tokens of sent()) {
                    expect(tokens).toBeLessThanOrEqual(16_000);
                }
            });

            it('cuts a file larger than one call instead of sending it whole', async () => {
                await summarize(
                    {
                        provider: 'openai_compatible',
                        model: 'local-open-weights',
                        maxInputTokens: 16_000,
                    },
                    [
                        {
                            filename: 'fixtures/catalog.json',
                            patch: dense(60_000, 7),
                            status: 'added',
                        },
                    ],
                );
                const users = capturedPrompts.filter((p) => p.role === 'user');
                expect(users.length).toBeGreaterThan(0);
                expect(
                    users.some((p) =>
                        p.prompt.includes('fixtures/catalog.json'),
                    ),
                ).toBe(true);
                for (const tokens of sent()) {
                    expect(tokens).toBeLessThanOrEqual(16_000);
                }
            });

            it('never splits a character when it cuts a file', async () => {
                // Where the cut lands depends on the length: every offset
                // puts it on each side of a pair at least once.
                for (const lead of [
                    '+',
                    '++',
                    '+++',
                    '++++',
                    '+++++',
                    '++++++',
                ]) {
                    capturedPrompts.length = 0;
                    await summarize(
                        {
                            provider: 'openai_compatible',
                            model: 'local-open-weights',
                            maxInputTokens: 16_000,
                        },
                        [
                            {
                                filename: 'docs/emoji.md',
                                patch: `${lead}${'😀'.repeat(40_000 + lead.length * 7)}`,
                                status: 'added',
                            },
                        ],
                    );
                    const users = capturedPrompts.filter(
                        (p) => p.role === 'user',
                    );
                    expect(users.length).toBeGreaterThan(0);
                    for (const { prompt } of users) {
                        // A lone high surrogate is invalid in the request
                        // body: raw, or as the escape JSON.stringify writes.
                        expect(prompt).not.toMatch(
                            /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/,
                        );
                        expect(prompt).not.toMatch(
                            /\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})/i,
                        );
                    }
                }
            });

            it('says a file was cut in its own field, not inside the patch the author wrote', async () => {
                await summarize(
                    {
                        provider: 'openai_compatible',
                        model: 'local-open-weights',
                        maxInputTokens: 16_000,
                    },
                    [
                        {
                            filename: 'fixtures/catalog.json',
                            patch: dense(60_000, 11),
                            status: 'added',
                        },
                    ],
                );
                const users = capturedPrompts.filter((p) => p.role === 'user');
                expect(
                    users.some((p) =>
                        p.prompt.includes('"patchTruncated":true'),
                    ),
                ).toBe(true);
                expect(users.some((p) => /\(cut:/.test(p.prompt))).toBe(false);
            });

            it("keeps room for the output limit Anthropic's adapter declares when the slot sets none", async () => {
                await summarize(
                    {
                        provider: 'anthropic',
                        model: 'claude-haiku-4-5-20251001',
                        apiKey: 'k',
                        maxInputTokens: 100_000,
                    },
                    [
                        {
                            filename: 'src/catalog.ts',
                            patch: Array.from(
                                { length: 6_000 },
                                (_, line) =>
                                    `+export const item${line} = load('${line}');`,
                            ).join('\n'),
                            status: 'added',
                        },
                    ],
                );
                expect(sent().length).toBeGreaterThan(0);
                for (const tokens of sent()) {
                    // The adapter sends max_tokens = 64,000 for Haiku 4.5.
                    expect(tokens + 64_000).toBeLessThanOrEqual(100_000);
                }
            });

            it('asks the model nothing when the prompt alone leaves no room', async () => {
                const result = await summarize(
                    {
                        provider: 'openai_compatible',
                        model: 'local-open-weights',
                        maxInputTokens: 300,
                    },
                    [{ filename: 'a.ts', patch: '+ x', status: 'modified' }],
                );
                expect(capturedPrompts).toHaveLength(0);
                expect(result).toBeNull();
            });

            it("sizes the calls by the model's known window when the slot sets none", async () => {
                const files = ['a', 'b', 'c'].map((name, i) => ({
                    filename: `src/${name}.ts`,
                    patch: Array.from(
                        { length: 500 },
                        (_, line) =>
                            `+export const ${name}${line} = load('${i}-${line}');`,
                    ).join('\n'),
                    status: 'modified',
                }));
                expect(worst(JSON.stringify(files))).toBeGreaterThan(8_192);
                await summarize({ provider: 'openai', model: 'gpt-4' }, files);
                expect(sent().length).toBeGreaterThan(1);
                for (const tokens of sent()) {
                    expect(tokens).toBeLessThanOrEqual(8_192);
                }
            });
        });

        describe('context overflow on the single call', () => {
            const overflow = new Error(
                'Your input exceeds the context window of this model. Please adjust your input and try again.',
            );
            const bigFiles = ['a.ts', 'b.ts', 'c.ts'].map((filename) => ({
                filename,
                patch: `+ ${'x'.repeat(4000)}`,
                status: 'modified' as any,
            }));

            it('retries split into chunks and consolidates', async () => {
                (tracedGenerateText as jest.Mock)
                    .mockRejectedValueOnce(overflow)
                    .mockImplementation(
                        async ({ prompt }: { prompt?: string }) => {
                            if (prompt)
                                capturedPrompts.push({ prompt, role: 'user' });
                            return {
                                text: NEW_SUMMARY_TEXT,
                                output: { description: NEW_SUMMARY_TEXT },
                            };
                        },
                    );

                const result = await service.generateSummaryPR(
                    { ...stubPR, body: '' },
                    stubRepository,
                    bigFiles,
                    stubOrg,
                    'en-US',
                    summaryConfig,
                );

                expect(result).toContain(NEW_SUMMARY_TEXT);
                const chunkPrompts = capturedPrompts.filter((p) =>
                    /This is chunk \d+ of \d+/.test(p.prompt),
                );
                expect(chunkPrompts.length).toBeGreaterThanOrEqual(2);
                // Every file still reaches the model, in some chunk.
                for (const f of bigFiles) {
                    expect(
                        chunkPrompts.some((p) => p.prompt.includes(f.filename)),
                    ).toBe(true);
                }
            });

            it('does not split on an error that is not an overflow', async () => {
                (tracedGenerateText as jest.Mock)
                    .mockRejectedValueOnce(new Error('Service Unavailable'))
                    .mockImplementation(
                        async ({ prompt }: { prompt?: string }) => {
                            if (prompt)
                                capturedPrompts.push({ prompt, role: 'user' });
                            return {
                                text: NEW_SUMMARY_TEXT,
                                output: { description: NEW_SUMMARY_TEXT },
                            };
                        },
                    );

                await service.generateSummaryPR(
                    { ...stubPR, body: '' },
                    stubRepository,
                    bigFiles,
                    stubOrg,
                    'en-US',
                    summaryConfig,
                );

                expect(
                    capturedPrompts.some((p) => /This is chunk/.test(p.prompt)),
                ).toBe(false);
            });
        });

        it('still returns null for the deliberate skip (summary disabled)', async () => {
            const result = await service.generateSummaryPR(
                stubPR,
                stubRepository,
                [{ filename: 'a.ts', patch: '+ x', status: 'modified' }],
                stubOrg,
                'en-US',
                { ...summaryConfig, generatePRSummary: false } as any,
            );

            expect(result).toBeNull();
        });
    });

    // Error message (issue #1452): the team's optional note is appended below
    // Kody's default error comment; the technical reason is always preserved.
    describe('error message custom note', () => {
        const genErrorSummary = (customNote?: string) =>
            (service as any).generatePullRequestFinishSummaryMarkdown(
                stubOrg,
                7,
                [], // commentResults
                { languageResultPrompt: 'en-US' } as any, // codeReviewConfig
                [], // prLevelCommentResults
                true, // reviewFailed
                'invalid or missing API key', // reviewErrorMessage (the reason)
                false, // reviewHasPartialErrors
                customNote, // reviewErrorCustomMessage
            );

        beforeEach(() => {
            // Isolate the error comment from the always-appended config guide.
            (service as any).generateConfigReviewMarkdown = jest
                .fn()
                .mockResolvedValue('');
        });

        it('appends the custom note below the default error comment', async () => {
            const result = await genErrorSummary('Ping #devops for help.');

            // Default reason preserved AND the note appended after it.
            expect(result).toContain('Code Review Could Not Complete');
            expect(result).toContain('invalid or missing API key');
            expect(result).toContain('Ping #devops for help.');
            expect(result.indexOf('invalid or missing API key')).toBeLessThan(
                result.indexOf('Ping #devops for help.'),
            );
        });

        it('posts only the default comment when there is no custom note', async () => {
            const result = await genErrorSummary(undefined);

            expect(result).toContain('Code Review Could Not Complete');
            expect(result).toContain('invalid or missing API key');
        });

        it('preserves the author line breaks as Markdown hard breaks', async () => {
            const result = await genErrorSummary(
                'line one\nline two\nline three',
            );

            // Each single newline becomes a hard break (two trailing spaces)
            // so the note renders on separate lines in the PR comment.
            expect(result).toContain('line one  \nline two  \nline three');
        });
    });
});

describe('CommentManagerService GitLab status note reuse (#1721)', () => {
    const organizationAndTeamData = {
        organizationId: 'org-1',
        teamId: 'team-1',
    } as any;
    const repository = { id: 'repo-1', name: 'repo' };
    const createIssueComment = jest.fn();
    const updateIssueComment = jest.fn();
    const service = new CommentManagerService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { createIssueComment, updateIssueComment } as any,
        {} as any,
    );

    beforeEach(() => {
        createIssueComment.mockReset();
        updateIssueComment.mockReset();
        jest.spyOn(
            service as any,
            'generatePullRequestSummaryMarkdown',
        ).mockResolvedValue('# Code Review Started');
    });

    const publish = (previous?: { commentId: number; noteId: number }) =>
        service.createInitialComment(
            organizationAndTeamData,
            42,
            repository,
            [],
            'en-US',
            PlatformType.GITLAB,
            undefined,
            undefined,
            previous,
        );

    it('returns the plain note ID for the end-of-review update', async () => {
        createIssueComment.mockResolvedValue({ id: 11 });

        await expect(publish()).resolves.toMatchObject({
            commentId: 11,
            noteId: 11,
        });
        expect(updateIssueComment).not.toHaveBeenCalled();
    });

    it('edits the prior note on a later push instead of posting another', async () => {
        updateIssueComment.mockResolvedValue({ id: 11 });

        await expect(
            publish({ commentId: 11, noteId: 11 }),
        ).resolves.toMatchObject({ commentId: 11, noteId: 11 });
        expect(updateIssueComment).toHaveBeenCalledWith(
            expect.objectContaining({
                commentId: 11,
                noteId: 11,
                body: '# Code Review Started',
            }),
        );
        expect(createIssueComment).not.toHaveBeenCalled();
    });

    it('creates a new note if the stored note can no longer be edited', async () => {
        updateIssueComment.mockResolvedValue(null);
        createIssueComment.mockResolvedValue({ id: 12 });

        await expect(
            publish({ commentId: 11, noteId: 11 }),
        ).resolves.toMatchObject({ commentId: 12, noteId: 12 });
        expect(createIssueComment).toHaveBeenCalledTimes(1);
    });

    it('creates a replacement note when editing the stored note rejects', async () => {
        updateIssueComment.mockRejectedValue(new Error('note not found'));
        createIssueComment.mockResolvedValue({ id: 12 });

        await expect(
            publish({ commentId: 11, noteId: 11 }),
        ).resolves.toMatchObject({ commentId: 12, noteId: 12 });
        expect(createIssueComment).toHaveBeenCalledTimes(1);
    });

    it('surfaces the edit error if creating a replacement also fails', async () => {
        const editError = new Error('GitLab token expired');
        updateIssueComment.mockRejectedValue(editError);
        createIssueComment.mockResolvedValue(null);

        await expect(publish({ commentId: 11, noteId: 11 })).rejects.toBe(
            editError,
        );
        expect(createIssueComment).toHaveBeenCalledTimes(1);
    });

    it('fails when a new status note cannot be published', async () => {
        createIssueComment.mockResolvedValue(null);

        await expect(publish()).rejects.toThrow(
            'Could not create initial review status for PR#42',
        );
    });
});

describe('CommentManagerService.updateOverallComment — no start comment', () => {
    const createIssueComment = jest.fn();
    const updateIssueComment = jest.fn();
    const minimizeComment = jest.fn();
    const service = new CommentManagerService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { createIssueComment, updateIssueComment, minimizeComment } as any,
        {} as any,
    );
    const finish = (
        commentId?: number,
        threadId?: number,
        platformType = PlatformType.GITHUB,
        hideNewComment?: boolean,
        extraLine?: string,
    ) =>
        service.updateOverallComment(
            { organizationId: 'org', teamId: 'team' } as any,
            13,
            { id: 'repo-1', name: 'repo' },
            commentId,
            undefined,
            platformType,
            [],
            { languageResultPrompt: LanguageValue.ENGLISH } as any,
            threadId,
            'Review done',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            extraLine,
            undefined,
            undefined,
            hideNewComment,
        );
    const request = {
        organizationAndTeamData: { organizationId: 'org', teamId: 'team' },
        prNumber: 13,
        repository: { id: 'repo-1', name: 'repo' },
        body: 'Review done',
    };

    beforeEach(() => {
        createIssueComment.mockReset();
        updateIssueComment.mockReset();
        minimizeComment.mockReset();
    });

    it.each([
        [
            PlatformType.GITHUB,
            { id: 1 },
            { commentId: 1, noteId: null, threadId: null },
        ],
        [
            PlatformType.GITLAB,
            { id: 2 },
            { commentId: 2, noteId: 2, threadId: null },
        ],
        [
            PlatformType.AZURE_REPOS,
            { id: 3, threadId: 4 },
            { commentId: 3, noteId: null, threadId: 4 },
        ],
    ])(
        'returns where the new comment is on %s',
        async (platform, comment, ids) => {
            createIssueComment.mockResolvedValue(comment);

            expect(await finish(undefined, undefined, platform)).toEqual(ids);
        },
    );

    it('hides the new comment only when the setting and the host do', async () => {
        createIssueComment.mockResolvedValue({ id: 1, node_id: 'n1' });

        await finish(undefined, undefined, PlatformType.GITHUB, false);
        await finish(undefined, undefined, PlatformType.GITLAB, true);
        expect(minimizeComment).not.toHaveBeenCalled();

        await finish(undefined, undefined, PlatformType.GITHUB, true);
        expect(minimizeComment.mock.calls).toEqual([
            [
                {
                    organizationAndTeamData: {
                        organizationId: 'org',
                        teamId: 'team',
                    },
                    commentId: 'n1',
                    reason: 'OUTDATED',
                },
                undefined,
            ],
        ]);

        // The result is on the PR: failing to hide it is not a failure.
        minimizeComment.mockRejectedValue(new Error('refused'));
        expect(
            await finish(undefined, undefined, PlatformType.GITHUB, true),
        ).toEqual({ commentId: 1, noteId: null, threadId: null });
    });

    it('posts the result in a new comment', async () => {
        createIssueComment.mockResolvedValue({ id: 1 });

        await finish();

        expect(createIssueComment).toHaveBeenCalledWith(request, undefined);
        expect(updateIssueComment).not.toHaveBeenCalled();
    });

    it('writes the notice of the review in the new comment', async () => {
        createIssueComment.mockResolvedValue({ id: 1 });
        const notice =
            '> Risk assessment did not run: it is not available for this organization.';

        await finish(undefined, undefined, undefined, undefined, notice);

        expect(createIssueComment).toHaveBeenCalledWith(
            { ...request, body: `Review done\n\n${notice}` },
            undefined,
        );
    });

    it('fails, and logs a failed create, when the host takes that one neither', async () => {
        createIssueComment.mockResolvedValue(null);
        const error = jest
            .spyOn((service as any).logger, 'error')
            .mockImplementation(() => undefined);

        await expect(finish()).rejects.toEqual(
            new Error('Could not post the review result for PR#13'),
        );
        expect(error.mock.calls.map(([entry]: any) => entry.message)).toEqual([
            'Failed to create overall comment for PR#13',
        ]);

        error.mockClear();
        updateIssueComment.mockRejectedValue(new Error('gone'));
        await expect(finish(7)).rejects.toEqual(new Error('gone'));
        expect(error.mock.calls.map(([entry]: any) => entry.message)).toEqual([
            'Failed to update overall comment for PR#13',
        ]);
        error.mockRestore();
    });

    it.each([
        [7, undefined],
        [undefined, 9],
    ])('edits the start comment when there is one', async (id, threadId) => {
        expect(await finish(id, threadId)).toBeUndefined();

        expect(updateIssueComment.mock.calls).toEqual([
            [
                { ...request, commentId: id, noteId: undefined, threadId },
                undefined,
            ],
        ]);
        expect(createIssueComment).not.toHaveBeenCalled();
    });
});

/**
 * QA M11 on #2671: a rename-only PR got two findings posted at PR level and
 * no line comment, then the end-of-review comment was edited to "No issues
 * were found". updateOverallComment never looked at the PR-level results.
 */
describe('CommentManagerService.updateOverallComment — PR-level findings', () => {
    const updateIssueComment = jest.fn().mockResolvedValue({ id: 1 });
    const service = new CommentManagerService(
        {} as any,
        { processTemplate: async () => '' } as any,
        {} as any,
        {} as any,
        { updateIssueComment } as any,
        {} as any,
    );
    const prLevel = (deliveryStatus: string) => ({
        comment: { type: 'pr_level', suggestion: { id: 's-1' } },
        deliveryStatus,
    });
    const update = (
        lineComments: any[],
        prLevelCommentResults: any[],
        finalCommentBody?: string,
    ) =>
        service.updateOverallComment(
            { organizationId: 'org', teamId: 'team' } as any,
            13,
            { id: 'repo-1', name: 'repo' },
            1,
            1,
            PlatformType.GITHUB,
            lineComments,
            { languageResultPrompt: LanguageValue.ENGLISH } as any,
            undefined,
            finalCommentBody,
            false,
            undefined,
            false,
            undefined,
            undefined,
            undefined,
            false,
            undefined,
            undefined,
            prLevelCommentResults,
        );
    const postedBody = () => updateIssueComment.mock.calls.at(-1)[0].body;

    beforeEach(() => updateIssueComment.mockClear());

    it('does not call a PR with only PR-level findings clean', async () => {
        await update([], [prLevel('sent'), prLevel('sent')]);

        expect(postedBody()).not.toContain('No issues were found');
        expect(postedBody()).toContain('Code Review Completed');
    });

    it('still says no issues when nothing was found at all', async () => {
        await update([], []);

        expect(postedBody()).toContain('No issues were found');
    });

    // A team's end-review template is replaced only when no comment reached
    // the PR; a PR-level comment that did is a delivered comment.
    it("keeps the team's template when only the PR-level comments were posted", async () => {
        await update(
            [{ comment: {}, deliveryStatus: 'failed' }],
            [prLevel('sent')],
            'Team template',
        );

        expect(postedBody()).toBe('Team template');
    });
});

/**
 * Deterministic helpers in this 2.5k-line service that never touch the LLM or a
 * platform client — pure string/markdown/token math. The behaviour suites above
 * exercise the summary paths but never these, so their branches
 * were entirely unkilled. Built with inert deps and driven directly.
 */
describe('CommentManagerService — pure helpers', () => {
    const svc = () =>
        new CommentManagerService(
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
        ) as any;

    describe('sanitizeBitbucketMarkdown', () => {
        it('leaves markdown untouched on a non-Bitbucket platform', () => {
            const md = '<details><summary>x</summary>body</details>';
            expect(
                svc().sanitizeBitbucketMarkdown(md, PlatformType.GITHUB),
            ).toBe(md);
        });

        it('strips <details>/<summary> tags and trims on Bitbucket', () => {
            const md = '<details><summary>Title</summary>\nbody\n</details>';
            const out = svc().sanitizeBitbucketMarkdown(
                md,
                PlatformType.BITBUCKET,
            );
            expect(out).not.toMatch(/<\/?details>|<\/?summary>/);
            expect(out).toContain('body');
            expect(out).toBe(out.trim());
        });

        it('strips the kody-codereview marker+zero-width-space on Bitbucket', () => {
            const md = '<!-- kody-codereview -->\n&#8203;real content';
            const out = svc().sanitizeBitbucketMarkdown(
                md,
                PlatformType.BITBUCKET,
            );
            expect(out).toBe('real content');
        });
    });

    describe('resolvePartialErrorsNotice', () => {
        const KEY = 'API_USER_INVITE_BASE_URL';
        let saved: string | undefined;
        beforeEach(() => {
            saved = process.env[KEY];
        });
        afterEach(() => {
            if (saved === undefined) delete process.env[KEY];
            else process.env[KEY] = saved;
        });

        it('substitutes the dashboard placeholder with the public fallback when no env is set', () => {
            delete process.env[KEY];
            const out = svc().resolvePartialErrorsNotice(LanguageValue.ENGLISH);
            expect(out).toContain('https://app.kodus.io/pull-requests');
            expect(out).not.toContain('{{dashboardUrl}}');
        });

        it('uses the configured base URL and strips its trailing slashes', () => {
            process.env[KEY] = 'https://custom.dev//';
            const out = svc().resolvePartialErrorsNotice(LanguageValue.ENGLISH);
            expect(out).toContain('https://custom.dev/pull-requests');
            expect(out).not.toContain('custom.dev//');
        });
    });

    describe('generateConfigReviewMarkdown — configuration link', () => {
        const KEY = 'API_USER_INVITE_BASE_URL';
        let saved: string | undefined;
        beforeEach(() => {
            saved = process.env[KEY];
        });
        afterEach(() => {
            if (saved === undefined) delete process.env[KEY];
            else process.env[KEY] = saved;
        });

        const render = () =>
            (
                new CommentManagerService(
                    {} as any,
                    { processTemplate: async () => '' } as any,
                    {} as any,
                    {} as any,
                    {} as any,
                    {} as any,
                ) as any
            ).generateConfigReviewMarkdown(
                { organizationId: 'org' } as any,
                1,
                { languageResultPrompt: LanguageValue.ENGLISH } as any,
            );

        it('falls back to the public dashboard when no env is set', async () => {
            delete process.env[KEY];
            const out = await render();
            expect(out).toContain(
                '(https://app.kodus.io/settings/code-review/global/general)',
            );
        });

        it('points at the self-hosted dashboard and strips trailing slashes', async () => {
            process.env[KEY] = 'https://kodus.example.com//';
            const out = await render();
            expect(out).toContain(
                '(https://kodus.example.com/settings/code-review/global/general)',
            );
            expect(out).not.toContain('app.kodus.io');
        });
    });

    describe('resolveSkippedRulesNotice (KRC-16)', () => {
        const skipWarning = (titles: string[]) => ({
            kind: 'RULE_CONTEXT_UNAVAILABLE' as const,
            reason: 'lookup_unavailable' as const,
            contextWindowTokens: 0,
            modelName: 'gemini',
            ruleTitles: titles,
        });

        it('renders the count and every rule title', () => {
            const out = svc().resolveSkippedRulesNotice(
                [skipWarning(['No god objects', 'Repository per aggregate'])],
                LanguageValue.ENGLISH,
            );
            expect(out).toContain('2 Kody Rule(s)');
            expect(out).toContain('- No god objects');
            expect(out).toContain('- Repository per aggregate');
            expect(out).not.toContain('{{count}}');
            expect(out).not.toContain('{{ruleTitles}}');
        });

        it('renders none of the admin-facing losses on the PR (#2066)', () => {
            const adminOnly = [
                'SANDBOX_UNAVAILABLE',
                'CALLGRAPH_FAILED',
                'SUGGESTIONS_DROPPED_PATH_MISMATCH',
                'KODY_RULES_PARTIAL',
                'PROVIDER_FALLBACK',
            ].map((kind) => ({
                kind: kind as any,
                reason: 'sandbox_unavailable' as const,
                contextWindowTokens: 0,
                modelName: 'gpt-4.1',
                detail: 'admin only',
                ruleTitles: ['Should not leak'],
            }));
            expect(
                svc().resolveSkippedRulesNotice(
                    adminOnly,
                    LanguageValue.ENGLISH,
                ),
            ).toBeUndefined();
        });

        it('falls back to en-US copy for a language without the key', () => {
            const out = svc().resolveSkippedRulesNotice(
                [skipWarning(['Only rule'])],
                'pt-BR',
            );
            expect(out).toContain('1 Kody Rule(s)');
            expect(out).toContain('- Only rule');
        });

        it('returns undefined when no warning, no rule-context warning, or no titles', () => {
            expect(
                svc().resolveSkippedRulesNotice(
                    undefined,
                    LanguageValue.ENGLISH,
                ),
            ).toBeUndefined();
            expect(
                svc().resolveSkippedRulesNotice([], LanguageValue.ENGLISH),
            ).toBeUndefined();
            expect(
                svc().resolveSkippedRulesNotice(
                    [
                        {
                            kind: 'PROMPT_COMPACTED',
                            reason: 'small_context_window',
                            contextWindowTokens: 16_000,
                            modelName: 'llama',
                        },
                    ],
                    LanguageValue.ENGLISH,
                ),
            ).toBeUndefined();
            expect(
                svc().resolveSkippedRulesNotice(
                    [skipWarning(['   '])],
                    LanguageValue.ENGLISH,
                ),
            ).toBeUndefined();
        });

        it('dedups titles repeated across warnings', () => {
            const out = svc().resolveSkippedRulesNotice(
                [skipWarning(['Same']), skipWarning(['Same', 'Other'])],
                LanguageValue.ENGLISH,
            );
            expect(out).toContain('2 Kody Rule(s)');
            expect(out.match(/- Same/g)).toHaveLength(1);
        });

        const causedWarning = (reason: string, titles: string[]) => ({
            ...skipWarning(titles),
            reason: reason as any,
        });

        it('groups the rules under why they were skipped, so the team knows whose move it is (#2947)', () => {
            const out = svc().resolveSkippedRulesNotice(
                [
                    causedWarning('lookup_failed', ['Hooks stay pure']),
                    causedWarning('repository_access', [
                        'No god objects',
                        'Repository per aggregate',
                    ]),
                ],
                LanguageValue.ENGLISH,
            );
            expect(out).toContain('3 Kody Rule(s)');
            const access = out.indexOf("refused Kodus's credentials");
            const failed = out.indexOf('Reading the repository failed');
            expect(access).toBeGreaterThan(-1);
            expect(failed).toBeGreaterThan(access);
            expect(out.slice(access, failed)).toContain('- No god objects');
            expect(out.slice(access, failed)).toContain(
                '- Repository per aggregate',
            );
            expect(out.slice(failed)).toContain('- Hooks stay pure');
        });

        it.each([
            ['git_host_blocked', 'Fixed outbound IP'],
            ['repository_access', "read the repository's contents"],
            [
                'sandbox_unavailable',
                'could not prepare a copy of the repository',
            ],
            ['lookup_failed', 'Reading the repository failed'],
        ])('says in words what %s means', (reason, words) => {
            const out = svc().resolveSkippedRulesNotice(
                [causedWarning(reason, ['Only rule'])],
                LanguageValue.ENGLISH,
            );
            expect(out).toContain(words);
            expect(out).toContain('- Only rule');
        });

        it('does not promise that a retry fixes a failed read, since some failures repeat', () => {
            const out = svc().resolveSkippedRulesNotice(
                [causedWarning('lookup_failed', ['Only rule'])],
                LanguageValue.ENGLISH,
            );
            expect(out).toContain(
                'If the same rules are skipped again, contact Kodus support.',
            );
        });

        it('lists a rule once, under the cause the team can act on', () => {
            const out = svc().resolveSkippedRulesNotice(
                [
                    causedWarning('lookup_failed', ['Same']),
                    causedWarning('repository_access', ['Same']),
                ],
                LanguageValue.ENGLISH,
            );
            expect(out).toContain('1 Kody Rule(s)');
            expect(out.match(/- Same/g)).toHaveLength(1);
            expect(out).not.toContain('Reading the repository failed');
        });

        it('gives the file count for a rule judged on some files only, never the files', () => {
            const out = svc().resolveSkippedRulesNotice(
                [
                    {
                        ...causedWarning('lookup_failed', [
                            'No god objects',
                            'Hooks stay pure',
                        ]),
                        ruleSkippedFiles: {
                            'Hooks stay pure': {
                                skipped: 2,
                                of: 10,
                                files: ['src/secret-path.ts', 'src/b.ts'],
                            },
                        },
                    },
                ],
                LanguageValue.ENGLISH,
            );
            expect(out).toContain(
                '- Hooks stay pure (not evaluated on 2 of 10 files)',
            );
            expect(out).toContain('- No god objects\n');
            expect(out).not.toContain('secret-path');
            // A counted rule WAS judged elsewhere; the notice must not say
            // otherwise.
            expect(out).toContain(
                'a rule shown with a file count was judged on its other files',
            );
        });

        it('lists a rule named like an Object property as not evaluated, with no count', () => {
            const out = svc().resolveSkippedRulesNotice(
                [
                    {
                        ...causedWarning('lookup_failed', ['constructor', 'B']),
                        ruleSkippedFiles: {
                            B: { skipped: 1, of: 3, files: ['src/b.ts'] },
                        },
                    },
                ],
                LanguageValue.ENGLISH,
            );
            expect(out).toContain('- constructor\n');
            expect(out).not.toContain('undefined');
        });

        it('prints a title with replacement patterns such as $& as written', () => {
            const out = svc().resolveSkippedRulesNotice(
                [
                    {
                        ...causedWarning('lookup_failed', [
                            "Keep $& and $' out of templates",
                            'Price $1 stays $$',
                        ]),
                        ruleSkippedFiles: {
                            "Keep $& and $' out of templates": {
                                skipped: 1,
                                of: 2,
                                files: ['src/a.ts'],
                            },
                        },
                    },
                ],
                LanguageValue.ENGLISH,
            );
            expect(out).toContain(
                "- Keep $& and $' out of templates (not evaluated on 1 of 2 files)\n",
            );
            expect(out).toContain('- Price $1 stays $$\n');
        });

        it('never puts a rule judged on the diff alone on the PR', () => {
            expect(
                svc().resolveSkippedRulesNotice(
                    [
                        {
                            kind: 'RULE_JUDGED_ON_DIFF',
                            reason: 'no_symbol_to_search',
                            contextWindowTokens: 0,
                            modelName: 'gemini',
                            ruleTitles: ['Hooks stay pure'],
                        } as any,
                    ],
                    LanguageValue.ENGLISH,
                ),
            ).toBeUndefined();
        });

        it('renders a warning stored before causes were recorded as it always did', () => {
            const out = svc().resolveSkippedRulesNotice(
                [skipWarning(['No god objects'])],
                LanguageValue.ENGLISH,
            );
            expect(out).toContain('could not retrieve it');
            expect(out).toContain('\n- No god objects');
            expect(out).not.toContain('**');
        });
    });

    describe('generatePullRequestFinishSummaryMarkdown — a single custom agent run (#2172)', () => {
        const summary = (singleAgentRun: boolean) =>
            (
                new CommentManagerService(
                    {} as any,
                    { processTemplate: async () => '' } as any,
                    {} as any,
                    {} as any,
                    {} as any,
                    {} as any,
                ) as any
            ).generatePullRequestFinishSummaryMarkdown(
                { organizationId: 'org' },
                42,
                [], // no new comments
                { languageResultPrompt: LanguageValue.ENGLISH },
                [],
                false,
                undefined,
                false,
                undefined,
                undefined,
                undefined,
                singleAgentRun,
            );

        it('never claims the pull request has no issues when only one agent ran', async () => {
            const body = await summary(true);

            expect(body).not.toContain('No issues were found');
            expect(body).toContain('Code Review Completed');
        });

        it('keeps the no-issues summary for a full review', async () => {
            expect(await summary(false)).toContain('No issues were found');
        });
    });

    describe('generatePullRequestFinishSummaryMarkdown — comments that could not be posted', () => {
        const svcFor = () =>
            new CommentManagerService(
                {} as any,
                { processTemplate: async () => '' } as any,
                {} as any,
                {} as any,
                {} as any,
                {} as any,
            ) as any;
        const result = (deliveryStatus: string) => ({
            comment: { suggestion: { relevantFile: 'a.ts' } },
            deliveryStatus,
        });
        const summary = (commentResults: any[], prLevel: any[] = []) =>
            svcFor().generatePullRequestFinishSummaryMarkdown(
                { organizationId: 'org' },
                42,
                commentResults,
                { languageResultPrompt: LanguageValue.ENGLISH },
                prLevel,
                false,
            );

        it('says the comments could not be posted when every delivery failed', async () => {
            const body = await summary(
                [result('failed'), result('failed_lines_mismatch')],
                [result('failed')],
            );

            expect(body).not.toContain('No issues were found');
            expect(body).toContain('3');
            expect(body).toMatch(/could not be posted/);
        });

        it('keeps the completed summary when the comments were posted', async () => {
            const sent = await summary([result('sent'), result('failed')]);
            const before = await summary([result('sent')]);

            expect(sent).not.toMatch(/could not be posted/);
            expect(sent.split('<!-- kody-codereview-')[0]).toBe(
                before.split('<!-- kody-codereview-')[0],
            );
        });

        it('keeps the no-issues summary when the review found nothing', async () => {
            const body = await summary([]);

            expect(body).not.toMatch(/could not be posted/);
        });
    });

    // #2671 QA round 3: with only an end-review template set, the summary is
    // created (not updated) and the template was posted although the PR
    // never got a single comment.
    describe('a custom end-review template when no comment could be posted', () => {
        const post = async (prLevelStatus: string, template?: string) => {
            const createIssueComment = jest.fn().mockResolvedValue({ id: 1 });
            const updateIssueComment = jest.fn().mockResolvedValue(undefined);
            const service = new CommentManagerService(
                {} as any,
                { processTemplate: async (t: string) => t } as any,
                {} as any,
                {} as any,
                { createIssueComment, updateIssueComment } as any,
                {} as any,
            );
            const prLevel = [
                {
                    comment: { suggestion: { relevantFile: 'a.ts' } },
                    deliveryStatus: prLevelStatus,
                },
            ] as any;
            const config = { languageResultPrompt: LanguageValue.ENGLISH };
            const repo = { name: 'repo', id: 'repo-1' };
            await service.createComment(
                { organizationId: 'org' } as any,
                7,
                repo,
                PlatformType.GITHUB,
                [],
                LanguageValue.ENGLISH,
                [],
                config as any,
                template,
                undefined,
                prLevel,
                false,
            );
            await service.updateOverallComment(
                { organizationId: 'org' } as any,
                7,
                repo,
                11,
                12,
                PlatformType.GITHUB,
                [],
                config as any,
                undefined,
                template,
                false,
                undefined,
                false,
                undefined,
                undefined,
                undefined,
                false,
                undefined,
                undefined,
                prLevel,
            );
            return [
                createIssueComment.mock.calls[0][0].body as string,
                updateIssueComment.mock.calls[0][0].body as string,
            ];
        };

        // The summary without a template already says the comments could
        // not be posted; the template must not replace it.
        it('posts the default summary instead', async () => {
            // Each summary carries a random marker; the rest must match.
            const unmarked = (bodies: string[]) =>
                bodies.map((b) =>
                    b.replace(/<!-- kody-codereview-completed-[^>]*-->/, ''),
                );
            const withTemplate = unmarked(
                await post('failed', 'Custom end review'),
            );

            expect(withTemplate).toEqual(unmarked(await post('failed')));
            expect(withTemplate.map((b) => b.split('\n')[0])).toEqual([
                '## Code Review Completed, but its comments could not be posted ⚠️',
                '## Code Review Completed, but its comments could not be posted ⚠️',
            ]);
        });

        it('keeps the template when a comment was posted', async () => {
            expect(await post('sent', 'Custom end review')).toEqual([
                'Custom end review',
                'Custom end review',
            ]);
        });
    });

    describe('generatePullRequestFinishSummaryMarkdown — skipped rules reach the PR body (KRC-16)', () => {
        // messageProcessor is constructor arg #2; the config block calls it.
        const withProcessor = () =>
            new CommentManagerService(
                {} as any,
                { processTemplate: async () => '' } as any,
                {} as any,
                {} as any,
                {} as any,
                {} as any,
            ) as any;

        it('names the count and the titles in the comment body', async () => {
            const body =
                await withProcessor().generatePullRequestFinishSummaryMarkdown(
                    { organizationId: 'org' },
                    42,
                    [],
                    { languageResultPrompt: LanguageValue.ENGLISH },
                    [],
                    false,
                    undefined,
                    false,
                    undefined,
                    undefined,
                    [
                        {
                            kind: 'RULE_CONTEXT_UNAVAILABLE',
                            reason: 'lookup_unavailable',
                            contextWindowTokens: 0,
                            modelName: 'gemini',
                            ruleTitles: ['No god objects'],
                        },
                    ],
                );
            expect(body).toContain('1 Kody Rule(s)');
            expect(body).toContain('- No god objects');
        });

        it('leaves the body free of the notice when no rule was skipped', async () => {
            const body =
                await withProcessor().generatePullRequestFinishSummaryMarkdown(
                    { organizationId: 'org' },
                    42,
                    [],
                    { languageResultPrompt: LanguageValue.ENGLISH },
                    [],
                    false,
                    undefined,
                    false,
                    undefined,
                    undefined,
                    [],
                );
            expect(body).not.toContain('Kody Rule(s) were not evaluated');
        });

        it('does not render adaptive-fit fidelity warnings in the PR body', async () => {
            const body =
                await withProcessor().generatePullRequestFinishSummaryMarkdown(
                    { organizationId: 'org' },
                    42,
                    [],
                    { languageResultPrompt: LanguageValue.ENGLISH },
                    [],
                    false,
                    undefined,
                    false,
                    undefined,
                    undefined,
                    [
                        {
                            kind: 'PROMPT_COMPACTED',
                            reason: 'small_context_window',
                            contextWindowTokens: 16_000,
                            modelName: 'llama',
                            detail: 'workflow trimmed',
                        },
                    ],
                );
            expect(body).not.toContain('workflow trimmed');
            expect(body).not.toContain('Kody Rule(s) were not evaluated');
        });

        it('names a kodus-config.yml key the review ignored', async () => {
            const body =
                await withProcessor().generatePullRequestFinishSummaryMarkdown(
                    { organizationId: 'org' },
                    42,
                    [],
                    { languageResultPrompt: LanguageValue.ENGLISH },
                    [],
                    false,
                    undefined,
                    false,
                    undefined,
                    undefined,
                    [buildConfigFileKeysIgnoredWarning(['customAgents'])],
                );
            expect(body).toContain(
                'kodus-config.yml: customAgents is not read from this file; configure custom agents in the app.',
            );
        });
    });
});

describe('partial primary-agent failures name the reviewer that did not run', () => {
    const securityOutOfCredits = buildReviewErrorMessage({
        ...classifyLLMError(
            Object.assign(new Error('Insufficient balance'), { status: 402 }),
            'openai_compatible',
        ),
        agentName: 'security',
        model: 'deepseek-v4-flash',
    });
    const org = { organizationId: 'org', teamId: 'team' };
    const config = { languageResultPrompt: LanguageValue.ENGLISH };
    const summaryService = () =>
        new CommentManagerService(
            {} as any,
            { processTemplate: async (template: string) => template } as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
        ) as any;

    const summary = (
        reviewHasPartialErrors: boolean,
        reviewErrorMessage?: string,
        reviewErrorAgentName?: string | string[],
    ) =>
        summaryService().generatePullRequestFinishSummaryMarkdown(
            org,
            7,
            [],
            config,
            [],
            false,
            reviewErrorMessage,
            reviewHasPartialErrors,
            undefined,
            undefined,
            undefined,
            false,
            reviewErrorAgentName,
        );

    it('names the security review when bug finished and the BYOK key returned 402', async () => {
        const body = await summary(true, securityOutOfCredits, 'security');

        expect(body).toContain('No issues were found');
        expect(body).toContain("some checks couldn't be completed");
        expect(body).toContain(
            `The security review did not run: ${securityOutOfCredits}`,
        );
        expect(securityOutOfCredits).toContain(
            'The configured API key (openai_compatible) is out of credits',
        );
    });

    it('names the security review in the configured review language', async () => {
        const body =
            await summaryService().generatePullRequestFinishSummaryMarkdown(
                org,
                7,
                [],
                { languageResultPrompt: LanguageValue.PORTUGUESE_BR },
                [],
                false,
                securityOutOfCredits,
                true,
                undefined,
                undefined,
                undefined,
                false,
                'security',
            );

        expect(body).toContain(
            `A revisão de security não foi executada: ${securityOutOfCredits}`,
        );
        expect(body).not.toContain('review did not run');
    });

    it('still names the reviewer when no dictionary carries the sentence', async () => {
        mockStripPrimaryAgentSentence = true;
        try {
            const body = await summary(true, securityOutOfCredits, 'security');

            expect(body).toContain(
                `The security review did not run: ${securityOutOfCredits}`,
            );
        } finally {
            mockStripPrimaryAgentSentence = false;
        }
    });

    it('names every primary reviewer that shares the failure', async () => {
        const body = await summary(true, securityOutOfCredits, [
            'security',
            'performance',
        ] as any);

        expect(body).toContain(
            `The security and performance reviews did not run: ${securityOutOfCredits}`,
        );
        expect(body.match(/did not run/g)).toHaveLength(1);
    });

    it('joins the reviewers in the review language', async () => {
        const body =
            await summaryService().generatePullRequestFinishSummaryMarkdown(
                org,
                7,
                [],
                { languageResultPrompt: LanguageValue.PORTUGUESE_BR },
                [],
                false,
                securityOutOfCredits,
                true,
                undefined,
                undefined,
                undefined,
                false,
                ['security', 'performance'],
            );

        expect(body).toContain(
            `As revisões de security e performance não foram executadas: ${securityOutOfCredits}`,
        );
    });

    it('stays silent for a summary-only failure', async () => {
        const body = await summary(
            false,
            'summary provider unreachable',
            undefined,
        );

        expect(body).toContain('No issues were found');
        expect(body).not.toContain('summary provider unreachable');
        expect(body).not.toContain('review did not run');
        expect(body).not.toContain("some checks couldn't be completed");
    });

    it('does not claim a primary reviewer failed for a Kody Rules partial', async () => {
        const rulesMessage = buildReviewErrorMessage({
            ...classifyLLMError(
                Object.assign(new Error('Insufficient balance'), {
                    status: 402,
                }),
                'openai_compatible',
            ),
            agentName: 'kody-rules',
        });
        const body = await summary(true, rulesMessage, 'kody-rules');

        expect(body).toContain('No issues were found');
        expect(body).toContain("some checks couldn't be completed");
        expect(body).not.toContain('review did not run');
        expect(body).not.toContain('out of credits');
    });

    it('names the security review on a custom end-review template', async () => {
        const updateIssueComment = jest.fn().mockResolvedValue(undefined);
        const createIssueComment = jest.fn().mockResolvedValue({ id: 1 });
        const service = new CommentManagerService(
            {} as any,
            { processTemplate: async (template: string) => template } as any,
            {} as any,
            {} as any,
            { updateIssueComment, createIssueComment } as any,
            {} as any,
        );

        await service.updateOverallComment(
            org as any,
            7,
            { name: 'repo', id: 'repo-1' },
            11,
            12,
            PlatformType.GITHUB,
            [],
            config as any,
            undefined,
            'Custom end review',
            false,
            securityOutOfCredits,
            true,
            undefined,
            undefined,
            undefined,
            false,
            undefined,
            undefined,
            undefined,
            'security',
        );
        await service.createComment(
            org as any,
            7,
            { name: 'repo', id: 'repo-1' },
            PlatformType.GITHUB,
            [],
            LanguageValue.ENGLISH,
            [],
            config as any,
            'Custom end review',
            undefined,
            [],
            false,
            securityOutOfCredits,
            true,
            undefined,
            undefined,
            undefined,
            'security',
        );

        for (const body of [
            updateIssueComment.mock.calls[0][0].body as string,
            createIssueComment.mock.calls[0][0].body as string,
        ]) {
            expect(body).toContain('Custom end review');
            expect(body).toContain("some checks couldn't be completed");
            expect(body).toContain(
                `The security review did not run: ${securityOutOfCredits}`,
            );
        }
    });
});

/**
 * Parse-layer contract for LLMResponseProcessor.processResponse: rows only
 * reachable as a RAW STRING (markdown fences, truncated/malformed JSON,
 * duplicate keys).
 */
describe('LLMResponseProcessor.processResponse — raw-string parse rows', () => {
    const proc = () => new LLMResponseProcessor();
    const org = { organizationId: 'o', teamId: 't' } as any;

    // Row 8 — markdown-fenced JSON is recovered (the ``` markers are stripped).
    it('[8] markdown-fenced JSON string → recovers codeSuggestions', () => {
        const raw = '```json\n{"codeSuggestions":[{"id":"a"}]}\n```';
        const out = proc().processResponse(org, 1, raw);
        expect(out?.codeSuggestions?.[0]?.id).toBe('a');
    });

    // Row 26 — duplicate keys resolve last-wins (JSON5/JSON semantics).
    it('[26] duplicate codeSuggestions keys → last-wins, deterministic', () => {
        const raw = '{"codeSuggestions":[],"codeSuggestions":[{"id":"z"}]}';
        const out = proc().processResponse(org, 1, raw);
        expect(out?.codeSuggestions).toEqual([{ id: 'z' }]);
    });

    // Row 28 — truncated JSON (max_tokens mid-object) → documented null fallback.
    it('[28] truncated JSON → returns null (documented fallback)', () => {
        const raw = '{"codeSuggestions":[{"id":"a"';
        expect(proc().processResponse(org, 1, raw)).toBeNull();
    });

    // Row 29 — malformed JSON that even JSON5 cannot parse → null.
    it('[29] unrecoverably malformed JSON → returns null', () => {
        const raw = 'this is not json at all {{{';
        expect(proc().processResponse(org, 1, raw)).toBeNull();
    });

    // Row 29b — JSON5 tolerates trailing commas / single quotes / unquoted keys,
    // so those "malformed" shapes are actually recovered, not dropped.
    it('[29b] JSON5-tolerant malformations (trailing comma, unquoted key) → recovered', () => {
        const raw = "{codeSuggestions:[{id:'a',},],}";
        const out = proc().processResponse(org, 1, raw);
        expect(out?.codeSuggestions?.[0]?.id).toBe('a');
    });
});

// A single-line suggestion has no start_line, so the old attempt 3
// (`line = start_line`) sent a comment with no line at all and GitHub answered
// "No subschema in oneOf matched … line, path weren't supplied" (30/day).
describe('CommentManagerService.createReviewCommentWithRetry — line mismatch', () => {
    const lineMismatch = () =>
        Object.assign(new Error('line could not be resolved'), {
            errorType: 'failed_lines_mismatch',
        });

    const retryWith = (lineComment: any) => {
        const createReviewComment = jest.fn().mockRejectedValue(lineMismatch());
        const svc = new CommentManagerService(
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            { createReviewComment } as any,
            {} as any,
        ) as any;
        const result = svc.createReviewCommentWithRetry({
            organizationAndTeamData: { organizationId: 'o', teamId: 't' },
            repository: { name: 'r', id: '1', language: 'ts' },
            commit: {},
            prNumber: 1,
            lineComment,
            language: 'en-US',
        });
        return { result, createReviewComment };
    };

    it('never sends a comment without a line for a single-line suggestion', async () => {
        const { result, createReviewComment } = retryWith({
            path: 'a.ts',
            start_line: undefined,
            line: 10,
            side: 'RIGHT',
            body: {},
        });

        await expect(result).rejects.toMatchObject({
            errorType: 'failed_lines_mismatch',
        });
        for (const [args] of createReviewComment.mock.calls) {
            expect(args.lineComment.line).toBe(10);
        }
    });
});

describe('CommentManagerService.createPrLevelReviewComments carries the kody-codereview marker (#2050)', () => {
    let service: CommentManagerService;
    const codeManagementService = {
        getPullRequestByNumber: jest.fn(),
        formatReviewCommentBody: jest.fn(),
        createIssueComment: jest.fn(),
        getTypeIntegration: jest.fn(),
    } as any;

    const suggestion = () => ({
        id: 'uuid-1',
        oneSentenceSummary: 'PR description must reference a tracking ticket',
        suggestionContent:
            '![kody code-review](https://img.shields.io/badge/...)\n' +
            'PR description must reference a tracking ticket.\n\n' +
            'Kody rule violation: [PR description must reference a ticket](https://rules/1)',
    });

    beforeEach(() => {
        codeManagementService.formatReviewCommentBody.mockReset();
        codeManagementService.createIssueComment.mockReset();
        codeManagementService.getTypeIntegration.mockReset();
        codeManagementService.formatReviewCommentBody.mockResolvedValue(
            '![badge](https://img.shields.io/badge/...)\n\nrule body',
        );
        codeManagementService.createIssueComment.mockResolvedValue({ id: 101 });
        // Non-Bitbucket by default: the raw marker is appended.
        codeManagementService.getTypeIntegration.mockResolvedValue(undefined);
        service = new CommentManagerService(
            {} as never,
            {} as never,
            {} as never,
            {} as never,
            codeManagementService,
            {} as any,
        );
    });

    const call = (platformType?: PlatformType) =>
        service.createPrLevelReviewComments(
            { organizationId: 'org-1', teamId: 'team-1' } as never,
            7,
            { name: 'sample', id: 'repo-id', language: 'typescript' } as never,
            [suggestion()] as never,
            'typescript',
            undefined,
            platformType,
        );

    it('resolves the platform of the repository the comments are on when the caller does not name it', async () => {
        await call();

        expect(codeManagementService.getTypeIntegration.mock.calls).toEqual([
            [
                { organizationId: 'org-1', teamId: 'team-1' },
                { id: 'repo-id', name: 'sample' },
            ],
        ]);
    });

    it('appends the marker to a PR-level comment body that lacks it', async () => {
        const { commentResults } = await call();

        expect(commentResults[0].comment.body).toContain(
            '<!-- kody-codereview -->',
        );
        // The body that is actually posted is the marked one.
        expect(codeManagementService.createIssueComment).toHaveBeenCalledWith(
            expect.objectContaining({
                prNumber: 7,
                body: expect.stringContaining('<!-- kody-codereview -->'),
            }),
            undefined,
        );
    });

    // QA M11 on #2420: Azure numbers comments within a thread, so every
    // PR-level comment came back as id 1 and two records shared it.
    it('stores the Azure thread id, not the in-thread comment id', async () => {
        codeManagementService.createIssueComment
            .mockResolvedValueOnce({ id: 1, threadId: 501 })
            .mockResolvedValueOnce({ id: 1, threadId: 502 });

        const { commentResults } = await service.createPrLevelReviewComments(
            { organizationId: 'org-1', teamId: 'team-1' } as never,
            7,
            { name: 'sample', id: 'repo-id', language: 'typescript' } as never,
            [suggestion(), { ...suggestion(), id: 'uuid-2' }] as never,
            'typescript',
            undefined,
            PlatformType.AZURE_REPOS,
        );

        expect(
            commentResults.map((r) => r.codeReviewFeedbackData.commentId),
        ).toEqual([501, 502]);
    });

    it('does not duplicate the marker when the formatted body already carries it', async () => {
        codeManagementService.formatReviewCommentBody.mockResolvedValue(
            '![badge](https://img.shields.io/badge/...)\n\nrule body\n\n' +
                '<!-- kody-codereview -->\n&#8203;',
        );

        const { commentResults } = await call();

        const body = commentResults[0].comment.body;
        expect(body.split('<!-- kody-codereview -->').length - 1).toBe(1);
    });

    it('skips the raw marker on Bitbucket, which escapes it', async () => {
        // Bitbucket renders raw HTML as visible text, so the raw
        // `<!-- kody-codereview -->` marker must not be appended there; the
        // platform already injects a visible "kody|code-review" chip in the
        // header instead (#2050).
        codeManagementService.getTypeIntegration.mockResolvedValue(
            PlatformType.BITBUCKET,
        );

        const { commentResults } = await call();

        expect(commentResults[0].comment.body).not.toContain(
            '<!-- kody-codereview -->',
        );
        expect(
            codeManagementService.createIssueComment.mock.calls[0][0].body,
        ).not.toContain('<!-- kody-codereview -->');
    });

    it('keeps the marker on another platform', async () => {
        codeManagementService.getTypeIntegration.mockResolvedValue(
            PlatformType.GITHUB,
        );

        const { commentResults } = await call();

        expect(commentResults[0].comment.body).toContain(
            '<!-- kody-codereview -->',
        );
    });

    it("follows the PR's own platform when the integration lookup disagrees", async () => {
        // The integration lookup answers with ONE row per organization/team, so
        // a team running GitHub and Bitbucket together can resolve the wrong
        // platform — and then a Bitbucket PR gets the raw marker it renders as
        // visible text. The caller passes the platform the comment actually
        // lands on, which is authoritative (#2055 review).
        codeManagementService.getTypeIntegration.mockResolvedValue(
            PlatformType.GITHUB,
        );

        const { commentResults } = await call(PlatformType.BITBUCKET);

        expect(commentResults[0].comment.body).not.toContain(
            '<!-- kody-codereview -->',
        );
        expect(
            codeManagementService.createIssueComment.mock.calls[0][0].body,
        ).not.toContain('<!-- kody-codereview -->');
    });

    it('keeps the marker when the PR is on a platform that renders it', async () => {
        // The mirror case: the lookup says Bitbucket while the PR is on GitHub.
        codeManagementService.getTypeIntegration.mockResolvedValue(
            PlatformType.BITBUCKET,
        );

        const { commentResults } = await call(PlatformType.GITHUB);

        expect(commentResults[0].comment.body).toContain(
            '<!-- kody-codereview -->',
        );
    });

    it("formats the body with the PR's own platform, not the integration lookup", async () => {
        // The marker gate is not the only place the platform decides: the
        // formatter is dispatched on it too, and the dispatcher re-resolves it
        // from the same single-row lookup when it is omitted — a Bitbucket PR
        // formatted by the GitHub adapter loses the visible chip and gets
        // `<details>` markup Bitbucket renders as text (#2055 review).
        codeManagementService.getTypeIntegration.mockResolvedValue(
            PlatformType.GITHUB,
        );

        await call(PlatformType.BITBUCKET);

        expect(
            codeManagementService.formatReviewCommentBody,
        ).toHaveBeenCalledWith(expect.anything(), PlatformType.BITBUCKET);
    });
});

// The anchor for every inline comment used to be re-derived at posting time
// from the PR commit list, whose last element is the head as of the post — not
// the commit the review actually read. A push landing during the review then
// moved every anchor to a tree the review never looked at, and the commits
// pushed meanwhile were reported to the pipeline as already analyzed, so the
// next incremental run skipped them. The reviewed commit is known to the
// caller (the pipeline context head sha), so createLineComments takes it as an
// optional argument and anchors on it when present.
describe('CommentManagerService.createLineComments — anchors on the reviewed commit', () => {
    const REVIEWED = { sha: 'reviewed-commit-sha', message: 'reviewed' };
    const PUSHED = { sha: 'pushed-during-review-sha', message: 'pushed' };

    const build = () => {
        const createReviewComment = jest
            .fn()
            .mockResolvedValue({ id: 'c-1', pull_request_review_id: 42 });
        const codeManagementService = {
            getCommitsForPullRequestForCodeReview: jest
                .fn()
                .mockResolvedValue([REVIEWED, PUSHED]),
            createReviewComment,
        };
        const svc = new CommentManagerService(
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            codeManagementService as any,
            {} as any,
        );
        return { svc, createReviewComment };
    };

    const lineComments = [
        {
            path: 'a.ts',
            start_line: 3,
            line: 10,
            side: 'RIGHT',
            body: {},
            suggestion: { id: 's-1' },
        },
    ] as any;

    it('posts against the reviewed commit and returns it, not the head at posting time', async () => {
        const { svc, createReviewComment } = build();

        const result = await svc.createLineComments(
            { organizationId: 'o', teamId: 't' } as any,
            7,
            { name: 'repo', id: '1', language: 'ts' },
            lineComments,
            'en-US',
            undefined,
            undefined,
            undefined,
            undefined,
            REVIEWED.sha,
        );

        // The per-comment posting call must anchor on the commit the review read.
        expect(createReviewComment.mock.calls[0][0].commit).toEqual({
            sha: REVIEWED.sha,
        });
        // The commit handed back to the caller drives the next incremental run:
        // returning the post-time head would mark the push as already analyzed.
        expect(result.lastAnalyzedCommit).toEqual({ sha: REVIEWED.sha });
        // The live fetch still returns the full list, head included.
        expect(result.commits).toEqual([REVIEWED, PUSHED]);
        expect(result.commentResults).toHaveLength(1);
    });

    it('falls back to the live head when no reviewed commit is supplied', async () => {
        const { svc, createReviewComment } = build();

        const result = await svc.createLineComments(
            { organizationId: 'o', teamId: 't' } as any,
            7,
            { name: 'repo', id: '1', language: 'ts' },
            lineComments,
            'en-US',
        );

        expect(createReviewComment.mock.calls[0][0].commit).toBe(PUSHED);
        expect(result.lastAnalyzedCommit).toBe(PUSHED);
    });

    it('falls back to the live head when the reviewed commit was force-pushed away', async () => {
        // A rebase or force-push during the review rewrites the reviewed commit
        // out of the PR, and both providers reject an anchor that is not part of
        // it (GitHub commit_id, GitLab position.headSha). Pinning a vanished sha
        // would lose every inline comment rather than anchor them on a stale
        // tree, so the pin is conditional on the live list still containing it.
        const createReviewComment = jest
            .fn()
            .mockResolvedValue({ id: 'c-1', pull_request_review_id: 42 });
        const codeManagementService = {
            getCommitsForPullRequestForCodeReview: jest
                .fn()
                .mockResolvedValue([PUSHED]),
            createReviewComment,
        };
        const svc = new CommentManagerService(
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            codeManagementService as any,
            {} as any,
        );

        const result = await svc.createLineComments(
            { organizationId: 'o', teamId: 't' } as any,
            7,
            { name: 'repo', id: '1', language: 'ts' },
            lineComments,
            'en-US',
            undefined,
            undefined,
            undefined,
            undefined,
            REVIEWED.sha, // rewritten away by the force-push
        );

        expect(createReviewComment.mock.calls[0][0].commit).toBe(PUSHED);
        expect(result.lastAnalyzedCommit).toBe(PUSHED);
    });

    it('pins a short reviewed sha to its full commit (#2037)', async () => {
        // Bitbucket's webhook carries a 12-character sha while the commit list
        // has full ones. Rebased commits share one committer date, so the list
        // can end on the oldest commit: without the pin, the next push would
        // be compared from it and re-review what was already reviewed.
        const head = { sha: 'abcdef123456' + '0'.repeat(28), message: 'head' };
        const oldest = { sha: 'f'.repeat(40), message: 'oldest' };
        const createReviewComment = jest
            .fn()
            .mockResolvedValue({ id: 'c-1', pull_request_review_id: 42 });
        const svc = new CommentManagerService(
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {
                getCommitsForPullRequestForCodeReview: jest
                    .fn()
                    .mockResolvedValue([head, oldest]),
                createReviewComment,
            } as any,
            {} as any,
        );

        const result = await svc.createLineComments(
            { organizationId: 'o', teamId: 't' } as any,
            7,
            { name: 'repo', id: '1', language: 'ts' },
            lineComments,
            'en-US',
            undefined,
            undefined,
            undefined,
            undefined,
            'abcdef123456',
        );

        expect(result.lastAnalyzedCommit).toEqual({ sha: head.sha });
        expect(createReviewComment.mock.calls[0][0].commit).toEqual({
            sha: head.sha,
        });
    });
});
